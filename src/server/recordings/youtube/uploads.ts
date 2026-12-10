import { stat } from "node:fs/promises";
import type { YoutubeUploadSummary } from "@pikvm/contracts/youtube";
import { backoffMs } from "../archive";
import type { RecordingStore, YoutubeMeta } from "../store";
import { AccountUnavailable, type YoutubeAccountService } from "./account";
import { GoogleError } from "./google";

/**
 * The upload of each recording's file to the connected YouTube channel: one at a time, in the background, with Google's
 * resumable protocol, the session address kept in the recording's meta so a dropped connection or a restart resumes from the
 * byte Google has. A failed try waits (one minute, doubling, capped at six hours; at least an hour for Google's quota); a
 * refusal that will not change by itself is not retried until the person asks. Failure modes K128 to K139.
 */

export type UploadStore = Pick<RecordingStore, "has" | "ids" | "status" | "bytesOf" | "youtubeOf" | "mediaRemoved" | "mediaPath" | "mimeOf" | "view" | "update">;

export interface YoutubeUploadsOptions {
    store: UploadStore;
    account: YoutubeAccountService;
    log: (line: string) => void;
    now?: () => number;
    /** How often due uploads are looked for. Default one minute. */
    pumpEveryMs?: number;
}

export interface YoutubeUploads {
    start(): void;
    stop(): Promise<void>;
    /** A recording's file is ready: queues it when uploads are on and an account is connected. */
    consider(id: string): void;
    /** The recording is being deleted: an upload of it in flight is abandoned. */
    cancel(id: string): void;
    /** Uploads everything that is due, one at a time. Never throws. */
    pump(): Promise<void>;
    /** Every failed upload is due now. */
    retryFailed(): Promise<void>;
    /** Queues every recording that still has its file and was never queued. Returns how many. */
    queueEarlier(): Promise<number>;
    /** Recordings that `queueEarlier` would queue. */
    earlier(): number;
    summary(): YoutubeUploadSummary;
}

const MINUTE_MS = 60_000;
const QUOTA_WAIT_MS = 60 * MINUTE_MS;
/** YouTube refuses a title over 100 characters or one with `<` or `>`. */
const MAX_TITLE = 100;

class Abandoned extends Error {}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const fresh = (): YoutubeMeta => ({ state: "pending", sessionUrl: null, videoId: null, uploadedAt: null, attempts: 0, nextAt: null, error: null });

/** "10 Dec 2026, 14:05 UTC": the default name and the description's date. */
function when(iso: string): string {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    return `${date.toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC" })} UTC`;
}

export function videoMetadata(view: { title: string | null; startedAt: string; durationMs: number | null }, privacy: string): unknown {
    const title = (view.title ?? `Session recording ${when(view.startedAt)}`).replace(/[<>]/g, "").trim().slice(0, MAX_TITLE) || "Session recording";
    const minutes = view.durationMs === null ? null : Math.max(1, Math.round(view.durationMs / MINUTE_MS));
    const description = `Session recording from ${when(view.startedAt)}${minutes === null ? "" : `, about ${minutes} min`}.`;
    return {
        // 28: Science & Technology.
        snippet: { title, description, categoryId: "28" },
        status: { privacyStatus: privacy, selfDeclaredMadeForKids: false },
    };
}

export function createYoutubeUploads(options: YoutubeUploadsOptions): YoutubeUploads {
    const { store, account, log } = options;
    const google = account.google;
    const now = options.now ?? Date.now;
    let chain: Promise<unknown> = Promise.resolve();
    let timer: NodeJS.Timeout | undefined;
    let stopping = false;
    let current: { id: string; title: string; size: number; sent: number; abort: AbortController } | null = null;

    function exclusive<T>(work: () => Promise<T>): Promise<T> {
        const next = chain.then(work, work);
        chain = next.catch(() => undefined);
        return next;
    }

    /** Runs a call with a current access token; a token Google refuses is refreshed once and the call repeated. */
    async function withToken<T>(call: (token: string) => Promise<T>): Promise<T> {
        try {
            return await call(await account.accessToken());
        } catch (error) {
            if (!(error instanceof GoogleError) || error.kind !== "unauthorized") throw error;
            account.invalidateAccessToken();
            return call(await account.accessToken());
        }
    }

    const isFinished = (id: string): boolean => {
        const status = store.status(id);
        return status !== "recording" && status !== "finishing";
    };

    /** Oldest first, so a backlog goes up in the order it was recorded. */
    function idsOldestFirst(): string[] {
        return store
            .ids()
            .filter((id) => store.has(id))
            .map((id) => ({ id, at: Date.parse(store.view(id).startedAt) }))
            .sort((a, b) => a.at - b.at)
            .map((entry) => entry.id);
    }

    async function uploadOne(id: string, meta: YoutubeMeta): Promise<"next" | "stop"> {
        const attempts = meta.attempts + 1;
        const view = store.view(id);
        const abort = new AbortController();
        const path = store.mediaPath(id);
        try {
            const size = (await stat(path)).size;
            current = { id, title: view.title ?? `Session recording ${when(view.startedAt)}`, size, sent: 0, abort };
            const mime = store.mimeOf(id);
            let sessionUrl = meta.sessionUrl;
            let from = 0;
            if (sessionUrl !== null) {
                try {
                    const known = sessionUrl;
                    const progress = await withToken((token) => google.uploadStatus(token, known, size));
                    if (progress.done) return await finish(id, progress.videoId, attempts);
                    from = progress.received;
                } catch (error) {
                    if (!(error instanceof GoogleError) || error.kind !== "gone") throw error;
                    log(`[youtube] ${id}: Google forgot the upload session; starting again`);
                    sessionUrl = null;
                }
            }
            if (sessionUrl === null) {
                const metadata = videoMetadata(view, account.state().privacy);
                sessionUrl = await withToken((token) => google.openUpload(token, { size, mime, metadata }));
                from = 0;
                await store.update(id, { youtube: { ...meta, state: "uploading", sessionUrl, attempts, error: null, nextAt: null } });
            }
            if (stopping || abort.signal.aborted) throw new Abandoned();
            current.sent = from;
            const session = sessionUrl;
            const result = await withToken((token) =>
                google.sendFile(token, session, {
                    path,
                    from,
                    size,
                    mime,
                    signal: abort.signal,
                    onBytes: (sent) => {
                        if (current?.id === id) current.sent = from + sent;
                    },
                }),
            );
            if (!result.done) throw new GoogleError(`Google holds ${result.received} of ${size} bytes after the upload; it is resumed.`, "transient");
            return await finish(id, result.videoId, attempts);
        } catch (error) {
            if (error instanceof Abandoned || abort.signal.aborted || !store.has(id)) return "stop";
            if (error instanceof AccountUnavailable) return "stop";
            const latest = store.youtubeOf(id) ?? meta;
            const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
            const kind = error instanceof GoogleError ? error.kind : missing ? "permanent" : "transient";
            const message = missing ? "The recording's file is gone, so it cannot be uploaded." : messageOf(error);
            const wait = kind === "permanent" ? null : kind === "quota" ? Math.max(QUOTA_WAIT_MS, backoffMs(attempts)) : backoffMs(attempts);
            log(`[youtube] ${id} could not be uploaded (attempt ${attempts}): ${message}`);
            await store
                .update(id, { youtube: { ...latest, state: "failed", attempts, nextAt: wait === null ? null : now() + wait, error: message } })
                .catch(() => undefined);
            // Google's quota is the account's: nothing else will get through either.
            return kind === "quota" ? "stop" : "next";
        } finally {
            if (current?.id === id) current = null;
        }
    }

    async function finish(id: string, videoId: string, attempts: number): Promise<"next"> {
        await store.update(id, { youtube: { state: "uploaded", sessionUrl: null, videoId, uploadedAt: now(), attempts, nextAt: null, error: null } });
        log(`[youtube] ${id} uploaded as video ${videoId}`);
        return "next";
    }

    async function pumpLocked(): Promise<void> {
        if (!account.usable()) return;
        for (const id of idsOldestFirst()) {
            if (stopping || !account.usable()) return;
            if (!store.has(id)) continue;
            const meta = store.youtubeOf(id);
            if (meta === null || meta.state === "uploaded" || !isFinished(id)) continue;
            if (meta.state === "failed" && (meta.nextAt === null || meta.nextAt > now())) continue;
            if (store.mediaRemoved(id)) {
                await store.update(id, { youtube: { ...meta, state: "failed", nextAt: null, error: "The recording's file was deleted before it was uploaded." } }).catch(() => undefined);
                continue;
            }
            if ((await uploadOne(id, meta)) === "stop") return;
        }
    }

    const pump = (): Promise<void> => exclusive(pumpLocked).catch((error: unknown) => log(`[youtube] uploads: ${messageOf(error)}`));

    // A connect, a reconnect or uploads switched on: whatever waits may go now.
    account.onChange(() => {
        if (!stopping) void pump();
    });

    return {
        start() {
            if (timer !== undefined) return;
            timer = setInterval(() => void pump(), options.pumpEveryMs ?? MINUTE_MS);
            timer.unref();
            void pump();
        },

        async stop() {
            stopping = true;
            clearInterval(timer);
            timer = undefined;
            current?.abort.abort();
            await chain;
        },

        consider(id) {
            if (!account.usable() || !account.state().autoUpload || !store.has(id) || store.youtubeOf(id) !== null) return;
            store
                .update(id, { youtube: fresh() })
                .then(() => pump())
                .catch((error: unknown) => log(`[youtube] ${id}: could not queue the upload: ${messageOf(error)}`));
        },

        cancel(id) {
            if (current?.id === id) current.abort.abort();
        },

        pump,

        async retryFailed() {
            for (const id of store.ids()) {
                const meta = store.has(id) ? store.youtubeOf(id) : null;
                if (meta?.state === "failed") await store.update(id, { youtube: { ...meta, nextAt: now() } });
            }
            void pump();
        },

        async queueEarlier() {
            let queued = 0;
            for (const id of idsOldestFirst()) {
                if (!store.has(id) || store.youtubeOf(id) !== null || store.mediaRemoved(id) || store.bytesOf(id) === 0 || !isFinished(id)) continue;
                await store.update(id, { youtube: fresh() });
                queued += 1;
            }
            log(`[youtube] ${queued} earlier recording(s) queued for upload`);
            void pump();
            return queued;
        },

        earlier() {
            return store
                .ids()
                .filter((id) => store.has(id) && store.youtubeOf(id) === null && !store.mediaRemoved(id) && store.bytesOf(id) > 0 && isFinished(id)).length;
        },

        summary() {
            const summary: YoutubeUploadSummary = { uploaded: 0, pending: 0, failed: 0, current: null, lastError: null };
            let lastFailedAt = -1;
            for (const id of store.ids()) {
                const meta = store.has(id) ? store.youtubeOf(id) : null;
                if (meta === null) continue;
                if (meta.state === "uploaded") summary.uploaded += 1;
                else if (meta.state === "failed") {
                    summary.failed += 1;
                    const at = Date.parse(store.view(id).startedAt);
                    if (at > lastFailedAt) {
                        lastFailedAt = at;
                        summary.lastError = meta.error;
                    }
                } else summary.pending += 1;
            }
            if (current) summary.current = { id: current.id, title: current.title, progress: current.size > 0 ? Math.min(1, current.sent / current.size) : null };
            return summary;
        },
    };
}
