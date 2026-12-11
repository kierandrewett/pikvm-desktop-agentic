// Failure modes K18 and K20 in FAILURE_MODES.md.

import { afterEach, describe, expect, it, vi } from "vitest";
import { resolvePreset } from "./camera";
import { createFieldFocus } from "./field-focus";
import { createJanusBridge } from "./janus-stream";
import { createPictureController, type PictureController } from "./picture-controller";
import { openRig } from "./test-support";

const made: PictureController[] = [];
afterEach(() => {
    for (const c of made.splice(0)) c.dispose();
    vi.unstubAllGlobals();
});

async function mount(extra: { desktop?: boolean } = {}) {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
    const rig = await openRig();
    const pane = document.createElement("div");
    const img = document.createElement("img");
    const video = document.createElement("video");
    const freeze = document.createElement("canvas");
    const cursor = document.createElement("div");
    const remote = document.createElement("div");
    const lens = document.createElement("canvas");
    pane.append(img, video, freeze, cursor, remote, lens);
    document.body.appendChild(pane);
    const controller = createPictureController({
        session: rig.session,
        elements: { pane, img, video, freeze, cursor, remote, lens },
        focus: createFieldFocus(rig.clock),
        desktop: extra.desktop ?? false,
        prefs: { active: true, touchMode: "trackpad", touchHid: "abs", dragLock: false, modalOpen: false, locked: false, windowFocused: true, watching: false, pipAuto: false },
    });
    made.push(controller);
    return { rig, controller, img, video, freeze, pane, cursor };
}

describe("the view", () => {
    it("K18: a zoom reaches the image, the video and the held frame together, and the published scale is the machine's", async () => {
        const { controller, img, video, freeze } = await mount();
        expect(controller.store.getState().scale).toBe(1);

        controller.pointer.send({ type: "wheel", x: 10, y: 10, deltaY: -100, modifier: "control" });
        const scale = controller.pointer.machine.currentView.scale;
        expect(scale).toBeGreaterThan(1);
        expect(controller.store.getState().scale).toBe(scale);
        for (const el of [img, video, freeze]) expect(el.style.transform).toContain(`scale(${scale.toFixed(4)})`);
    });

    it("K18: resetting restores the whole picture on all three and publishes scale 1", async () => {
        const { controller, img, video, freeze } = await mount();
        controller.pointer.send({ type: "wheel", x: 10, y: 10, deltaY: -100, modifier: "control" });
        controller.resetZoom();
        expect(controller.pointer.machine.currentView.scale).toBe(1);
        expect(controller.store.getState().scale).toBe(1);
        for (const el of [img, video, freeze]) expect(el.style.transform).toMatch(/scale\(1(\.0+)?\)/);
    });

    it("the picture starts out connecting, in a mode not yet decided", async () => {
        const { controller } = await mount();
        expect(controller.store.getState()).toMatchObject({ signal: "connecting", mode: "detecting", webrtc: false, fullUi: false });
        expect(controller.store.getState().audio.available).toBe(false);
    });

    it("the Pi's UI over the picture is a state the screen can read, and the machine is told", async () => {
        const { controller } = await mount();
        controller.setFullUi(true);
        expect(controller.store.getState().fullUi).toBe(true);
        controller.setFullUi(false);
        expect(controller.store.getState().fullUi).toBe(false);
    });
});

describe("the resolution toast", () => {
    it("pops when the first real frame arrives, once, then fades and empties", async () => {
        const { rig, controller, img } = await mount();
        Object.defineProperty(img, "naturalWidth", { configurable: true, value: 1920 });
        Object.defineProperty(img, "naturalHeight", { configurable: true, value: 1080 });
        img.dispatchEvent(new Event("load"));
        expect(controller.store.getState().res).toEqual({ text: "1920 \u00d7 1080  \u00b7  MJPEG", av: "", show: true });

        // The same picture again is not news.
        rig.clock.advance(2600);
        expect(controller.store.getState().res.show).toBe(false);
        img.dispatchEvent(new Event("load"));
        expect(controller.store.getState().res.show).toBe(false);

        rig.clock.advance(300);
        expect(controller.store.getState().res.text).toBe("");
    });

    it("says nothing before there is a real frame", async () => {
        const { controller, img } = await mount();
        img.dispatchEvent(new Event("load"));
        expect(controller.store.getState().res.show).toBe(false);
    });
});

describe("input offline", () => {
    it("the pointer over the picture says it cannot be used, and the blob is not left claiming a remote cursor", async () => {
        const { rig, pane, cursor } = await mount();
        cursor.style.display = "block";
        rig.hub.last.serverClose();
        await rig.clock.settle();
        expect(pane.style.cursor).toBe("not-allowed");
        expect(cursor.style.display).toBe("none");

        await rig.clock.advanceAsync(1300);
        rig.hub.last.serverOpen();
        await rig.clock.settle();
        expect(pane.style.cursor).toBe("");
    });
});

describe("the session", () => {
    it("K20: the link lifecycle is bound once: a long stay in the background replaces the socket exactly once", async () => {
        const rig = await openRig({ bindLifecycle: true });
        // A second screen mounting calls start again; it must not bind a second listener.
        rig.session.start();
        rig.session.start();
        let hidden = false;
        vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);

        hidden = true;
        document.dispatchEvent(new Event("visibilitychange"));
        rig.clock.advance(5000);
        hidden = false;
        document.dispatchEvent(new Event("visibilitychange"));
        await rig.clock.settle();

        expect(rig.hub.sockets).toHaveLength(2);
        await rig.session.stop();
    });

    it("K20: the network coming back replaces the socket too, once", async () => {
        const rig = await openRig({ bindLifecycle: true });
        rig.session.start();
        window.dispatchEvent(new Event("online"));
        await rig.clock.settle();
        expect(rig.hub.sockets).toHaveLength(2);
        await rig.session.stop();
    });

    it("stopping the session lets go of whatever the target is holding", async () => {
        const rig = await openRig();
        rig.session.keyboard.modifiers.press("ShiftLeft");
        await rig.session.stop();
        expect(rig.hub.sockets[0]?.commands().map((c) => c.event)).toContainEqual({ key: "ShiftLeft", state: false });
    });
});

describe("WebRTC", () => {
    it("is offered only where the browser can do it, so a phone without it stays on MJPEG", () => {
        const video = document.createElement("video");
        const bridge = createJanusBridge(video, { micDeviceId: () => "", cam: () => ({ deviceId: "", preset: resolvePreset("") }), wantAudio: () => true, wantCam: () => false, wantMic: () => false });
        vi.stubGlobal("RTCPeerConnection", undefined);
        expect(bridge.port.available()).toBe(false);
        vi.stubGlobal("RTCPeerConnection", class {});
        expect(bridge.port.available()).toBe(true);
        expect(bridge.current()).toBeNull();
    });
});

describe("K38: sound waiting for a tap", () => {
    /** A picture whose WebRTC is up and whose video is still muted, as on an iPhone before the first tap. */
    async function waiting() {
        const made = await mount();
        const play = vi.fn(() => Promise.resolve());
        Object.defineProperty(made.video, "play", { configurable: true, value: play });
        made.video.muted = true;
        // The controller shows its store read-only; the same object is writable inside it, and a fake Janus is far more than this needs.
        const store = made.controller.store as unknown as { getState(): object; setState(next: object): void };
        store.setState({ ...store.getState(), webrtc: true });
        return { ...made, play };
    }

    it("pressing the speaker while sound waits turns it on, and does not turn it off", async () => {
        const { controller, video, play } = await waiting();
        controller.toggleAudio();
        expect(play).toHaveBeenCalledTimes(1);
        expect(video.muted).toBe(false);
        expect(controller.store.getState().audio.audioOn).toBe(true);
        await Promise.resolve();
        expect(controller.store.getState().audio.blocked).toBe(false);
    });

    it("once sound is on, the same press turns it off", async () => {
        const { controller, video } = await waiting();
        controller.toggleAudio();
        await Promise.resolve();
        controller.toggleAudio();
        expect(video.muted).toBe(true);
        expect(controller.store.getState().audio.audioOn).toBe(false);
    });

    it("a refused unmute leaves it muted and waiting for the next tap, and says so once", async () => {
        const { controller, video, play } = await waiting();
        play.mockImplementationOnce(() => Promise.reject(new Error("NotAllowedError")));
        controller.toggleAudio();
        await Promise.resolve();
        await Promise.resolve();
        expect(video.muted).toBe(true);
        expect(controller.store.getState().audio.blocked).toBe(true);
        expect(controller.store.getState().audio.audioOn).toBe(true);
        document.dispatchEvent(new Event("pointerup", { bubbles: true }));
        await Promise.resolve();
        expect(video.muted).toBe(false);
        expect(controller.store.getState().audio.blocked).toBe(false);
    });
});

describe("the KVM behind another tab", () => {
    it("takes no gestures: the pointer machine is told a modal owns it", async () => {
        const { controller } = await mount();
        expect(controller.pointer.machine.environment.modalOpen).toBe(false);
        controller.setPrefs({ active: false });
        expect(controller.pointer.machine.environment.modalOpen).toBe(true);
        controller.setPrefs({ active: true });
        expect(controller.pointer.machine.environment.modalOpen).toBe(false);
    });

    it("a real dialog stays open across a tab change", async () => {
        const { controller } = await mount();
        controller.setPrefs({ modalOpen: true });
        controller.setPrefs({ active: false });
        controller.setPrefs({ active: true });
        expect(controller.pointer.machine.environment.modalOpen).toBe(true);
    });

    it("keeps its picture: the elements are the same and the signal is not reset", async () => {
        const { controller, img } = await mount();
        const before = { signal: controller.store.getState().signal, src: img.getAttribute("src") };
        controller.setPrefs({ active: false });
        controller.setPrefs({ active: true });
        expect(controller.store.getState().signal).toBe(before.signal);
        expect(img.getAttribute("src")).toBe(before.src);
    });
});
