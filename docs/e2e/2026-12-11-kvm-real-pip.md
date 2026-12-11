# Picture in picture against the real PiKVM (2026-12-11)

Checks K140 to K149 (`apps/web/src/kvm/FAILURE_MODES.md`) and engine R9 (`packages/kvm-engine/src/video/FAILURE_MODES.md`) in desktop Chrome, against the real Pi through the loopback host.

## Command

```sh
# Host built from the working tree, real Pi credentials from the desktop app's pikvm.json (never printed).
yarn workspace @pikvm/web build && yarn build
HOST=127.0.0.1 PORT=8098 PIKVM_URL=... PIKVM_USER=... PIKVM_PASSWORD=... node dist/web-server.js
node apps/web/e2e/kvm-real-pip.mjs
```

Environment: headless Google Chrome through puppeteer-core, 1400x900. The guard drops every input frame and every non-GET to `/api/`, so the run sends nothing to the target (`guard: ws 0, http []`).

## Result: pass

| Step | Hidden | In the window | Peer connections | Restarted |
| --- | --- | --- | --- | --- |
| Baseline: 6 s behind another tab, no window | yes | no | 1 then 2 | yes (R6) |
| 6 s behind another tab with the window up | yes | yes | 2 then 2 | no (R9) |

- The More menu offered "Picture in picture" enabled while WebRTC played; after the click it offered "Leave picture in picture", and `document.pictureInPictureElement` was the stream's video.
- With the window up, the transport kept receiving while the page was hidden (1 153 125 to 1 804 847 bytes) and the session was not replaced on return.
- "Leave picture in picture" closed the window.

Artifacts: `~/.cache/pikvm-e2e/real-pip/result.json` and `menu.png` (the menu over the live screen, not committed: it shows the work PC).

## Not covered here

- iOS. A Home Screen app on iOS refused picture in picture up to at least iOS 26.6 (WebKit bug 303885). The page reads `webkitSupportsPresentationMode` and says "only in Safari" there; whether iOS 27.2 still refuses needs the phone.
- Whether iOS keeps the WebRTC session running while the app is in the background with the window up.
