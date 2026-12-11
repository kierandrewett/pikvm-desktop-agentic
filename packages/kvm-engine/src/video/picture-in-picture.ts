/**
 * The stream's `<video>` in the system's floating picture-in-picture window: whether the browser has an API for it,
 * asking for it, leaving it, hearing when it changes, and what the last attempt did. Two APIs: the standard one, and
 * WebKit's presentation mode (`apps/web/src/kvm/FAILURE_MODES.md`, K140 to K153; engine R9).
 */

/** WebKit's own presentation-mode API on `<video>`, which the DOM typings do not carry. */
interface WebkitVideo extends HTMLVideoElement {
    readonly webkitPresentationMode?: "inline" | "fullscreen" | "picture-in-picture";
    webkitSupportsPresentationMode?(mode: string): boolean;
    webkitSetPresentationMode?(mode: string): void;
}

const webkit = (video: HTMLVideoElement): WebkitVideo => video as WebkitVideo;

/** How long a request the browser accepted may take to open the window before it counts as refused (K143). */
export const PIP_CONFIRM_MS = 2000;

/**
 * Whether the browser has an API for the window at all. Nothing more: an iOS Home Screen app has both APIs and has
 * refused them (WebKit bug 303885), but only a request on the phone says whether this version still does (K140).
 */
export function pipAvailable(video: HTMLVideoElement): boolean {
    if (video.disablePictureInPicture) return false;
    const standard = typeof video.requestPictureInPicture === "function" && document.pictureInPictureEnabled === true;
    return standard || typeof webkit(video).webkitSetPresentationMode === "function";
}

/** Whether this video is the one in the window now, by either API. */
export function inPictureInPicture(video: HTMLVideoElement): boolean {
    if (typeof document !== "undefined" && document.pictureInPictureElement === video) return true;
    return webkit(video).webkitPresentationMode === "picture-in-picture";
}

/** Whether anyone can see the picture: the page is visible, or the video is in the window (R9). */
export function pictureSeen(video: HTMLVideoElement): boolean {
    return !document.hidden || inPictureInPicture(video);
}

/** What the last request did, for the About report (K140). */
export interface PipAttempt {
    readonly at: string;
    /** "tap": the person pressed the action; "auto": the page asked by itself as it was left (K150). */
    readonly how: "tap" | "auto";
    readonly api: "standard" | "webkit";
    readonly result: string;
}

let lastAttempt: PipAttempt | null = null;

export function lastPipAttempt(): PipAttempt | null {
    return lastAttempt;
}

/**
 * Ask for the window, and resolve only once it is open. The request is made before anything is awaited, so a call
 * from a tap is still inside it (K142). Rejects with the browser's reason, or when the browser took the call and
 * opened nothing within `PIP_CONFIRM_MS` (the iOS Home Screen app's silent refusal, K143).
 */
export async function enterPictureInPicture(video: HTMLVideoElement, how: "tap" | "auto"): Promise<void> {
    const standard = typeof video.requestPictureInPicture === "function" && document.pictureInPictureEnabled === true;
    const api = standard ? "standard" : "webkit";
    const note = (result: string): void => {
        lastAttempt = { at: new Date().toISOString(), how, api, result };
    };
    try {
        if (video.readyState < HTMLMediaElement.HAVE_METADATA) throw new Error("The live video has not started yet");
        // Made before the request so the enter event cannot be missed; the request itself is still made before anything
        // is awaited. Caught here so a request that fails first leaves no stray rejection when the wait times out.
        const wait = opened(video, PIP_CONFIRM_MS);
        wait.catch(() => {});
        if (standard) {
            await Promise.all([video.requestPictureInPicture(), wait]);
        } else {
            const set = webkit(video).webkitSetPresentationMode;
            if (typeof set !== "function") throw new Error("This browser has no picture in picture");
            set.call(video, "picture-in-picture");
            await wait;
        }
        note("opened");
    } catch (e) {
        const reason = e instanceof Error ? `${e.name === "Error" ? "" : `${e.name}: `}${e.message}` : String(e);
        note(`refused: ${reason}`);
        throw e;
    }
}

/** Resolves when this video is in the window, rejects if it is not within `ms`. */
function opened(video: HTMLVideoElement, ms: number): Promise<void> {
    if (inPictureInPicture(video)) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const off = onPictureInPictureChange(video, (on) => {
            if (!on) return;
            clearTimeout(timer);
            off();
            resolve();
        });
        const timer = setTimeout(() => {
            off();
            // Named so a caller can tell this silent refusal from "the video has not started" (K143).
            const error = new Error("The browser accepted the request but opened no window");
            error.name = "NotOpenedError";
            reject(error);
        }, ms);
    });
}

/** Leave the window, if this video is in it. Never throws: the window may already be closing. */
export function exitPictureInPicture(video: HTMLVideoElement): void {
    try {
        if (typeof document !== "undefined" && document.pictureInPictureElement === video) {
            void document.exitPictureInPicture().catch(() => {});
            return;
        }
        if (webkit(video).webkitPresentationMode === "picture-in-picture") webkit(video).webkitSetPresentationMode?.("inline");
    } catch {
        // already left
    }
}

/** Call `listener` whenever this video goes into or out of the window, by either API (K144). Returns the unbind. */
export function onPictureInPictureChange(video: HTMLVideoElement, listener: (on: boolean) => void): () => void {
    let last = inPictureInPicture(video);
    const changed = (): void => {
        const now = inPictureInPicture(video);
        if (now === last) return;
        last = now;
        listener(now);
    };
    const events = ["enterpictureinpicture", "leavepictureinpicture", "webkitpresentationmodechanged"];
    for (const type of events) video.addEventListener(type, changed);
    return () => {
        for (const type of events) video.removeEventListener(type, changed);
    };
}

/** What the browser says about picture in picture, as lines for the About report (K140). */
export function pipReport(video: HTMLVideoElement | null): [string, string][] {
    const probe = video ? webkit(video).webkitSupportsPresentationMode : undefined;
    const attempt = lastAttempt;
    return [
        ["pip: pictureInPictureEnabled", String(document.pictureInPictureEnabled ?? "absent")],
        ["pip: requestPictureInPicture", String(typeof HTMLVideoElement.prototype.requestPictureInPicture === "function")],
        [
            "pip: webkitSupportsPresentationMode on the live video",
            !video ? "no live video" : typeof probe === "function" ? String(probe.call(video, "picture-in-picture")) : "absent",
        ],
        ["pip: live video", video ? `readyState ${video.readyState}, ${video.videoWidth} x ${video.videoHeight}, paused ${video.paused}, in window ${inPictureInPicture(video)}` : "none"],
        ["pip: last attempt", attempt ? `${attempt.at} ${attempt.how} via ${attempt.api}: ${attempt.result}` : "none"],
    ];
}
