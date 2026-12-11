// K140 to K153 and engine R9 against the REAL PiKVM through the loopback host: the live video goes into the system's
// picture-in-picture window from the More menu, and a page sent to the background with the window up keeps its WebRTC
// session (no restart on return), where the same absence without the window restarts it (R6). The page is hidden by
// bringing a second tab to the front. Nothing can leave the page as input (guard): only the Janus stream is watched.
// The automatic route (K150, K151): the page's Media Session `enterpictureinpicture` handler is captured and called
// while the page is hidden, standing in for Chrome's own call (Chrome's eligibility rules are not what is tested), and
// the window it opened must close when the page is in front again.
//   node apps/web/e2e/kvm-real-pip.mjs   (host on KVM_REAL_WEB, default http://127.0.0.1:8098)
// Writes the result JSON and a screenshot of the menu to OUT (default ~/.cache/pikvm-e2e/real-pip/).
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const puppeteer = require(`${process.env.PUPPETEER_CORE ?? `${process.env.HOME}/dev/sidekick/node_modules`}/puppeteer-core`);

const WEB = process.env.KVM_REAL_WEB ?? "http://127.0.0.1:8098";
const OUT = process.env.OUT ?? `${process.env.HOME}/.cache/pikvm-e2e/real-pip`;
const AWAY_MS = 6000; // over AWAY_RECONNECT_MS (3 s), so an absence without the window restarts the session (R6)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
mkdirSync(OUT, { recursive: true });

// Drops every input frame and every non-GET to the Pi's API, and counts peer connections.
const GUARD = `(() => {
    const g = { wsBlocked: [], httpBlocked: [] };
    Object.defineProperty(window, "__guard", { value: g });
    const isEvents = (url) => /\\/api\\/ws(\\?|$)/.test(String(url));
    const origSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
        if (isEvents(this.url)) {
            let type = "unparseable";
            try { type = JSON.parse(data).event_type; } catch {}
            if (type !== "ping") { g.wsBlocked.push(type); return; }
        }
        return origSend.call(this, data);
    };
    const path = (u) => { try { return new URL(String(u && u.url ? u.url : u), location.href).pathname; } catch { return String(u); } };
    const forbidden = (m, u) => String(m || "GET").toUpperCase() !== "GET" && path(u).startsWith("/api/");
    const origFetch = window.fetch;
    window.fetch = function (input, init) {
        const m = (init && init.method) || (input && input.method) || "GET";
        if (forbidden(m, input)) { g.httpBlocked.push(m + " " + path(input)); return Promise.reject(new TypeError("blocked")); }
        return origFetch.apply(this, arguments);
    };
    const pcs = [];
    Object.defineProperty(window, "__pcs", { value: pcs });
    const PC = window.RTCPeerConnection;
    window.RTCPeerConnection = function (...args) { const pc = new PC(...args); pcs.push(pc); return pc; };
    window.RTCPeerConnection.prototype = PC.prototype;
    Object.setPrototypeOf(window.RTCPeerConnection, PC);
    if (navigator.mediaSession) {
        const set = navigator.mediaSession.setActionHandler.bind(navigator.mediaSession);
        navigator.mediaSession.setActionHandler = (action, handler) => {
            if (action === "enterpictureinpicture") window.__pipHandler = handler;
            return set(action, handler);
        };
    }
})();`;

const browser = await puppeteer.launch({
    executablePath: process.env.CHROME ?? "/usr/bin/google-chrome",
    headless: process.env.HEADFUL !== "1",
    args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required"],
});
const page = await browser.newPage();
await page.setViewport({ width: 1400, height: 900 });
await page.evaluateOnNewDocument(GUARD);
page.on("console", (m) => {
    const t = m.text();
    if (/governor|janus|picture|error/i.test(t)) log("console:", t.slice(0, 200));
});
const other = await browser.newPage();
await page.bringToFront(); // a new tab comes to the front: the KVM page must start visible

const playing = () =>
    page.waitForFunction(() => {
        const v = document.querySelector(".kvm-video");
        return v && !v.classList.contains("hidden") && v.videoWidth > 0;
    }, { timeout: 45000 });
const probe = () =>
    page.evaluate(async () => {
        const v = document.querySelector(".kvm-video");
        const pc = window.__pcs.filter((p) => p.connectionState !== "closed").at(-1);
        let bytes = null;
        if (pc) (await pc.getStats()).forEach((s) => { if (s.type === "transport") bytes = s.bytesReceived; });
        return {
            hidden: document.hidden,
            pip: document.pictureInPictureElement === v,
            pcs: window.__pcs.length,
            live: window.__pcs.filter((p) => p.connectionState === "connected").length,
            bytes,
        };
    });
/** The More menu's entry whose words start with `prefix`, clicked for real (a trusted tap, K142). No key is ever pressed: the page would forward it. */
const menuEntry = async (prefix, click) => {
    await page.click('[data-testid="more"]');
    await sleep(300);
    const items = await page.$$(".kvm-menu button.kvm-item");
    for (const item of items) {
        const text = await item.evaluate((el) => ({ label: el.textContent ?? "", disabled: el.disabled }));
        if (!text.label.startsWith(prefix)) continue;
        if (click) await item.click();
        else await page.click('[data-testid="more"]');
        return text;
    }
    await page.click('[data-testid="more"]');
    return null;
};
/** Hide the KVM page behind the other tab for `ms`, sampling it meanwhile, then bring it back. */
const away = async (ms) => {
    await other.bringToFront();
    await sleep(ms / 2);
    const during = await probe();
    await sleep(ms / 2);
    await page.bringToFront();
    await sleep(3000);
    return during;
};

const result = { at: new Date().toISOString(), web: WEB };
try {
    await page.goto(`${WEB}/app/kvm`, { waitUntil: "domcontentloaded" });
    await playing();
    await sleep(2000);
    log("WebRTC playing");
    result.support = await page.evaluate(() => ({
        pictureInPictureEnabled: document.pictureInPictureEnabled,
        webkitProbe: typeof document.querySelector(".kvm-video").webkitSupportsPresentationMode,
    }));

    // Baseline: the same absence with no window restarts the session (R6), which proves the tab switch hides the page.
    const b0 = await probe();
    const bDuring = await away(AWAY_MS);
    await playing();
    const b1 = await probe();
    result.baseline = { before: b0, during: bDuring, after: b1, restarted: b1.pcs > b0.pcs };
    log("baseline", JSON.stringify(result.baseline));

    // Into the window from the menu.
    result.offered = await menuEntry("Picture in picture", false);
    await page.click('[data-testid="more"]');
    await sleep(300);
    await page.screenshot({ path: `${OUT}/menu.png` });
    await page.click('[data-testid="more"]');
    result.entered = await menuEntry("Picture in picture", true);
    await page.waitForFunction(() => document.pictureInPictureElement === document.querySelector(".kvm-video"), { timeout: 5000 });
    result.leaveOffered = await menuEntry("Leave picture in picture", false);
    const p0 = await probe();
    const pDuring = await away(AWAY_MS);
    const p1 = await probe();
    result.pip = { before: p0, during: pDuring, after: p1, restarted: p1.pcs > p0.pcs, bytesGrew: p1.bytes > p0.bytes };
    log("with window", JSON.stringify(result.pip));

    // Out of the window from the menu.
    result.left = await menuEntry("Leave picture in picture", true);
    await sleep(800);
    result.afterLeave = await probe();
    result.guard = await page.evaluate(() => ({ ws: window.__guard.wsBlocked.length, http: window.__guard.httpBlocked }));

    // The automatic route: the hooks are in place, the handler opens the window while hidden, and it closes on return.
    result.hooks = await page.evaluate(() => ({
        attribute: document.querySelector(".kvm-video").hasAttribute("autopictureinpicture"),
        handler: typeof window.__pipHandler === "function",
    }));
    await other.bringToFront();
    await sleep(1000);
    await page.evaluate(() => window.__pipHandler?.({ action: "enterpictureinpicture" }));
    await sleep(1500);
    result.autoHidden = await probe();
    await page.bringToFront();
    await sleep(1500);
    result.autoBack = await probe();
    log("automatic", JSON.stringify({ hooks: result.hooks, hidden: result.autoHidden, back: result.autoBack }));

    result.pass =
        result.baseline.during.hidden === true &&
        result.baseline.restarted === true &&
        result.offered?.disabled === false &&
        result.leaveOffered !== null &&
        result.pip.during.hidden === true &&
        result.pip.during.pip === true &&
        result.pip.restarted === false &&
        result.pip.bytesGrew === true &&
        result.afterLeave.pip === false &&
        result.hooks.attribute === true &&
        result.hooks.handler === true &&
        result.autoHidden.hidden === true &&
        result.autoHidden.pip === true &&
        result.autoBack.pip === false;
} catch (e) {
    result.error = String(e?.stack ?? e);
    result.pass = false;
} finally {
    writeFileSync(`${OUT}/result.json`, `${JSON.stringify(result, null, 2)}\n`);
    log("result", JSON.stringify(result));
    await browser.close();
}
process.exit(result.pass ? 0 : 1);
