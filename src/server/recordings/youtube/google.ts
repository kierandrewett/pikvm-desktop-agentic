import { createReadStream } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

/**
 * Google's side of the YouTube uploads: OAuth 2.0 for a web server app (the code, a refresh, a revoke), the one channel
 * lookup, and the resumable upload protocol of the YouTube Data API v3 (videos.insert). Every call is plain HTTPS; nothing
 * here keeps state. The endpoints are an option so a test can stand a fake Google up on a loopback port.
 *
 * Every failure is a `GoogleError` whose `kind` says what the caller should do about it, and whose message is fit to show:
 * Google's own error text, never a token, a secret or a code.
 */

export interface GoogleEndpoints {
    /** The consent page. */
    auth: string;
    /** Trades a code or a refresh token for an access token. */
    token: string;
    revoke: string;
    /** The Data API, for channels.list. */
    api: string;
    /** videos.insert, upload flavour. */
    upload: string;
}

export const GOOGLE_ENDPOINTS: GoogleEndpoints = {
    auth: "https://accounts.google.com/o/oauth2/v2/auth",
    token: "https://oauth2.googleapis.com/token",
    revoke: "https://oauth2.googleapis.com/revoke",
    api: "https://www.googleapis.com/youtube/v3",
    upload: "https://www.googleapis.com/upload/youtube/v3/videos",
};

/**
 * What a failure means for the caller:
 *   grant         the refresh token is no longer good (withdrawn, expired): the account must be connected again
 *   unauthorized  the access token was refused: refresh it and try once more
 *   quota         Google's daily quota or upload limit: wait a long while
 *   gone          the resumable session is forgotten: start a new one
 *   permanent     the request itself is refused and will be refused again (bad metadata, no channel, a file Google cannot take)
 *   transient     anything else: the network, a 5xx, an answer that does not parse
 */
export type GoogleErrorKind = "grant" | "unauthorized" | "quota" | "gone" | "permanent" | "transient";

export class GoogleError extends Error {
    constructor(
        message: string,
        readonly kind: GoogleErrorKind,
        readonly status?: number,
    ) {
        super(message);
        this.name = "GoogleError";
    }
}

/** How long a Google error text may be when it is shown or logged. */
const MAX_ERROR_CHARS = 300;

const QUOTA_REASONS = new Set(["quotaExceeded", "uploadLimitExceeded", "rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded"]);

/** Google's error body as text for a person: the API's `error.message` and reason, or OAuth's `error_description`. */
function describe(status: number, body: unknown): { text: string; reason: string | null; oauth: string | null } {
    const b = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
    const error = b["error"];
    if (typeof error === "string") {
        const description = typeof b["error_description"] === "string" ? b["error_description"] : error;
        return { text: `Google answered ${status}: ${description}`.slice(0, MAX_ERROR_CHARS), reason: null, oauth: error };
    }
    if (typeof error === "object" && error !== null) {
        const e = error as Record<string, unknown>;
        const errors = Array.isArray(e["errors"]) ? (e["errors"] as Array<Record<string, unknown>>) : [];
        const reason = typeof errors[0]?.["reason"] === "string" ? (errors[0]["reason"] as string) : null;
        const message = typeof e["message"] === "string" ? e["message"] : "no reason given";
        return { text: `Google answered ${status}: ${message}${reason ? ` (${reason})` : ""}`.slice(0, MAX_ERROR_CHARS), reason, oauth: null };
    }
    return { text: `Google answered ${status}.`, reason: null, oauth: null };
}

/** The kind of an API answer that was not a success. */
function apiError(status: number, body: unknown): GoogleError {
    const { text, reason } = describe(status, body);
    if (status === 401) return new GoogleError(text, "unauthorized", status);
    if (reason !== null && QUOTA_REASONS.has(reason)) return new GoogleError(text, "quota", status);
    if (status === 429) return new GoogleError(text, "quota", status);
    if (status === 404 || status === 410) return new GoogleError(text, "gone", status);
    if (status >= 500 || status === 408) return new GoogleError(text, "transient", status);
    return new GoogleError(text, "permanent", status);
}

const networkError = (error: unknown): GoogleError =>
    new GoogleError(`Could not reach Google: ${error instanceof Error ? error.message : String(error)}`.slice(0, MAX_ERROR_CHARS), "transient");

async function readJson(res: Response): Promise<unknown> {
    return res.json().catch(() => undefined);
}

export interface TokenGrant {
    accessToken: string;
    /** Milliseconds since the epoch. */
    expiresAt: number;
    /** Only on the first trade of a code (with `access_type=offline` and `prompt=consent`). */
    refreshToken: string | null;
    scopes: string[];
}

export interface GoogleClient {
    readonly endpoints: GoogleEndpoints;
    authUrl(input: { clientId: string; redirectUri: string; scopes: readonly string[]; state: string; challenge: string }): string;
    exchangeCode(input: { clientId: string; clientSecret: string; code: string; verifier: string; redirectUri: string }): Promise<TokenGrant>;
    refresh(input: { clientId: string; clientSecret: string; refreshToken: string }): Promise<TokenGrant>;
    revoke(token: string): Promise<void>;
    /** The channel of the signed-in account, or null when it has none. */
    myChannel(accessToken: string): Promise<{ id: string; title: string } | null>;
    /** Opens a resumable upload session and returns its address. */
    openUpload(accessToken: string, input: { size: number; mime: string; metadata: unknown }): Promise<string>;
    /** How much of the file a session holds: done with the video's id, or the bytes received so far. */
    uploadStatus(accessToken: string, sessionUrl: string, size: number): Promise<UploadProgress>;
    /** Sends the file from `from` to its end into the session. */
    sendFile(accessToken: string, sessionUrl: string, input: { path: string; from: number; size: number; mime: string; signal: AbortSignal; onBytes: (sent: number) => void }): Promise<UploadProgress>;
}

export type UploadProgress = { done: true; videoId: string } | { done: false; received: number };

/** The bytes a 308 says the session holds: `Range: bytes=0-<last>`, or nothing yet. */
function receivedOf(range: string | null | undefined): number {
    const match = /^bytes=0-(\d+)$/.exec(String(range ?? "").trim());
    return match ? Number(match[1]) + 1 : 0;
}

/** The finished upload's answer: the video resource. */
function videoIdOf(body: unknown): string {
    const id = typeof body === "object" && body !== null ? (body as Record<string, unknown>)["id"] : undefined;
    if (typeof id !== "string" || id === "") throw new GoogleError("Google finished the upload but did not say the video's id.", "transient");
    return id;
}

/** A PUT whose body is a stream, with node:http so the length is the one we say (fetch would send it chunked). */
function putStream(url: URL, headers: Record<string, string>, body: NodeJS.ReadableStream, signal: AbortSignal): Promise<{ res: IncomingMessage; text: string }> {
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
        const req = send(url, { method: "PUT", headers, signal }, (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => resolve({ res, text: Buffer.concat(chunks).toString("utf8") }));
            res.on("error", reject);
        });
        req.on("error", reject);
        pipeline(body, req).catch(reject);
    });
}

export function createGoogleClient(endpoints: GoogleEndpoints = GOOGLE_ENDPOINTS): GoogleClient {
    const uploadOrigin = new URL(endpoints.upload).origin;

    /** A session address is used only on Google's upload host: one read back from disk must not take the token elsewhere. */
    function sessionUrlOf(raw: string): URL {
        const url = new URL(raw);
        if (url.origin !== uploadOrigin) throw new GoogleError("The saved upload session is not on Google's upload host.", "gone");
        return url;
    }

    async function tokenCall(form: Record<string, string>): Promise<TokenGrant> {
        let res: Response;
        try {
            res = await fetch(endpoints.token, {
                method: "POST",
                headers: { "content-type": "application/x-www-form-urlencoded" },
                body: new URLSearchParams(form).toString(),
                redirect: "error",
            });
        } catch (error) {
            throw networkError(error);
        }
        const body = await readJson(res);
        if (!res.ok) {
            const { text, oauth } = describe(res.status, body);
            // invalid_grant: the code or the refresh token is no good; invalid_client: the client was deleted or its secret changed.
            if (oauth === "invalid_grant" || oauth === "invalid_client" || oauth === "unauthorized_client") throw new GoogleError(text, "grant", res.status);
            throw new GoogleError(text, res.status >= 500 ? "transient" : "permanent", res.status);
        }
        const b = (body ?? {}) as Record<string, unknown>;
        if (typeof b["access_token"] !== "string") throw new GoogleError("Google's token answer had no access token.", "transient");
        const expiresIn = typeof b["expires_in"] === "number" ? b["expires_in"] : 3600;
        return {
            accessToken: b["access_token"],
            expiresAt: Date.now() + expiresIn * 1000,
            refreshToken: typeof b["refresh_token"] === "string" ? b["refresh_token"] : null,
            scopes: typeof b["scope"] === "string" ? b["scope"].split(" ").filter((s) => s !== "") : [],
        };
    }

    return {
        endpoints,

        authUrl({ clientId, redirectUri, scopes, state, challenge }) {
            const url = new URL(endpoints.auth);
            url.search = new URLSearchParams({
                client_id: clientId,
                redirect_uri: redirectUri,
                response_type: "code",
                scope: scopes.join(" "),
                // A refresh token, every time: without `prompt=consent` a second connect returns none.
                access_type: "offline",
                prompt: "consent",
                state,
                code_challenge: challenge,
                code_challenge_method: "S256",
            }).toString();
            return url.toString();
        },

        exchangeCode: ({ clientId, clientSecret, code, verifier, redirectUri }) =>
            tokenCall({ grant_type: "authorization_code", client_id: clientId, client_secret: clientSecret, code, code_verifier: verifier, redirect_uri: redirectUri }),

        refresh: ({ clientId, clientSecret, refreshToken }) =>
            tokenCall({ grant_type: "refresh_token", client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken }),

        async revoke(token) {
            let res: Response;
            try {
                res = await fetch(endpoints.revoke, {
                    method: "POST",
                    headers: { "content-type": "application/x-www-form-urlencoded" },
                    body: new URLSearchParams({ token }).toString(),
                    redirect: "error",
                });
            } catch (error) {
                throw networkError(error);
            }
            // 400 invalid_token: it was already revoked or expired, which is what was wanted.
            if (!res.ok && res.status !== 400) throw apiError(res.status, await readJson(res));
        },

        async myChannel(accessToken) {
            const url = new URL(`${endpoints.api}/channels`);
            url.search = new URLSearchParams({ part: "snippet", mine: "true" }).toString();
            let res: Response;
            try {
                res = await fetch(url, { headers: { authorization: `Bearer ${accessToken}` }, redirect: "error" });
            } catch (error) {
                throw networkError(error);
            }
            const body = await readJson(res);
            if (!res.ok) throw apiError(res.status, body);
            const items = (body as { items?: Array<{ id?: unknown; snippet?: { title?: unknown } }> } | undefined)?.items ?? [];
            const first = items[0];
            if (!first || typeof first.id !== "string") return null;
            return { id: first.id, title: typeof first.snippet?.title === "string" ? first.snippet.title : first.id };
        },

        async openUpload(accessToken, { size, mime, metadata }) {
            const url = new URL(endpoints.upload);
            url.search = new URLSearchParams({ uploadType: "resumable", part: "snippet,status" }).toString();
            let res: Response;
            try {
                res = await fetch(url, {
                    method: "POST",
                    headers: {
                        authorization: `Bearer ${accessToken}`,
                        "content-type": "application/json; charset=UTF-8",
                        "x-upload-content-length": String(size),
                        "x-upload-content-type": mime,
                    },
                    body: JSON.stringify(metadata),
                    redirect: "error",
                });
            } catch (error) {
                throw networkError(error);
            }
            if (!res.ok) throw apiError(res.status, await readJson(res));
            const location = res.headers.get("location");
            if (!location) throw new GoogleError("Google opened no upload session.", "transient");
            return sessionUrlOf(location).toString();
        },

        async uploadStatus(accessToken, sessionUrl, size) {
            let res: Response;
            try {
                res = await fetch(sessionUrlOf(sessionUrl), {
                    method: "PUT",
                    headers: { authorization: `Bearer ${accessToken}`, "content-range": `bytes */${size}` },
                    redirect: "manual",
                });
            } catch (error) {
                if (error instanceof GoogleError) throw error;
                throw networkError(error);
            }
            if (res.status === 308) return { done: false, received: receivedOf(res.headers.get("range")) };
            const body = await readJson(res);
            if (res.status === 200 || res.status === 201) return { done: true, videoId: videoIdOf(body) };
            throw apiError(res.status, body);
        },

        async sendFile(accessToken, sessionUrl, { path, from, size, mime, signal, onBytes }) {
            const url = sessionUrlOf(sessionUrl);
            let sent = 0;
            const counter = new Transform({
                transform(chunk: Buffer, _encoding, done) {
                    sent += chunk.length;
                    onBytes(sent);
                    done(null, chunk);
                },
            });
            const headers: Record<string, string> = {
                authorization: `Bearer ${accessToken}`,
                "content-type": mime,
                "content-length": String(size - from),
                ...(from > 0 ? { "content-range": `bytes ${from}-${size - 1}/${size}` } : {}),
            };
            const source = createReadStream(path, { start: from, end: size - 1 });
            let answer: { res: IncomingMessage; text: string };
            try {
                answer = await putStream(url, headers, source.pipe(counter), signal);
            } catch (error) {
                source.destroy();
                if (signal.aborted) throw error;
                throw networkError(error);
            }
            const status = answer.res.statusCode ?? 0;
            if (status === 308) return { done: false, received: receivedOf(answer.res.headers.range) };
            let body: unknown;
            try {
                body = JSON.parse(answer.text);
            } catch {
                body = undefined;
            }
            if (status === 200 || status === 201) return { done: true, videoId: videoIdOf(body) };
            throw apiError(status, body);
        },
    };
}
