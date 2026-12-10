/**
 * The YouTube upload routes (`/app/api/v1/youtube/*`), called with plain fetch.
 * Every failure is a `YoutubeApiError` whose message is fit to show: the server's own `error` text when it sent one.
 */

import { YOUTUBE_PATH, type YoutubeSettingsPatch, type YoutubeView } from "@pikvm/contracts/youtube";

export class YoutubeApiError extends Error {
    constructor(
        message: string,
        readonly status?: number,
    ) {
        super(message);
        this.name = "YoutubeApiError";
    }
}

async function call<T>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
    let res: Response;
    try {
        res = await fetch(`${YOUTUBE_PATH}${path}`, {
            method: init.method ?? "GET",
            ...(init.body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(init.body) } : {}),
            ...(init.signal ? { signal: init.signal } : {}),
        });
    } catch {
        throw new YoutubeApiError("Cannot reach the app server.");
    }
    const body: unknown = await res.json().catch(() => undefined);
    if (!res.ok) {
        const message = typeof body === "object" && body !== null && "error" in body && typeof body.error === "string" ? body.error : "";
        throw new YoutubeApiError(message || `The server answered ${res.status}.`, res.status);
    }
    return body as T;
}

export const getYoutube = (signal?: AbortSignal): Promise<YoutubeView> => call("", signal ? { signal } : {});

export const patchYoutube = (patch: YoutubeSettingsPatch): Promise<YoutubeView> => call("", { method: "PATCH", body: patch });

/** Google's consent page, for the page to send the browser to. */
export const connectYoutube = (): Promise<{ url: string }> => call("/connect", { method: "POST", body: {} });

export const disconnectYoutube = (): Promise<YoutubeView> => call("/disconnect", { method: "POST", body: {} });

export const retryYoutubeUploads = (): Promise<YoutubeView> => call("/retry", { method: "POST", body: {} });

/** Paste mode: the address Google sent the browser to, handed back to the host to finish connecting. */
export const finishYoutube = (url: string): Promise<YoutubeView> => call("/finish", { method: "POST", body: { url } });

/** Queues every recording made before uploads were on that still has its file. */
export const uploadEarlierRecordings = (): Promise<YoutubeView> => call("/upload-all", { method: "POST", body: {} });
