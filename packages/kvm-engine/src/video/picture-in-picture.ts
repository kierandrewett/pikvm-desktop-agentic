/**
 * The stream's `<video>` in the system's floating picture-in-picture window: whether the browser can do it, asking for
 * it, leaving it, and hearing when it changes. Two APIs: the standard one, and WebKit's presentation mode, which iOS
 * has had longer and which is the only honest answer in an iOS Home Screen app (`apps/web/src/kvm/FAILURE_MODES.md`,
 * K140 to K149; engine R9).
 */

/** WebKit's own presentation-mode API on `<video>`, which the DOM typings do not carry. */
interface WebkitVideo extends HTMLVideoElement {
    readonly webkitPresentationMode?: "inline" | "fullscreen" | "picture-in-picture";
    webkitSupportsPresentationMode?(mode: string): boolean;
    webkitSetPresentationMode?(mode: string): void;
}

/**
 * - `yes`: the browser can put this video in the window.
 * - `home-screen`: an iOS Home Screen app, where WebKit refuses it (bug 303885) though Safari on the same phone can.
 * - `no`: the browser has no picture in picture, or it is switched off.
 */
export type PipSupport = "yes" | "home-screen" | "no";

const webkit = (video: HTMLVideoElement): WebkitVideo => video as WebkitVideo;

/**
 * What the browser says about this video. Where WebKit's probe exists it decides: an iOS Home Screen app reports the
 * standard `pictureInPictureEnabled` as true and then refuses every request, and the probe is the one answer there
 * that is right, so the action reappears by itself if Apple fixes the container (K140).
 */
export function pipSupport(video: HTMLVideoElement): PipSupport {
    if (video.disablePictureInPicture) return "no";
    const probe = webkit(video).webkitSupportsPresentationMode;
    if (typeof probe === "function") {
        if (probe.call(video, "picture-in-picture")) return "yes";
        return (navigator as Navigator & { standalone?: boolean }).standalone === true ? "home-screen" : "no";
    }
    return document.pictureInPictureEnabled === true && typeof video.requestPictureInPicture === "function" ? "yes" : "no";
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

/**
 * Ask for the window. Must run inside the tap that asked (K142). Rejects with the browser's own reason; resolves once
 * the browser has accepted (the standard API) or been asked (WebKit's, which answers only through its event).
 */
export async function enterPictureInPicture(video: HTMLVideoElement): Promise<void> {
    if (video.readyState < HTMLMediaElement.HAVE_METADATA) throw new Error("The live video has not started yet");
    if (typeof video.requestPictureInPicture === "function" && document.pictureInPictureEnabled) {
        await video.requestPictureInPicture();
        return;
    }
    const set = webkit(video).webkitSetPresentationMode;
    if (typeof set !== "function") throw new Error("This browser has no picture in picture");
    set.call(video, "picture-in-picture");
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
