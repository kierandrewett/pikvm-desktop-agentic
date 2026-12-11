# Picture in picture against the real PiKVM (2026-12-11)

Checks K140 to K153 (`apps/web/src/kvm/FAILURE_MODES.md`) and engine R9 (`packages/kvm-engine/src/video/FAILURE_MODES.md`) in desktop Chrome, against the real Pi through the loopback host. Two runs: the first on `3cab73bd` (manual window), the second on the working tree after the gate was removed and the automatic route added (committed as the next two commits).

## Command

```sh
# Host built from the working tree, real Pi credentials from the desktop app's pikvm.json (never printed).
yarn workspace @pikvm/web build && yarn build
HOST=127.0.0.1 PORT=8098 PIKVM_URL=... PIKVM_USER=... PIKVM_PASSWORD=... node dist/web-server.js
node apps/web/e2e/kvm-real-pip.mjs
```

Environment: headless Google Chrome through puppeteer-core, 1400x900. The guard drops every input frame and every non-GET to `/api/`, so the run sends nothing to the target (`guard: ws 0, http []`).

## Result: pass (both runs)

Second run (the numbers below):

| Step | Hidden | In the window | Peer connections | Restarted |
| --- | --- | --- | --- | --- |
| Baseline: 6 s behind another tab, no window | yes | no | 1 then 2 | yes (R6) |
| 6 s behind another tab with the window up | yes | yes | 2 then 2 | no (R9) |
| Automatic: handler called while hidden | yes | yes | 2 | no |
| Automatic: page in front again | no | no (closed, K151) | 2 | no |

- The More menu offered "Picture in picture" enabled while WebRTC played; after the click it offered "Leave picture in picture", and `document.pictureInPictureElement` was the stream's video.
- With the window up, the transport kept receiving while the page was hidden (569 275 to 1 421 290 bytes) and the session was not replaced on return.
- "Leave picture in picture" closed the window.
- With the setting on (the default), the video had `autopictureinpicture` and the page had registered a Media Session `enterpictureinpicture` handler. The run captured that handler and called it while the page was hidden, standing in for Chrome's own call: the window opened, and closed when the page came to the front.
- Settings > About > Display report carried the `pip:` lines (`pictureInPictureEnabled: true`, `webkitSupportsPresentationMode ...: absent` in Chrome, `last attempt: none`).

Artifacts: `~/.cache/pikvm-e2e/real-pip/result.json` and `menu.png` (the menu over the live screen, not committed: it shows the work PC).

## Not covered here

- Chrome's own decision to call the handler (its eligibility rules: audible media or camera/mic, engagement or the site's permission). The run calls the handler itself.
- iOS. A Home Screen app on iOS refused picture in picture up to at least iOS 26.6 (WebKit bug 303885). The action is no longer gated on WebKit's probe: a press on the phone decides, and a refusal is shown and kept in the About report.
- Whether iOS keeps the WebRTC session running while the app is in the background with the window up, and whether iOS opens the window by itself from inline playback.
