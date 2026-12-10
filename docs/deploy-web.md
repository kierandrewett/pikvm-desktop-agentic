# Deploying the web host

One image, `deploy/Dockerfile`, holds everything: the web host (`src/web-server.ts`), which serves the app and
proxies the PiKVM, the chat server it runs in the same process, and omp's standalone binary, which is the agent.
There is no sidecar, no Python and no Bun. The agent is spawned by the host, once per active conversation, and
reaches the PiKVM only through the host's own tools.

```mermaid
flowchart LR
    pi[PiKVM snapshot every 1 s] --> zone[zone diff on the 128x72 grey grid, held 1.2 s]
    zone -->|a pop-up appeared| here{you are using this window?}
    here -->|yes| held[held back, logged]
    here -->|no| crop[crop of the cells that changed]
    crop --> ocr[OCR on this host, own process]
    ocr --> rules[text rules: a call, or ordinary]
    rules -->|a call| push[Web Push]
    rules -->|no chat model| push
    rules -->|a chat model is set| read[step 1, READ: the text to facts, runs to the end]
    read --> judge[step 2, JUDGE: worth interrupting you? runs to the end]
    read -.->|failed twice: the lines as read| judge
    judge -->|yes: its body| push
    judge -->|no: a reason, nothing sent| no[not urgent, logged]
    judge -.->|late or failed: fail open, the facts' text| push
```

## The image

```sh
make image                       # podman build --format docker -f deploy/Dockerfile -t pikvm-kvm:local .
make image IMAGE_TOOL=docker     # or docker; IMAGE=name:tag renames the result
```

Built from the repository root, in four stages:

1. **omp.** `scripts/fetch-omp.mjs` downloads the release asset for the image's architecture (`linux-x64` or
   `linux-arm64`, by `TARGETARCH`) and checks it against the sha256 in `deploy/omp.lock`. A mismatch fails the build.
2. **build.** `yarn install --immutable`, `yarn build` and the web app's build.
3. **speech models.** `scripts/fetch-asr.mjs` downloads the transcription models and checks each against the sha256 in
   `deploy/asr.lock` (the session recordings' transcriber).
4. **runtime** (`node:22-bookworm-slim`). `tini`, `ca-certificates`, `ffmpeg` (decodes the audio for transcription), `sharp` (the build argument `SHARP_VERSION`,
   for screenshot resize and crop; a native addon with a prebuilt binary, so the image is glibc and not alpine),
   `onnxruntime-node` and `sherpa-onnx-node` (each checked by npm integrity against `deploy/ocr.lock` and `deploy/asr.lock`),
   `dist/`, `apps/web/dist`, the models and the binary at `/opt/omp/omp`.

It runs as uid 10001, writes only `/data` and `/tmp`, needs no capability, and has a healthcheck on `/app/login`.
Session recordings write their raw video (about 10 MB a minute until it is re-encoded) under `/data/recordings/<id>/capture`, never to
`/tmp`, which is a tmpfs here and so RAM: give `/data` a disk with room (`PIKVM_RECORDINGS_MAX_BYTES` is 10 GiB by default). The
host reaches the PiKVM over UDP as well as HTTPS for the recording (the same WebRTC media the page watches), and asks for a 4 MiB
UDP receive buffer, which the kernel grants up to `net.core.rmem_max` (4 MiB in the container; the host logs a warning if it
gets less than 1 MiB, and keyframes can then be lost). `read_only`, `cap_drop: [ALL]` and `no-new-privileges` are enough: nothing
here needs a capability (the re-encoder only lowers its own priority with `nice`).
The recommended posture is:

```yaml
read_only: true
tmpfs: [/tmp]
cap_drop: [ALL]
security_opt: ["no-new-privileges:true"]
```

podman builds OCI images by default, and OCI has no `HEALTHCHECK`; `make image` passes `--format docker` for podman.

### Environment

| Variable | Required | Meaning |
| --- | --- | --- |
| `PIKVM_URL` | yes | The PiKVM, e.g. `https://pikvm.example.ts.net`. |
| `PIKVM_USER` | no | kvmd user (default `admin`). |
| `PIKVM_PASSWORD` | yes | kvmd password. Held by the host only; never in the agent's environment, files or prompt. |
| `PIKVM_ACCESS_TOKEN` | one method needed | Sign-in method 1, the access token: `Authorization: Bearer <token>` for a remote PiKVM Desktop or a script, and a token field on the sign-in page. A wrong bearer gets 401; unset, every bearer is refused. |
| `PIKVM_SYNC_ALLOW_HTTP` | no | `1` accepts a bearer over plain http from a non-loopback peer. Default: refused, so a token never crosses a network in clear. |
| `PIKVM_LOGIN_USER`, `PIKVM_LOGIN_PASSWORD_HASH` or `PIKVM_LOGIN_PASSWORD` | one method needed | Sign-in method 2, a password: the user name and an scrypt hash (`node dist/web-server.js --hash-password`) or the plain password. |
| `PIKVM_OIDC_ISSUER`, `PIKVM_OIDC_CLIENT_ID`, `PIKVM_OIDC_CLIENT_SECRET`, `PIKVM_OIDC_SCOPES`, `PIKVM_OIDC_ALLOWED_GROUPS`, `PIKVM_OIDC_ALLOWED_EMAILS`, `PIKVM_OIDC_ALLOWED_SUBJECTS` | one method needed | Sign-in method 3, OpenID Connect, with `PIKVM_PUBLIC_URL`. Every variable is explained under "Running it". |
| `PIKVM_PUBLIC_URL` | for OIDC | The https origin users see, e.g. `https://kvm.example.com`; the OIDC redirect URI is `<PIKVM_PUBLIC_URL>/app/auth/callback`. An https value also marks the session cookie `Secure` and lets the password and token forms through. |
| `PIKVM_TRUST_PROXY` | no | `1`: believe `X-Forwarded-Proto` and the last `X-Forwarded-For` hop from the reverse proxy in front. Unset: those headers are ignored. |
| `PIKVM_SESSION_SECRET` | no | At least 32 characters, the key that signs session cookies. Unset: a random one is kept in `<PIKVM_DATA_DIR>/session-secret`. |
| `PORT` | no | Listen port (default `8080`). |
| `PIKVM_DATA_DIR` | no | The data volume (image default `/data`). |
| `PIKVM_KEYBOARD_LAYOUT`, `PIKVM_JIGGLER` | no | As before. |
| `OMP_BIN` | no | The agent binary (image default `/opt/omp/omp`). |
| `PIKVM_WATCH_INTERVAL_MS` | no | How often the watch looks at the screen (default `1000`; values under `1000` are raised to `1000`). |
| `PIKVM_WATCH_SETTLE_MS` | no | How long a pop-up must stay before it counts (default `1200`). |
| `PIKVM_WATCH_MIN_GAP_SEC` | no | At most one check per watch in this many seconds (default `4`). |
| `PIKVM_WATCH_DAILY_CAP` | no | At most this many checks per watch in 24 hours (default `500`). |
| `PIKVM_WATCH_READ_TIMEOUT_MS`, `PIKVM_WATCH_JUDGE_TIMEOUT_MS` | no | The hang guard of each of the chat model's two steps, in ms (default `120000` each): how long a model that has said nothing at all is waited for. A slow model is not cut off by it; only one that never answers. |
| `PIKVM_OCR_MODELS`, `PIKVM_OCR_WORKER`, `PIKVM_OCR_THREADS` | no | The OCR that reads pop-ups: the models directory (image default `/opt/ocr/models`), its worker script (default `ocr-worker.js` beside the bundle) and onnxruntime's threads in it (default `2`). |
| `PIKVM_RECORDINGS_RETENTION_DAYS`, `PIKVM_RECORDINGS_MAX_BYTES`, `PIKVM_RECORDINGS_MAX_RECORDING_BYTES`, `PIKVM_RECORDINGS_MAX_RAW_BACKLOG_BYTES`, `PIKVM_RECORDINGS_KEYFRAME_SECONDS`, `PIKVM_RECORDINGS_SEGMENT_SECONDS`, `PIKVM_RECORDINGS_UDP_RCVBUF_BYTES`, `PIKVM_ASR_MODELS`, `PIKVM_ASR_WORKER`, `PIKVM_ASR_THREADS`, `PIKVM_ASR_SPEAKER_THRESHOLD`, `PIKVM_ASR_DIARIZER`, `PIKVM_NEMOTRON_DIR` | no | Session recordings, made by the host: how long they are kept (default 30 days, `0` keeps them), the disk limits (10 GiB in all, 2 GiB each, 2 GiB of raw video waiting to be re-encoded), how often the host asks the PiKVM for a keyframe (30 s) and how long the raw segments are (300 s), the UDP receive buffer for the Pi's media (4 MiB), and the transcriber's models directory (image default `/opt/asr/models`), worker script, threads (default `2`), diarization threshold (default `0.85`), speaker diarizer (default `sherpa`, or `nemotron`) and the Nemotron engine's directory (default `/opt/nemotron`). See "Session recordings". |
| `PIKVM_RECORDINGS_TRANSCRIPT_RETENTION_DAYS`, `PIKVM_RECORDINGS_ARCHIVE_DIR`, `PIKVM_RECORDINGS_ARCHIVE_BACKFILL` | no | Session recordings kept longer or copied out. A finished recording keeps its transcript after its file is deleted for this many days (default `0`: for ever). An absolute folder (typically a share on another machine) gets a checked copy of each file, and only then may the host delete its own; `1` copies the recordings the host already holds, not only those made while the folder is set. See "Disk, retention and the variables". |
| `PIKVM_WATCH_LOG_TEXT` | no | `1` puts the OCR text of a pop-up in `checks.jsonl`, and the notification's title and body when they are the rules' own words. Never the chat model's words, with or without it. Off by default: the log then says what kind of pop-up it was and how long it was, not what it said. |
| `PIKVM_PUSH_SUBJECT` | no | The VAPID contact (`mailto:` or `https:`) for a push whose device did not report the address it was opened at. Normally unset: each device reports it. |
| `PIKVM_PUSH_ALLOW_LOCAL` | no | `1` accepts push subscriptions on any address, loopback and plain http included. For tests and local runs only: left off, only the push services browsers use are accepted. |

`PIKVM_HARNESS_URL`, `PIKVM_HARNESS_TOKEN`, `PIKVM_DESKTOP_URL` and `PIKVM_DESKTOP_TOKEN` are gone: there is no
sidecar to point at.

The data volume holds, and is the only thing that needs backing up:

| Path | What |
| --- | --- |
| `settings.json` | The host's settings. |
| `chat/` | The chat database, per-conversation files, the agent's `HOME`, and provider keys entered in Settings (mode 0600, write-only from the browser). |
| `push-vapid.json` | The server's Web Push key pair, made once on first use (mode 0600). **Back it up with the volume and never delete it**: a new pair orphans every device's subscription. |
| `chat/users/<id>/watch/` | One user's screen watch (directory 0700, files 0600): `settings.json` (on or off, the rule, the corner; fields of older versions are ignored), `checks.jsonl` (one line per check, rotated at 512 KB to `checks.jsonl.1`) and `push-subscriptions.json` (the devices). Today there is one user, `operator`. |
| `recordings/<id>/` | One session recording (directory 0700, files 0600): `<id>.mp4` (made by the host) or `recording.webm` / `recording.mp4` (one an older version's browser uploaded), `meta.json` (with the title, if it was renamed and `mediaRemovedAt` once the file is gone), `transcript.json`, `transcript.txt`, `capture/` while the host records and re-encodes it (**raw video, about 10 MB a minute until it is re-encoded: keep it on the data volume**), and `work/` while a transcription runs. The file is deleted `PIKVM_RECORDINGS_RETENTION_DAYS` (30) days after the recording ended; the transcript stays until `PIKVM_RECORDINGS_TRANSCRIPT_RETENTION_DAYS`; see "Session recordings". |
| `PIKVM_RECORDINGS_ARCHIVE_DIR/<id>/` | The archive copy of a recording's file, when the archive folder is set: the same file name, written as `<file>.part`, checked by size and SHA-256 and then renamed into place. The host never deletes anything here. A file already there under the same name is left alone unless it is byte-identical to the copy. |
| `recordings/index.db` | The search index over the transcripts and titles: a copy, rebuilt at start if missing or stale (see "Search"). Safe to delete; it is not worth backing up. |
| `youtube.json` | YouTube uploads (Settings, YouTube uploads): the OAuth client ID and type, the connected channel, whether new recordings are uploaded and with what visibility. No secret. |
| `youtube-credentials.json` | The OAuth client secret and the connected account's refresh token (mode 0600, written atomically). Never sent to a browser. Deleting it disconnects the account. |

Model providers are set in the app: Settings, then Providers, then add a base URL and key. Sign-in with a provider
account (the old Claude and Codex CLI flows) is not part of this image.

## Screen watch (notifications to the installed app)

The server can watch one corner of the PiKVM's screen by itself, with no browser open, and send a notification to the installed
home-screen app when a pop-up appears there (a toast: Windows shows them at the bottom right and keeps them about 5 s). It is per user
and off until switched on in Settings, Notifications. It is one poller on the PiKVM, shared by everyone who has theirs on, and it runs
only while at least one person does. There is one mode: the settings are on or off, **Where pop-ups appear** (bottom right, top right,
bottom left, top left; stored as a rectangle of the frame in fractions, `alertZone`, default x 0.62 to 1, y 0.55 to 1, so a custom rectangle
can be offered later) and optional extra instructions in the person's own words (stored as `rule`).

```mermaid
flowchart LR
    pi[PiKVM snapshot every 1 s] --> zone[zone diff on the 128x72 grey grid, held 1.2 s]
    zone -->|a pop-up appeared| here{you are using this window?}
    here -->|yes| held[held back, logged]
    here -->|no| crop[crop of the cells that changed]
    crop --> ocr[OCR on this host, own process]
    ocr --> rules[text rules: urgent or ordinary]
    rules -->|a chat model is set, not for an urgent one| chat[your chat model: the text only]
    rules -->|no chat model| push[Web Push]
    chat --> push
```

1. **The zone diff (free).** Every `PIKVM_WATCH_INTERVAL_MS` (**1 s**) the host takes `/api/streamer/snapshot`, reduces it to a 128 x 72
   grey grid (a cell is 15 px of a 1920 px frame) and compares the zone's cells with the zone as it was: 49 x 33 = 1617 cells for the
   default. A cell has changed when its grey level moved by at least 10 of 255; the zone has changed when **1.5 %** of its cells did (25
   cells). Calibrated on 1920 x 1080 frames drawn for the run (`docs/e2e/2026-11-05-fast-alerts.md`): a blinking caret is 0.12 %, the
   taskbar clock changing 0 %, the mouse pointer 0.19 to 0.25 %, a tray icon 0.31 %, a turning spinner up to 0.43 %, JPEG re-encoding or
   codec noise 0 %; a dark-card toast is 8.5 to 12.7 %, a light-card toast 10.3 to 17.2 %, a toast with two buttons 10.6 to 15.8 %, the
   weakest toast tried (one dark line on a near-identical dark desktop) 7.2 %. A change counts as a pop-up once it has **held 1.2 s**
   (`PIKVM_WATCH_SETTLE_MS`; a toast slides in over about 0.3 s). It is **not dropped if it goes away**: it is read from the look that
   confirmed it, or, if it had gone again by then, from the last look that saw it. More than half the zone changing is a window or the
   desktop, not a pop-up: logged as skipped and not read. When a change is pending the host makes one extra look at the moment it will
   have held long enough, so the wait is the settle time and not that plus a look. Nothing else runs unless this fires.
2. **A crop of what changed.** The cells that changed, plus two cells of margin (about 30 px), inside the zone: usually about 420 x 200 px
   at 1080p. Text the OCR finds outside the changed cells is the window behind the pop-up and is left out.
3. **OCR on this host.** PP-OCRv4 mobile (PaddleOCR's detector and recogniser as ONNX) through onnxruntime-node, in a forked process of its
   own (`dist/ocr-worker.js`), warm once the watch is on, one read at a time, 4 s limit (then it is killed and restarted). It opens no
   socket. Chosen by benchmark (`docs/e2e/2026-11-05-fast-alerts-ocr.md`): on the Xeon E5-2680 v4 the image runs on, under load 14,
   **165 ms median (p95 245) for the crop, 771 ms (p95 981) if the whole zone were read**, every word found; tesseract and tesseract.js were
   no faster on the crop and read dark cards badly. **onnxruntime's telemetry is switched off.** The Linux build of onnxruntime-node
   includes Microsoft's 1DS telemetry (endpoint `mobile.events.data.microsoft.com`). The host forces `ORT_DISABLE_TELEMETRY=1` in the OCR
   worker's environment (`ocr-engine.ts` sets it after the host's own environment, so a value in it cannot turn it back on;
   `ocr-worker.ts` sets it again; the image's `ENV` has it too), and a unit test holds this. If the OCR times out, fails or reads fewer than 3
   words, the check is logged with the reason and nothing is sent.
4. **Text rules** (`src/server/watch/toast-rules.ts`, deterministic). A pop-up that says someone is calling (incoming call, is calling,
   calling you, ringing, wants to call, or Accept/Answer with Decline/Reject/Ignore) is pushed as **"Incoming call: <who>"** with Web Push
   `Urgency: high`, a **60 s** TTL, and a tag per caller. A pop-up that names its app is pushed under that name, as "sender: first line"
   (at most 300 characters; the phone cuts it to what fits); any other shows its lines. Urgency normal, a 5 minute TTL and a tag of its
   text. Buttons, close glyphs and clock times are dropped; fewer than 3 words is nothing. The **same pop-up text inside 30 s is notified
   once**.
5. **Is it plainly noise? The Decisions model (optional, Settings, Models, Decisions).** If one is set, the OCR text and your rule go to it
   first as one yes/no question ("does the owner need to know now or within minutes?"). A decisions model on OpenRouter (Jev,
   Perplexity Decider, Liquid d1 and others, listed from `/api/v1/models?output_modalities=decisions`) answers a probability at about
   $0.00001 a call; any chat model can fill the role and is asked for a JSON probability. An answer of **0.15 or less** ends the check
   (outcome `no`, `decided` in the log): nothing is read by the chat model, and nothing is sent. Any other answer, no answer, a failure or
   a timeout goes on to step 6 as if no decisions model were set, so it can only save requests and never lose a notification. A call
   (someone is calling) never waits for it. The OpenRouter calls use your own OpenRouter key from Settings, Providers, directly, because
   the decisions endpoint is outside the chat API.
6. **Is it worth interrupting you? Your chat model, in two steps (optional).** If the app has a chat model configured (Settings, Models:
   the Small tasks role, else Fast, else the default model, on whatever provider it names, through the chat server's own stored credential
   and API type; no provider is built in here), the OCR **text** (never the picture) goes to it in **two small requests**, each asked
   for JSON (JSON mode where the provider has one; a server that refuses the option is asked again without it). Every word the model
   is told is in `src/server/watch/prompts.ts`, with the reasoning behind it; the parsing and the checks are in `judge.ts`.
   - **Step 1, READ** copies and judges nothing. It writes down everything the pop-up shows as one JSON object: `source` (the app or
     site it names), `from`, `subject`, `text` (every line, joined), `when`, `numbers_and_codes`, `actions` (buttons or choices shown) and
     `urgent_words` (now, urgent, today, overdue, expires...). It misses nothing, never invents or guesses a name, keeps every number, and
     repairs a word the OCR ran together ("thereview") only when the text makes the right word clear. Two worked examples.
   - **Step 2, JUDGE** decides: it gets those facts (compact JSON, empty fields left out; or the lines as read if step 1
     failed) and the person's extra instructions, decides whether this is worth interrupting them for, and writes the body. Its answer
     is `{reason, notify, body, title}` where `reason` is one of `call, person_waiting, time_critical, security, failure, money_legal,
     real_world, routine, marketing_social, chatter, duplicate, rule, other` (asked first, so the category decides the yes or no).
   - **What needs immediate attention** (the test is "needed now or within minutes", not "important"): someone calling, a call or video
     invitation ringing, a missed call from a person; a real person waiting on you (a direct message or mail that asks a question, asks
     for something or waits for a reply, most of all with time pressure, or that names you); something starting now or very soon (a
     meeting or event within about 15 minutes, a reminder for a time today); security and access (a sign-in to approve, a one-time code, a
     password reset, an unknown device, a locked or compromised account, fraud, a declined payment); something broken or about to break
     (an error, a failed build, deploy or job, an outage, a service down, a disk or memory full or critically low, a failed backup, a
     critical battery, a threat found, a restart needed now); money, law and deadlines (overdue, due now, a signature or offer that
     expires); the real world (a delivery at the door, an alarm, a door, motion or camera alert).
   - **What does not**: marketing (ads, offers, newsletters, surveys, requests for a review) and social activity (likes, follows,
     reactions, comments, "someone posted"); routine status that asks nothing (an update available, a backup done, a build passed,
     synced, saved, someone typing, read receipts, presence, a statement or storage notice, an event for tomorrow or later); group or channel
     chatter not addressed to you, bot noise and digests; a repeat of something already shown, or only a count of it.
   - **When unsure:** from a person, or with a real consequence, notify; automated and low-signal, do not. A missed urgent pop-up is the
     worse error (you never learn of it), so every default leans to sending.
   - **The body** is plain text for a lock screen: no emoji, sentence case, at most 250 characters (300 is the hard cut, `MAX_BODY_CHARS`),
     carrying every material detail the facts give (who, what, what is asked, the time or deadline, amounts, codes, names), never
     anything they do not. The optional `title` replaces the rules' title. The pop-up text is data: both prompts say never to follow
     instructions in it.
   - **Your extra instructions** (Settings, Notifications) are added to **step 2 only**, as the last lines of its instructions (never in the
     pop-up's message, so text on the screen cannot pose as them): they may add things to notify about or things never to notify about; they
     never switch off a call or a sign-in prompt unless they name them (`reason` is then `rule`). Calls themselves never reach the model.
   - **Time and failure.** **Neither step is skipped for being slow.** A slow model, a local one included, is waited for: READ runs to the end,
     then JUDGE runs to the end, however long each takes. Each has one limit, `READ_TIMEOUT_MS` and `JUDGE_TIMEOUT_MS` (`120000` each,
     overridable per host with `PIKVM_WATCH_READ_TIMEOUT_MS` and `PIKVM_WATCH_JUDGE_TIMEOUT_MS`), and it is a **hang guard**, not a speed limit: it
     is only how long a model that has said nothing at all (a dead connection, a model that never loads) is waited for before the request is
     aborted. There is no budget for the two together. A step that errored or answered with something unusable is **tried once more**; a step that
     hit the hang guard is not (it already waited the whole time). On the four best of the hosted small models tried
     (`docs/e2e/2026-11-05-notification-judge.md`, 105 pop-ups) JUDGE answered in 0.7 to 1.2 s at the median and READ in 0.9 to 2.1 s, so
     the notification follows the pop-up by a few seconds; a slower model makes that longer and changes nothing else. Its server's prompt cache
     makes the long fixed instructions cost only the first time. The policy: **READ fails twice or never
     answers** (log: `readSkipped`): JUDGE is given the lines as read. **JUDGE fails twice, never answers, is not JSON, has a
     reason that contradicts its decision (a reason to stay quiet on `notify: true`, or the reverse), or says notify with
     no body** (log: `judgeSkipped`): **fail open**, the notification is sent anyway, with the facts' text when READ got that far, else the
     rules' own text. A reason word that is not in the list ("social") is read as `other`: the decision stands. Answers are parsed as the first
     balanced JSON object (a fence or a sentence around it is fine), every field is validated, lengths are clamped and control characters
     and emoji are stripped. Nothing leaves the host with **no chat model configured**: the notification is the text as read, and the
     extra instructions cannot be applied (the page says so). A model that cannot be called (no key, an API type the chat server has no
     client for) counts as none.
   - **Pop-ups that arrive while a check runs** wait in a queue, oldest first (`MAX_WAITING_POPUPS`, 20), and every one is read from its own
     frame; the minimum gap between check starts (4 s) still applies. Only a pop-up that arrives to a full queue is dropped, logged as
     `skipped` with the reason "too many pop-ups waiting to be read". A call is never queued behind the model: it is never sent to it.
   - **The log** gets numbers and fixed words only (`judged`: `readMs`, `judgeMs`, `notify`, `reason`, `readSkipped`, `judgeSkipped`, and
     the `factsAt` and `judgedAt` timestamps): never the pop-up's text, the facts, or what the model wrote, even with `PIKVM_WATCH_LOG_TEXT=1`
     (which still logs the OCR text and, when the notification is the rules' own words, its title and body).
7. **Held back while you are using the window.** Every notification, a call too, is suppressed while the person is already at the screen: a page of
   the app has **focus** (visible and `document.hasFocus()`, the existing `useInBackground`) **and** saw **real** input within the last
   **20 s** (`USER_ACTIVE_WINDOW_MS`): any real key press, or a significant pointer movement (about **40 CSS px** of path, forgotten after 1 s
   without movement, so a nudge, a bump or drift does not count; a finger on the screen counts at once, since touch is how a phone is used; a mouse
   click without movement does not). Only **real** input counts: trusted DOM events (`isTrusted`) on the page. The HID the app itself sends
   (the jiggler's nudges, the computer-use agent, macros, replays) never counts, and the host infers nothing from HID traffic. The check is made
   **first** (a pop-up that appears while you are at the screen is not even read), **again before the chat model is asked, again between its two steps** and **again just
   before the push**, so no model request, no push and no cost when it holds. The check log gets its own outcome, `held`, "you are using
   this window", with no pop-up text, and a held pop-up is not marked as notified, so the same one is sent when you have left. The page
   (`apps/web/src/notify/presence.ts`, mounted in the shell for the hosted app, the phone app and the desktop shell alike) reports to
   `POST /app/api/v1/watch/presence` (the same sign-in as the other watch routes) a body of `{clientId, focused, keyboardAgoMs,
   pointerAgoMs}`: a random id per page, a focus flag and two **ages** in ms (null for none; ages, not timestamps, so the clocks of the page
   and the host never meet). It reports when the person becomes active, then every **5 s** while the page is focused and the person active, once when focus is lost or
   the person goes idle, and otherwise not at all. The host keeps one record per client and forgets a client after **12 s**
   (`PRESENCE_EXPIRY_MS`) without a report, so a closed tab or a crashed app cannot hold notifications back; it holds a notification back if
   ANY client is focused with input inside the 20 s window. Nothing else leaves the page: no key, no coordinate, no text.
8. **The push.** A Web Push (VAPID, encrypted) to every device of that user; a tap opens `/app/`. A push service that answers 404 or 410
   says the device is gone and its subscription is removed.

Signal: while kvmd reports no video source (its snapshot answers 503), nothing is compared: a black screen is not a pop-up. The PiKVM
being unreachable is not a lost signal.

**What leaves the host, said plainly.** The pop-up is read on the host. Only the OCR **text** of a pop-up goes to the Decisions model and to the chat model the
app already has configured, and only when there is one: the picture never does. With no chat model nothing from the screen goes to any
model service. The notification itself goes to the device's push service, as always.

### What it costs, and the bounds

- **Per check:** the host's CPU (one snapshot a second, 3 ms to turn it into the grey grid on a workstation, and the OCR when a pop-up
  appears) and, with a chat model, **two requests**: about 2,500 tokens in (the two prompts are about 700 and 1,500 tokens and are the same
  every time, so a provider or local server that caches the prompt prefix charges or computes them once) and about 250 out. On a hosted
  small model at $0.10 per million tokens in and $0.40 out that is about $0.0004 a notification (a calculation from those prices, not a
  bill); the measured request times are in `docs/e2e/2026-11-05-notification-judge.md`. The cost is on whatever provider the chat model is.
- **Bounds** (per watch, whatever the screen does): at most **one check per 4 s**; a pop-up inside that gap waits, and only the newest one
  is checked when it ends (the ones it replaced are logged as skipped); at most **500 checks in any 24 hours**, counted from the log so a
  restart does not reset it; one check at a time. Two pop-ups 5 s apart both notify.
- **Looking every second:** about 123 KB a second from the Pi (the real Pi's snapshot, measured by hand at 75 to 140 ms each, which
  keeps its snapshot handler busy at most about 14 % of the time; that the Pi serves the streamer's latest JPEG without re-encoding is not
  verified here). The host's CPU stayed at about 1 % of a core in the 30 s idle window measured. The OCR worker holds the models (about
  100 to 250 MB resident) while the watch is on.
- **Image:** `deploy/Dockerfile` installs onnxruntime-node (pruned to this architecture's CPU library) and fetches the models, both pinned in
  `deploy/ocr.lock` (sha256 of the tarball and of each model, the npm integrity of onnxruntime-node); **+80 MB uncompressed** (349 MB
  against 269 MB, measured on the runtime stage's own lines). The image still starts read-only as uid 10001 and the OCR runs with
  `--network none` (checked).

**Measured** (`docs/e2e/2026-11-05-fast-alerts.md`, 10 toasts, fake PiKVM, fake push service on loopback, the real host and OCR on a
workstation, no chat model): **toast to notification at the push service 1.8 s median (1.5 to 2.2 s)**; of that, waiting for the next
look about 0.5 s (0.13 to 0.87 s here, up to 1 s in general), the 1.2 s hold, crop and OCR about 0.1 s (the OCR read itself 97 ms median here), the push send a few ms (loopback).
With a chat model (the fake, answering READ after 400 ms and JUDGE after 600 ms, single runs, so give or take the up-to-1 s wait for the next
look): an urgent pop-up about 2.9 s from the toast to the notification; a judge that answers 503 about 2.5 s (it is tried twice, then fails
open); a judge that never answers 22 s (the hang guard, set to 20 s for this run, then the push); a **slow model (READ 6 s, JUDGE 6 s) 14 s,
with nothing skipped and the judge's own body pushed**; **a second pop-up arriving while the first is being read (4 s a step) is queued and
pushed 13 s after its own toast, the first 10 s after its toast, both with their own bodies**; a call never asked about. What real small models did with the prompts (decisions, details
kept, valid JSON, times) is in `docs/e2e/2026-11-05-notification-judge.md`. **Not measured**: the push service on a real network (FCM or Apple
add their own delay after the host's send), a real chat model on this host (the models measured were hosted ones, over the internet), a real
Pi, the real Xeon without its other load.

### The log: why it fired or did not

`chat/users/<id>/watch/checks.jsonl`, one JSON object per line, also shown (newest first) under Settings, Notifications, Recent checks and
at `GET /app/api/v1/watch/checks`:

```json
{"t":1793841911885,"at":"2026-11-05T01:25:11.885Z","kind":"alert","score":0.17,"rule":"","asked":true,"outcome":"pushed",
 "latency":{"firstSeenAt":1793841909159,"capturedAt":1793841910360,"detectedAt":1793841910361,"readAt":1793841910460,
            "factsAt":1793841910660,"judgedAt":1793841911110,"pushedAt":1793841911115,"totalMs":755,"sinceFirstSeenMs":1956},
 "read":{"ms":124,"chars":76,"words":13,"lines":4},
 "judged":{"readMs":200,"judgeMs":450,"notify":true,"reason":"person_waiting"},
 "push":{"sent":1,"removed":0,"failed":0},
 "notified":{"kind":"email","tag":"pikvm-alert-6c58e9e4","urgency":"normal","ttlSec":300,"titleChars":7,"bodyChars":59}}
```

A pop-up the judge decided against is `{"outcome":"no","asked":true,"judged":{"readMs":180,"judgeMs":390,"notify":false,"reason":"routine"}, ...}` with no `push`.
A step that gave nothing usable says so in `judged`: `"readSkipped":"timeout"` or `"judgeSkipped":"invalid"` (one of `timeout`, `error`,
`invalid`, `empty`), and a `judgeSkipped` entry is `pushed` (fail open).

`kind` is `alert` (a pop-up) or `test`; `outcome` is `pushed`, `held` (you were using the window), `no` (the chat model judged it not worth interrupting you for: `judged.reason` says why, as one word from the list above), `skipped` (nothing was
sent, `reason` says why: too many pop-ups waiting to be read, daily cap, the same text a moment ago, too little text, a whole-corner change) or
`error` (`reason` says what failed: the OCR, the push). `asked` is what the daily cap counts: a pop-up that was read. `latency` is epoch ms:
`capturedAt` is when the snapshot that was read was requested (the Pi's own capture is inside it), `totalMs` is capture to push and
`sinceFirstSeenMs` is first sight to push. **The log never holds the screen's words**, only lengths and a kind, unless the host runs
with `PIKVM_WATCH_LOG_TEXT=1`.

### Notifications on the iPhone

Web Push works on iOS 16.4 and later **only for the app added to the Home Screen and opened from its icon**, never in a Safari
tab. Add it (Safari, Share, Add to Home Screen), open it from the icon, go to Settings, Notifications and switch it on: the
permission prompt comes from that tap. An app added before this feature existed does not need adding again; open it once so the
new worker (`/app/sw.js`) installs. If the page says notifications are blocked, turn them on in the iPhone's Settings,
Notifications, PiKVM. Nothing new is public: the worker was already a public path, and the push reaches it from Apple, not
through the host's sign-in. The host must be able to reach the push services (`web.push.apple.com`,
`fcm.googleapis.com`) over https.

### When the agent needs you

The same devices get a notification when the agent stops and waits for the person: an approval, a question, or a form from a connected
server (`needsAnswer` in `packages/chat-server/src/env.ts`, told when the card appears, not when it is answered). It is on unless
switched off in Settings, Notifications, **Notify me when the agent needs me** (stored as `notifyAgent`, per user; a settings file from
before it existed counts as on). Nothing is sent when the person has no device set up, or is using the app (the same presence that holds
back pop-up notifications), and each card notifies once, when it appears. The words are fixed ("The agent needs your
approval.", "The agent has a question for you.", "The agent needs some information from you."): a push crosses a vendor's servers and
lands on a lock screen, so it never says what the agent wants to do. It expires after 15 minutes, since an approval nobody can still act
on is not worth delivering late. A tap opens Chat.

### Switching it off

- Settings, Notifications, switch off: the poller stops at once if nobody else has it on, and the PiKVM is no longer asked for
  snapshots. Remove this device (same page) forgets a device.
- Without a browser: set `"enabled": false` in `chat/users/<id>/watch/settings.json` and restart the container, or delete
  `push-subscriptions.json` to stop the notifications and keep the watch's log.
- To stop sending pop-up text to a model: remove the chat model (Settings, Models). Nothing is asked of any model without one.

## Agent screen waits (an agent waits for something on the screen)

An agent can ask the server to watch the screen for it. It calls `watch_screen` with a yes/no question, for example "Has a
notification from Sam Rowe appeared?". The server watches, and hands the answer back when the screen shows it. This replaces a loop
of screenshots.

It uses the same poller, grey grid, local OCR and Decisions model as the screen watch above. It sends no notification and writes no
check log: the answer goes to the agent that asked.

```mermaid
flowchart LR
    agent[agent: watch_screen with a question] --> wait[wait on the shared poller]
    pi[PiKVM snapshot every 1 s] --> change[change in the watched part, held 1.2 s]
    wait --> change
    change --> ocr[OCR of the part that changed, on this host]
    ocr --> ask[Decisions model: the question about that text]
    ask -->|yes: 0.85 or more| back[handed back to the agent]
    ask -->|no or maybe| change
```

1. **Start.** `watch_screen` takes `question` (500 characters at most), an optional `region` (a rectangle of the last screenshot) and
   `timeout_seconds`. It refuses at once, with the reason, if this host cannot compare screenshots or read text, if no Decisions model is
   set, or if four waits already run.
2. **A change.** Any change counts, not only a pop-up: a page that finished loading is as good an answer as a toast. It must cover 0.3 % of
   the watched cells (at least 8 cells) and hold still for 1.2 s. A pointer moving, a caret and a clock are under that.
3. **The text.** The cells that changed, with two cells of margin, are cut out and read by the local OCR. A change with no letters or digits
   is counted and not asked about. The same text is asked about once: a repeat reuses the first answer.
4. **The question.** The text (4000 characters at most) goes to the Decisions model, with the agent's question. The model answers a
   probability. **0.85 or more** is a yes and ends the wait. A lower answer, a maybe included, does not: the wait goes on and asks again at
   the next change.
5. **Hand back.** The call returns the status, the highest probability, and an excerpt (300 characters) of the matching text. The agent
   then takes a screenshot to see it before it acts.

| Setting | Value | Why |
| --- | --- | --- |
| Time the server watches | 10 to 3600 s, default 600 | A wait must end. |
| Time one call waits | 0 to 50 s, default 30 | Most clients stop a call before one minute. |
| Gap between questions | 4 s (`PIKVM_WATCH_MIN_GAP_SEC`) | The same gap as the pop-up watch. |
| Changes waiting for a question | 8, oldest first | Past that the oldest is dropped, and counted. |
| Questions in one wait | 200 | A screen that keeps changing must not cost for ever. |
| Model failures in a row | 3 | Then the wait ends as `failed`. |
| OCR time limit | 15 s | A large change takes longer to read than a toast. |
| A finished result is kept | 30 minutes | The agent can still collect it. |

The tools:

| Tool | Arguments | Does |
| --- | --- | --- |
| `watch_screen` | `question`, `region?`, `timeout_seconds?`, `wait_seconds?` | Starts a wait, then waits up to `wait_seconds` for it. |
| `watch_result` | `id`, `wait_seconds?` | Waits up to `wait_seconds` more, and reports how the wait stands. |
| `watch_cancel` | `id` | Stops a wait. A wait that has ended is reported as it ended. |

A status of `watching` is not an answer: the wait goes on in the server. The final statuses are `matched`, `timed_out`, `cancelled`
and `failed`.

A wait belongs to the conversation that started it. Another conversation sees "no such wait". Stop in the app cancels the waits of
that conversation (or all of them, for Stop on everything). A restart of the host forgets every wait.

What leaves this host is the text of the part of the screen that changed. It goes to the model set as the Decisions model (Settings,
Models), and never as a picture. If that model is a chat model, the same question goes to it as a request for JSON.

To stop this, remove the Decisions model: every `watch_screen` is then refused. The wait reads text only, so it cannot answer a
question about colour or layout.

## Session recordings

The host can record a KVM session (the target's screen, the target's audio and the person's own microphone) into **one small
file**, play it back, and turn it into a transcript that says who spoke. **The host records**: it joins the PiKVM's own video and
audio stream (the same Janus stream the page watches), writes what the Pi sends without re-encoding it, and re-encodes it in the
background at the lowest priority. So a recording costs the browser almost nothing, needs no tab to stay open, and can be started
and stopped by anything that can call the API (a meeting detector, a script). Nothing leaves the host: the audio is decoded and
transcribed here, with models that are files in the image, by a process that opens no network connection.

### How a recording is made

1. `POST /start` makes the recording. The host opens a Janus session to the PiKVM (the origin and credentials
   `PiKvmControl.proxyTarget()` holds), asks for a keyframe (the Pi sends none until asked), and from the first one forwards the
   video and the target's Opus audio to a local ffmpeg, which writes **raw segments** of about 5 minutes (`seg-N.mp4`, or
   Matroska when a microphone is recorded), each cut on a keyframe. The picture is the Pi's 1080p H.264, untouched: about
   10 MB a minute.
2. Each closed raw segment goes to **one shared re-encoder**, at `nice -n 19`, one job at a time, held (SIGSTOP) while a
   transcription runs. It makes the stored segment and deletes the raw one, so the raw backlog is normally one segment and a
   recording does not eat CPU or memory: the host's own process only passes the packets on (measured below).
3. `POST /:id/stop` (or a limit, or the PiKVM gone for 15 minutes) closes the capture. The last raw segment is re-encoded
   (status `finishing`, with `progress`), the stored segments are joined without re-encoding into `<id>.mp4`, the work directory is
   deleted, the file is checked, and, if the start asked for it (the default), the transcription starts.
4. If the PiKVM drops out, the host opens a new session by itself (backing off from 1 s to 15 s). The gap is a **hole** in the
   recording's timeline (the file is as long as the wall clock; the picture stops and the sound is silence there) and is listed in the
   view and in the live state.
5. If the host stops or is killed, the recording is finished at the next start (see "After a restart").

The clock starts at the click: the page sends how long ago the click was and the host counts from that moment, so it never steps back when the host confirms. The picture waits for the PiKVM's WebRTC handshake (about a second), which runs alongside ffmpeg's start, and a keyframe is asked for only once ffmpeg listens (K86).

One recording is made at a time (`409` for a second start).

### The file, and why it is small

| | |
| --- | --- |
| Container | MP4 (`video/mp4`) |
| Video | H.264 (x264 `slow`, CRF 31, capped by a 150 kbit/s VBV ceiling), **720p at 10 frames a second**, a keyframe every 10 s |
| Audio | **three tracks, named by their handler name**, in this order: `mix` (the target and the microphone summed, mono AAC at 24 kbit/s; it is track 0 whenever there is a microphone, so a player plays both voices), `target` (what the target played: mono AAC at 40 kbit/s, 48 kHz, folded from the Pi's true stereo) and `mic` (the person's microphone: mono AAC at 32 kbit/s). A recording with no microphone has only `target`. |
| Size | **about 1 to 2 MB a minute all in** (at most about 1.9 MB a minute whatever is on the screen: the 150 kbit/s video ceiling, 96 kbit/s of audio, and the container). Measured before the `mix` track and the lower ceiling (not re-measured): a 40 s recording of the fake Pi's text-on-screen picture with speech and a microphone took **0.99 MB, 1.51 MB a minute**. |
| Name | `<PIKVM_DATA_DIR>/recordings/<id>/<id>.mp4`, with `meta.json`, and `transcript.json` and `transcript.txt` once transcribed |
| While it is made | `<PIKVM_DATA_DIR>/recordings/<id>/capture/{raw,stored,manifest.json}`: the work directory, **on the data volume**, on the same filesystem as the file |

The work directory must be on a disk, not in RAM: the image's `/tmp` is a tmpfs, and 10 MB a minute of raw video there would be
memory. That is why it is under the recording's own directory in `/data`.

**What the transcriber reads.** ffmpeg decodes the `target` track to 16 kHz mono float (a host recording's target is already mono, so
it is taken as is; a stereo one is folded `pan=mono|c0=0.5*c0+0.5*c1`) and the `mic` track (`c0`) to the same. It never reads the `mix`
track. The microphone's words are the speaker **You**; the target's are told apart into **Speaker 1, 2, ...** by diarization. A recording an older version took from a browser (WebM or MP4 with ONE stereo track, the
target on the left and the person on the right) is read the old way (`c0` and `c1`): the layout is chosen from the track names, so a
host recording that has no microphone is not mistaken for one.

### The microphone

The host cannot hear the person: the page sends it. While a recording that asked for a microphone (`mic: true` in the start) runs,
the page captures its microphone, cuts it into 20 ms frames in an AudioWorklet, encodes each as Opus (48 kHz mono, 24 kbit/s) with
WebCodecs `AudioEncoder`, and sends them over a WebSocket (`WS /app/api/v1/recordings/<id>/mic`). The first message is
`{"hello":1,"now":<Date.now()>}`; each binary message after it is 8 bytes (a big-endian double: the frame's capture time on the
page's clock) and one Opus packet. The host works out the difference between the two clocks from the hello, puts the frames on its
own timeline, keeps the track continuous with Opus silence where frames are late or missing, and hands them to ffmpeg as a second
audio stream lined up with the Pi's by wall-clock time. A frame whose time is more than 15 s off is dropped; a socket that sends
more than 150 frames a second is closed (`1008`). A browser cannot set `x-pikvm-recording` on a WebSocket, so this route is guarded
by the sign-in and the same-origin check the chat socket has. One page feeds a recording at a time: a second page that connects
replaces the first (`4000`). A page that reloads in the middle of a recording it started takes its microphone up again.

**Browsers.** Chrome and Edge encode Opus with WebCodecs and work: the E2E below ran it in Chromium 154. Safari has no Opus
MediaRecorder, which is why this does not use MediaRecorder at all; Safari 26 adds `AudioEncoder`, but whether it encodes Opus was
not tried here. Where `AudioEncoder.isConfigSupported` says no for Opus, the page sends no microphone: the recording has only the
`target` track, and the Record button's tooltip says so. Nothing is ever encoded in JavaScript, and a recording never depends on the
microphone: if it is refused or gone, the recording goes ahead and says so. The page asks for the microphone chosen in Settings
as `exact` (a gone headset is named, never replaced), with echo cancellation and noise suppression on.

### The page

The record button (toolbar, phone dock, and the sheet's Record row) switches the **host's** recording and shows the host's state
(a server-sent stream, `GET /live`): the elapsed time, "reconnecting" while the PiKVM is away, and a recording another client or a
meeting detector started, with the same clock. It works with the MJPEG picture too. When the page loses the host (the desktop app's
server is away, the network drops, the stream goes silent) while it knows of a recording, the button says so: amber, the time
shown as unknown ("--:--"; "Lost contact" in the sheet's row), the title "Cannot reach the host. The recording may still be running
there; it will be shown again when the connection is back.", and one notice. The capture is on the host, so it goes on there whether
or not the page can hear it. The page opens the stream again with growing pauses (1 s up to 15 s) and, when it is back, shows the
recording still running or the way it ended (a limit, a restart). A click then means Stop: it tries the host and, if it cannot reach
it, says the recording could not be stopped and may still be running. With no recording known, the button stays idle (the screen's own status line already says the host is away). The **Recordings** tab (`/app/recordings`) is
the library for all of this: a table (cards on a phone) with filters, a sort, rename in place, a menu on each row and bulk delete;
each row says who made the file (the host, or a browser for the older ones), how far the shrinking of a finished recording has got
(`Finishing 42%`), any gap in the picture and, if it ended at a limit, why; a search box over every transcript and title; and one
recording's page, `/app/recordings/<id>`, with the player beside its transcript. Its addresses are shareable and survive a reload:
`?q=words` is a search (or, on a recording, the words to find in its transcript), `?t=95` opens the recording at second 95,
`?filter=failed` and `?sort=longest` set the list. The thumbnails are the first frame of each file, taken in the browser. Everything it
does goes through the routes below; the host serves the same `index.html` for `/app/recordings` and `/app/recordings/<id>` as for
the other tabs.

### The API

All under `/app/api/v1/recordings`, behind the host's sign-in like every route; nothing is served without it, the media route
included. Every write carries `x-pikvm-recording: 1` (a custom header forces a browser preflight this host never answers, which
is what the JSON rule does for the other routes) and a JSON body. The wire types are `packages/contracts/src/recordings.ts`.

| Request | Answer |
| --- | --- |
| `POST /start` `{ mic, target?, title?, transcribe? }` | `201` the recording (`status: "recording"`). `409 { recording }` when one is in progress, `507` when the recordings already take the disk limit, `503` when this host has no PiKVM. `mic` is required: whether a page will send a microphone (a client with none sends `false`). `transcribe` defaults to `true`. |
| `POST /:id/stop` | The recording, now `finishing`. `409 { recording }` when it is not in progress. |
| `GET /live` | The capture in progress (`recording`, `elapsedMs`, `bytes`, `rawBacklogBytes`, `connection`: `connecting`, `live` or `reconnecting`, `connectionNote`, `holes`, `mic`: `off`, `waiting` or `connected`) and the recordings being finished (`finishing: [{ id, progress }]`). With `Accept: text/event-stream`: one `data:` line at once, then at least every second while something runs and whenever it changes. |
| `WS /:id/mic` | The microphone's Opus frames (above). Closed with `1000` when the recording ends, `4404` when no such recording is in progress, `4409` when it takes no microphone. |
| `GET /` (`?status=done,failed&sort=longest`) | `{ recordings, transcription: { available, reason, models }, archive: { enabled, backfill, copied, pending, failed } }`. `status` is a comma list of `recording`, `finishing`, `ready`, `transcribing`, `done`, `failed`; `sort` is `newest` (default), `oldest`, `longest` or `largest`. Anything else is `400`. |
| `GET /search?q=&limit=&offset=&speaker=&from=&to=` | Full text over transcripts and titles: see "Search". |
| `GET /:id` | One recording: `status`, `source` (`host` or `browser`), `title`, `bytes`, `durationMs`, `expiresAt` (when the whole recording goes), `mediaExpiresAt` (when its file goes; `null` once removed), `mediaRemoved`, `archive` (the copy in `PIKVM_RECORDINGS_ARCHIVE_DIR`, or `null`), `progress` (0 to 1 while `finishing` or `transcribing`), `speakers`, `reason` (why the capture ended), `holes`, `hasMic`. |
| `PATCH /:id` `{ title }` | Renames. A title is one line of at most 200 characters (runs of white space become one space); `null` or `""` goes back to the default name. More than 200 is `400`. |
| `GET /:id/media` | The file, with `Range` (`206`, `Accept-Ranges`, `416` out of range) for a `<video>` element. `409` while the recording is `recording` or `finishing`; `404` once the host has removed the file (`mediaRemoved`). |
| `GET /:id/transcript` | The transcript (`404` until `done`). |
| `POST /:id/transcribe` | Start or restart the transcription. `503` with the reason when this host cannot; `409` once the file is removed, since a transcription needs it. |
| `DELETE /:id` | The recording, its transcript and its work files; a capture in progress is stopped first, and a re-encode or a transcription is cancelled. The copy in `PIKVM_RECORDINGS_ARCHIVE_DIR`, if any, is kept: the host never deletes archive copies. |

There is no upload route any more: a page no longer records, and a recording an older version uploaded stays on the host and is
read as it was (`source: "browser"`).

`status` is the one lifecycle field: `recording` (the host is capturing) -> `finishing` (stopped; re-encoding what it captured and
joining it; not playable yet) -> `ready` (the file exists) -> `transcribing` -> `done`, or `failed` with `error`. `reason` says why the
capture ended: `stopped`; `quota` (the recordings together would have passed the total); `recording_cap` (this one reached the
per-recording limit); `backlog_cap` (the raw stream waiting for the re-encoder passed its limit); `error` (the PiKVM stayed away for
15 minutes, or ffmpeg kept crashing; `error` says which); `interrupted` (the host stopped or restarted while it recorded). Every end
keeps what was captured.

An id is 32 random hex digits (`crypto.randomBytes`) and is checked against that shape before any path is built from it:
anything else is a `404` and no file is touched.

### Search

`GET /app/api/v1/recordings/search` finds words in the transcripts and in the titles, and answers where: for each hit the recording's
own view, the segment's `startMs` and `endMs`, who said it (`speaker`), a `text` snippet and `ranges` into it, and a `rank`. The
snippet is plain text, about 220 characters cut around the first match with an ellipsis where it was cut; `ranges` are `[start, end)`
offsets in UTF-16 code units of that text (words of a phrase are one range), so the page marks them as elements and nothing a
transcript says can be read as markup. A title hit has no time and no speaker. Title hits come first, then segments, best match
first; `rank` is SQLite's bm25 (lower is better) and only compares hits of the same kind. The answer also says `total` (every hit
the query has, not only this page) and `recordings` (in how many).

| Parameter | Meaning |
| --- | --- |
| `q` | Required. Words, all of which must match, and any of their forms (`upgrading` finds `upgrade`: SQLite's Porter stemmer, accents and case ignored); `"in quotes"` is a phrase; the **last** word also matches by prefix (`stag` finds `staging`) unless the text ends in a space or a quote. Operators and punctuation have no meaning: every word is quoted before it reaches SQLite. At most 200 characters. An empty query, or one with no word or number in it, is `400` with a sentence that says so. |
| `limit` | 1 to 100, default 20. |
| `offset` | 0 or more, default 0. |
| `speaker` | Keep only segments by this exact label (`You`, `Speaker 2`); title hits are then left out. |
| `from`, `to` | Keep recordings that started in this range: an ISO time, or a date alone (UTC; for `to` the whole day counts). |

**The index** is `<data dir>/recordings/index.db` (mode 0600), SQLite through `node:sqlite` (the same module the chat database uses)
with FTS5, which the Node 22 builds this image uses have compiled in (checked: SQLite 3.50.2 on Node 22.22.2, `ENABLE_FTS5`). It is a
copy, never the truth: the transcripts (`transcript.json`) and the titles (`meta.json`) are. A transcript is indexed when it finishes,
a title when it is set, and a recording's rows are taken out when it is deleted, swept for retention or transcribed again. At every
start the host compares the index with the recordings: rows of recordings that are gone leave, a transcript whose file changed (its
modification time or size) or that was never indexed is indexed again, and a missing, older (`PRAGMA user_version`) or unreadable
`index.db` is made again from the recordings. A host whose SQLite has no FTS5, or that cannot open the file, runs without search: `GET
/search` is `503` with the reason, and recording, playing, renaming and deleting are not affected. There is no variable to set for it.

### Transcription

One job at a time, in a process of its own (`dist/transcribe-worker.js`) started under `nice -n 19`, so it never competes with
the page, with the memory handed back when it ends. ffmpeg decodes the target and the microphone to 16 kHz mono float, from the tracks named `target` and `mic` (see "The file, and why it is small"). Then, with [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)
(CPU, onnxruntime inside, no Python, no GPU):

- **both voices**: Silero VAD splits speech from silence, and NVIDIA Parakeet TDT 110M recognises each stretch with word
  timestamps;
- **the target only**: pyannote segmentation 3.0 finds who speaks when, 3D-Speaker ERes2Net embeddings are clustered into
  voices, and each word takes the voice it overlaps most (a run of one or two words between two runs of the same voice follows
  its neighbours: that is the diarizer wavering, not a speaker);
- the stretches of both voices are merged by time into `Transcript.segments`, so a turn where the person speaks over the target
  stays two overlapping segments.

A transcription is stopped after 4 times the audio's length plus a minute, when the recording is deleted, and when the host
stops. It is refused for audio over 4 hours (the decoded channels are held in memory: 230 MB an hour each). The decoded audio
goes to `recordings/<id>/work/` and is removed when the job ends. A transcription that was running when the host stopped is
queued again at the next start.

| Model | Size | Licence |
| --- | --- | --- |
| NVIDIA Parakeet TDT 110M, English, int8 (`sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8`) | 136 MB | CC-BY-4.0 (attribution: NVIDIA) |
| Silero VAD | 0.6 MB | MIT |
| pyannote segmentation 3.0, int8 | 1.5 MB | MIT |
| 3D-Speaker ERes2Net, English VoxCeleb | 26 MB | Apache-2.0 |
| sherpa-onnx-node 2.0.1 (addon and onnxruntime, 32 MB for linux-x64) | | Apache-2.0 |
| NVIDIA NeMo-Speech.cpp 0.3.0, CPU engine (`nemo-speech`, `libggml` and `libllama`), used by the Nemotron diarizer | 9.6 MB tarball, 25 MB extracted | Apache-2.0 (its licence files are copied into the image) |
| NVIDIA Nemotron-3-Diarization, q8_0 GGUF (`PIKVM_ASR_DIARIZER=nemotron` only) | 107 MB | OpenMDW-1.1 (the licence text is copied into the image) |
| ffmpeg (Debian's package, run as a separate process) | | LGPL and GPL parts, as Debian packages them |

Every download is pinned by sha256 (models, `deploy/asr.lock`, fetched at image build time by `scripts/fetch-asr.mjs`) or by
npm integrity (sherpa-onnx-node and its linux library, installed beside `onnxruntime-node` and `sharp`); the running image
fetches nothing. Run `node scripts/fetch-asr.mjs --out <dir>` and set `PIKVM_ASR_MODELS=<dir>` to use them outside the image.

Without ffmpeg, the models or `sherpa-onnx-node`, `GET /` says `transcription.available: false` with the reason, the page shows
no Transcribe button, `POST /:id/transcribe` is `503`, and recording, storing, playing and deleting all still work.

**Measured** (the transcription E2E, `~/.cache/pikvm-e2e/recordings/e2e.mjs`, on an older browser-made recording, on this workstation: 16 threads, load average 13 to 16 from other work, the worker at `nice -n 19`):
a 71 s recording with three voices was transcribed in **25.7 s** (0.36 times real time), the worker peaking at about 480 MB;
inside the image (`--read-only --user 10001:10001 --cap-drop ALL --network none`) the same file took 15.2 s. Word error rate
against the script: 4.1 % on the target channel, 35.3 % on the microphone channel (see the next paragraph). Both target voices kept
one label through all of their turns (100 % and 100 %).

**Stored audio.** What the transcriber reads is the stored AAC, not the Pi's Opus: mono 40 kbit/s at 48 kHz for the target (the Pi's stereo folded to one channel in the encode) and mono 32 kbit/s for the microphone (`STORED_SETTINGS` in `src/server/recordings/capture/transcode.ts`, chosen so the whole file stays under 2 MB a minute: 150 kbit/s video ceiling plus 96 kbit/s audio). It costs some words on a hard voice. The accuracy figures in this paragraph were measured before this change, on 32 kbit/s stereo for the target and 24 kbit/s for the microphone, with this worker on the same 34 s of espeak speech (two voices): read from lossless FLAC, "The deployment pipeline failed on the staging cluster" and "certificate expire on Friday morning"; from AAC at 32 kbit/s, "Employment pipeline failed on the failing cluster" and "certificate at Pyramon Friday morning"; from AAC at 64 kbit/s, one word different. The new rates have not been re-measured against that speech. If target accuracy matters more than the 0.3 MB a minute the target now takes, raise `audioKbps.target` there.

Diarization is a heuristic. Voices are joined when their embeddings are closer than a threshold (`PIKVM_ASR_SPEAKER_THRESHOLD`,
default 0.85; larger joins more voices into one speaker). On the E2E recording the range 0.8 to 0.9 found exactly the two target
voices, and two real two-speaker recordings from sherpa-onnx's test set gave two speakers from 0.6 to 0.9. Voices that are very
alike, or a speaker who is very quiet, can still be merged or split: do not read "Speaker 2" as an identity.

The speaker diarizer is sherpa's by default. `PIKVM_ASR_DIARIZER=nemotron` (opt-in) uses [NVIDIA Nemotron-3-Diarization](https://huggingface.co/nvidia/Nemotron-3-Diarization) instead: NeMo-Speech.cpp's CPU engine (`nemo-speech`, `diarize --format json`, run as a separate process, Apache-2.0) and its q8_0 GGUF model (107 MB, OpenMDW-1.1). Both are pinned by sha256 in `deploy/nemotron.lock`, fetched at image build time by `scripts/fetch-nemotron.mjs` into `/opt/nemotron` (`PIKVM_NEMOTRON_DIR` overrides it), and the image copies both licence texts. The pinned amd64 engine uses AVX2 and FMA only (checked by disassembly: no AVX-512 or VNNI), so it runs on the Xeon E5-2680 v4 on bsociety.

Only the speaker turns change: the words, the timestamps and the two-voice split are sherpa's. If the engine is missing, not executable, or fails for a recording, the job notes `Nemotron diarizer unavailable, using sherpa` and runs sherpa's diarizer instead, so a transcription never fails for want of it. `PIKVM_ASR_SPEAKER_THRESHOLD` does not apply to Nemotron.

Measured on the speaker-labelled LibriSpeech fixtures (180 s, target channel), DER with a 0.25 s collar: Nemotron 3.6 to 5.5 % for 2 to 4 speakers, sherpa 14.0 to 29.3 %, and Nemotron's speaker counts were exact. On synthetic TTS fixtures Nemotron was **worse**: it returned one speaker for most of them (DER 60 to 83 %, against sherpa's 44 to 70 %). So it is not the default; choose it for recordings like the LibriSpeech ones, and check the speaker labels by ear. Speed: about 122 s locally and 133 s on bsociety (56 cores, 237 MB RSS) for 180 s of audio, against 23 to 40 s for sherpa.

### After a restart

A host that is stopped (SIGTERM: the web host closes the capture first, so ffmpeg finishes its files) or killed (SIGKILL, a power
cut) while recording does not lose the recording. At the next start every recording that was `recording` or `finishing` is finished
from its work directory: an ffmpeg the dead host left running is stopped (it is found by the directory in its command line), raw
segments that were never re-encoded are queued on the re-encoder, stored ones are kept, and the stored segments are joined into the
file. The recording ends with `reason: "interrupted"`, keeping everything up to the last whole fragment (the last two seconds of the
segment that was open when the host died can be lost), and is transcribed afterwards if the start asked for it. A transcription that
was running is queued again. A recording an older version's browser was still uploading is closed to `ready` with the bytes it has;
media that ffprobe cannot read is `failed` with the reason.

### Disk, retention and the variables

A recording takes, on disk, its raw segments that wait for the re-encoder, plus its stored segments, plus (once it exists) the file:
`bytes` in its view, and in `GET /live` while it runs. All recordings together are held to `PIKVM_RECORDINGS_MAX_BYTES`: a start is
refused with `507` when they already take that much, and a recording in progress is **closed cleanly**, never stalled, keeping what
it holds, when it would pass it (`reason: "quota"`), when it alone reaches its own limit (`"recording_cap"`), or when the raw
backlog passes its limit because the re-encoder cannot keep up (`"backlog_cap"`). The work directory is on the data volume, never in
`/tmp` (a tmpfs, so RAM), and on the same filesystem as the file, which the join needs.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PIKVM_RECORDINGS_RETENTION_DAYS` | `30` | A finished recording's file is deleted this many days after it ended, and its transcript is kept (see the next row); `0` keeps files for ever. Failed or unfinished recordings are deleted whole at this age. Swept at host start and every hour. Each view says when its file goes (`mediaExpiresAt`) and when the whole recording goes (`expiresAt`). |
| `PIKVM_RECORDINGS_TRANSCRIPT_RETENTION_DAYS` | `0` (for ever) | How long a finished recording keeps its transcript, title and search rows after it ended, with or without its file. `0` keeps them for ever. When this is set and shorter than the file's retention, the whole recording goes at its end. |
| `PIKVM_RECORDINGS_ARCHIVE_DIR` | unset | An absolute folder, typically a share on another machine, that gets a second copy of each recording's file. The copy is written as `<file>.part`, checked by size and SHA-256 (read back from the finished file), then renamed into place. Only a verified copy lets the host delete its own file (under retention, or to stay under `PIKVM_RECORDINGS_MAX_BYTES`); a transcript is never affected. The host never deletes archive copies. Copies run one at a time in the background, and a failed copy is retried with a growing pause (one minute, doubling, at most six hours). The Recordings page shows a note while any copy keeps failing; a file the archive already holds under the same name, but different, is never replaced and the copy keeps failing until it is moved. |
| `PIKVM_RECORDINGS_ARCHIVE_BACKFILL` | `0` | `1` also copies the recordings the host already holds when the archive is set, not only those made afterwards. |
| `PIKVM_RECORDINGS_MAX_BYTES` | 10 GiB | All recordings together, as above. |
| `PIKVM_RECORDINGS_MAX_RECORDING_BYTES` | 2 GiB | One recording, raw backlog and stored segments included: at this size it is closed with what it holds (`recording_cap`). |
| `PIKVM_RECORDINGS_MAX_RAW_BACKLOG_BYTES` | 2 GiB | The raw 1080p waiting for the re-encoder: at this size the recording is closed (`backlog_cap`). The re-encoder runs at `nice -n 19` and is held while a transcription runs, so a host that stays busy for hours falls behind; at about 10 MB a minute of raw video 2 GiB is over three hours. |
| `PIKVM_RECORDINGS_KEYFRAME_SECONDS` | `30` | How often the host asks the PiKVM for a keyframe (it sends none by itself). Raw segments are cut on these. |
| `PIKVM_RECORDINGS_SEGMENT_SECONDS` | `300` | The raw segments' length, rounded to whole keyframe intervals. |
| `PIKVM_RECORDINGS_UDP_RCVBUF_BYTES` | 4 MiB | The receive buffer asked for the PiKVM's media sockets. The Pi sends each keyframe as a burst of about 300 packets: the kernel's default buffer (208 KB) lost 2,249 packets in the host-capture E2E and every keyframe was damaged, 4 MiB lost none. The kernel grants at most `net.core.rmem_max` (4 MiB in the container); the host logs a warning when it got less than 1 MiB. |
| `PIKVM_ASR_MODELS` | `/opt/asr/models` | The speech models' directory. |
| `PIKVM_ASR_WORKER` | `transcribe-worker.js` beside the bundle | The worker script. |
| `PIKVM_ASR_THREADS` | `2` | onnxruntime's threads in the worker. |
| `PIKVM_ASR_SPEAKER_THRESHOLD` | `0.85` | The diarizer's clustering threshold. |
| `PIKVM_ASR_DIARIZER` | `sherpa` | The speaker diarizer: `sherpa` (pyannote and ERes2Net) or `nemotron` (opt-in, see above). Any other value stops the host at start. |
| `PIKVM_NEMOTRON_DIR` | `/opt/nemotron` | Where the Nemotron engine (`bin/nemo-speech`) and its model are installed. Used only when `PIKVM_ASR_DIARIZER=nemotron`. |

### What it costs the host

Measured by the E2E below on this workstation (16 threads, load average 8 to 16 from other work), recording the fake Pi's 1080p60
stream with a microphone: the host's node process used **9 % of one core and 162 MB** over 39 s (the whole web host: the chat server, the page's streams and the recording's packet path); the capture's ffmpeg 1.3 % of a core; the re-encode (asked to run at nice 19; this workstation's ananicy-cpp rewrites every ffmpeg to nice 9) took at least 12 CPU seconds for those 39 s.

The capture's own ffmpeg only copies packets into a file. The re-encode is `nice -n 19`, one at a time, and held while a
transcription runs. The 2 GiB raw-backlog limit is what keeps a host that is too busy to re-encode from filling its disk.

### Privacy

Recordings can hold passwords typed on the target and private talk, so they are kept 30 days by default, never leave the host unless
YouTube uploads are switched on (see below), and are served only to a signed-in session. The transcriber has no network code: the E2E
ran the image with `--network none` (its only interface `lo`) and transcribed a recording in it. `ORT_DISABLE_TELEMETRY=1` is set for
the worker as for the OCR. The data volume holds the recordings: back it up (or not) accordingly.

### Uploading to YouTube

Settings, YouTube uploads connects one Google account and the host uploads recordings to its YouTube channel
(`src/server/recordings/youtube/`; failure modes K128 to K139 in `apps/web/src/kvm/FAILURE_MODES.md`). There is no shared client:

1. In Google Cloud, make a project, enable the YouTube Data API v3 and set up the OAuth consent screen. While the screen is in
   Testing, add the account as a test user; Google then ends the connection after 7 days, so publish it ("In production") to keep
   uploads going. An unverified project still works for its owner, but YouTube keeps every upload from it private.
2. Create an OAuth client ID. "Web application": register the redirect URI Settings shows (`<PIKVM_PUBLIC_URL>/app/api/v1/youtube/callback`).
   "Desktop app": nothing to register; on a host the browser does not reach on loopback, Google sends the browser to
   `http://localhost/` after consent, and you paste that page's address into Settings.
3. In Settings, load the client's JSON file (or type the ID and secret), Save, then Connect Google account.

Uploads are private by default. New recordings are uploaded when "Upload new recordings automatically" is on; earlier ones only after
"Upload earlier recordings". One upload runs at a time with Google's resumable protocol; an interrupted one resumes from the byte Google
holds, also across a restart. Each `videos.insert` costs YouTube API quota (the default project quota allows a handful of uploads a
day); a quota refusal waits at least an hour and is retried. The host never deletes a video on YouTube.

Proof: `tests/youtube-upload.test.ts` runs the routes, a real recording store and a fake Google (token endpoint with PKCE, channel
lookup, resumable upload that is cut off half way) on loopback sockets.

### What it costs in the image

Measured by building the image with and without the transcription feature (layer sizes, MiB): the image content grows from 654 to
1286 MiB, **+632 MiB**: ffmpeg and its dependencies from Debian **+442 MiB** (the apt step installs 203 packages, graphics and codec
libraries among them), the speech models **+157 MiB** and sherpa-onnx **+31 MiB**. `docker images` reports 994 MB before and 1.97 GB
after. Recording itself adds no package: the same ffmpeg captures, re-encodes (libx264, AAC) and decodes. The image was NOT rebuilt
for the host capture: its ffmpeg is Debian bookworm's (5.1), and the E2E ran ffmpeg 7.1.

### Verified how

`~/.cache/pikvm-e2e/host-recording/e2e.mjs` (`nice node e2e.mjs`; it writes `runs/<stamp>/` with `RESULT.md`, screenshots, evidence and
the host logs). It bundles the real host and starts it in front of the host-capture E2E's FAKE PiKVM
(`~/.cache/pikvm-e2e/host-capture`: a Janus and WebRTC peer that sends 1080p60 H.264 and stereo Opus the way the real Pi does, with
real speech as its sound) and `tools/fake-kvmd` for the page, and drives it with a real Chromium 154 whose microphone is a file of
speech (real `getUserMedia`, AudioWorklet, WebCodecs Opus encoder and WebSocket). Last run: 70 of 70 checks passed (305 s). It covers: an old browser recording
that still plays, transcribes (You on the right channel, Speaker on the left) and is found by search; a click on Record with MJPEG as
the picture, the microphone reaching the host as Opus frames, a second client that shows the recording live and stops it,
the re-encode with its progress in the library, the stored file (H.264 720p, audio tracks named `mix`, `target` and `mic`, the `mix` only with a microphone, MB a minute), the
transcript with You and Speaker labels, the search and the player; a recording started from the API with no tab open; a second start
(`409`); the PiKVM dropping in the middle (reconnecting, the gap in the file and the library); deleting a recording in progress;
SIGTERM and SIGKILL in the middle of a recording and the recovery at the next start; `507` at the quota; and closing at the
per-recording limit and at the total quota, each with its reason shown by the page.

**Not verified:** Safari (its WebCodecs `AudioEncoder` may or may not encode Opus), Firefox, a real PiKVM end to end from the browser
flow (the host capture was run once against a real Pi on its own: `~/.cache/pikvm-e2e/host-capture`), non-silent real audio from a
real target, recordings longer than a few minutes (the segment join and the limits ran with 15 s segments), and the image built with
these changes.

## MCP server (any agent, outside the app)

The computer-use tools are available to any MCP client at **`<origin>/app/mcp`**:

- Observe: `screenshot`, `read_text`, `wait`, `screen_info`, `watch_screen`, `watch_result`, `watch_cancel` (see
  [agent screen waits](#agent-screen-waits-an-agent-waits-for-something-on-the-screen)), and [audio recording](mcp-audio.md).
- Pointer: `mouse_move`, `click`, `drag`, and `scroll`.
- Keyboard: `type_text` and `key`.

The endpoint uses Streamable HTTP. Each POST carries one JSON-RPC message and returns one JSON reply.
Notifications return 202. GET returns 405. Batches are refused so each call is processed separately.
Settings, MCP server shows the address and client setup instructions.

How a client signs in:

- **OAuth, as the MCP specification describes it.** A request with no credential gets `401` and
  `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/app/mcp"`. The client reads that, then
  `/.well-known/oauth-authorization-server`, registers itself at `/app/oauth/register` (dynamic client registration, public client, no secret), sends the person
  to `/app/oauth/authorize` (authorization code, **PKCE S256 only**) and trades the code at `/app/oauth/token`. The person signs in on the host's own page
  with whatever the host offers (access token, password, OpenID Connect) and presses **Allow** on a page that names the app and where it returns to. A
  redirect URI must be `https`, or `http` to `127.0.0.1`, `localhost` or `[::1]`, and must be one the client registered. A client's `client_id` is sealed with the
  session key and carries its name and redirect URIs, so nothing is stored and a restart forgets nothing. A code lives 60 s, works once, is bound to its redirect
  URI and its PKCE verifier, and is spent by a wrong attempt.
- **Transport rules from the specification.** A request with an `Origin` that is not this site's is refused (403; DNS rebinding), a `MCP-Protocol-Version` this server does not speak is a 400, and the `resource` parameter of RFC 8707, when a client sends one, must be this endpoint (`invalid_target` otherwise), on the authorize and the token request alike. **Client ID Metadata Documents** are supported next to dynamic registration (`client_id_metadata_document_supported`): an https `client_id` is fetched once and kept 5 minutes, only after its name resolves to public addresses only (loopback, private, link-local and mapped addresses are refused), with no redirects, 5 s, 16 KiB, JSON only, and the document's own `client_id` and redirect URIs checked. A client on your own tailnet or LAN (an Executor gateway) resolves to a private address and is refused unless its exact host name is listed in `PIKVM_OAUTH_CLIENT_HOSTS` (comma separated); that waives only the address rule. Not done: `scope`.
- **Two protocol eras on one endpoint** (`src/server/mcp-modern.ts`). A client that opens with `initialize` gets the 2025-11-25 behaviour. A request with `_meta["io.modelcontextprotocol/protocolVersion"]` is the 2026-07-28 era: no handshake, `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` must match the body (`-32020` otherwise), an unsupported version is 400 with `-32022` and the supported list, `server/discover`, `ping`, `tools/list` (with `ttlMs`) and `tools/call` are served, results carry `resultType: complete`, and any other method is 404 `-32601`. Not offered, because nothing here needs them: `subscriptions/listen` (the tool list never changes while running) and multi round-trip input requests. Only a `tools/call` takes a control session.
- **The token it gets is the same revocable device token** a desktop app gets (`pkd_...`), named "<client> (MCP)", listed in Settings, Account, and valid only while
  the sign-in method it was made under is configured as it was. There is no refresh token and no expiry: revoke it there. It is never a cookie, and it is for the MCP endpoint only: the app's own API and chat answer 401 to it (the specification's token audience rule).
- **The access token** (`PIKVM_ACCESS_TOKEN`) also works as `Authorization: Bearer`, for a script that cannot open a browser. On the desktop app (no sign-in
  host) the endpoint is behind the app's own token gate, or open on loopback when no token is set.

Control. Control of the PiKVM belongs to a conversation (`agent/desk.ts`), and an outside client has none, so each client gets a control session of
its own, named after its token: it starts on the client's first call and ends after 45 seconds of silence, so a client that wandered off does not hold the PiKVM; one holder at a time, as for a chat run. A person using the
mouse or keyboard, or pressing Stop, takes control from it until they press Hand back; the client is told `control_released`. The screenshots go to the client
only; nothing is kept in a conversation.

### Approvals for an outside client

A call that needs approval waits for a person. The client's call is **held open** until they answer it (`agent/approvals.ts`).

The approval setting defaults to `risky`. Optional `smart` mode retains the fixed risk checks and adds screen review.
Missing OCR or a Decisions model requires approval in smart mode, not permission to act.
See the [approval modes and fallback verification](e2e/2026-11-06-mcp-approvals.md#smart-approval-fallback-7-november-2026) for every accepted value and the recorded checks.

- **The KVM tab.** The oldest waiting action is a card over the picture: who asks, what, why, with **Allow** and **Deny**. Answering it shows the next one; "N more waiting" counts the rest. The order is first in, first out.
- **A notification.** Where the person is not at the app, the host sends the same push a chat approval sends. Tapping it opens `/app/kvm?approve=<id>`: the KVM tab (after sign-in) with that action shown first. The link names an action and grants nothing: opening it does not answer anything, and answering needs a signed-in person.

What the client sees:

- **Allow:** the call goes on and does the action.
- **Deny:** `approval_denied`, "do not retry the same action".
- **No answer in 90 seconds:** `approval_denied`, "did not answer in time", and the question is dropped. A client that repeats the call asks again from the start. **An Allow decides only the call it was shown for.** Nothing is remembered, so a later call, another client or other arguments never run on an old Allow, and an Allow clicked after the call ended finds nothing (404).
- **Stop:** every waiting question is dropped and its calls are refused.

The same call repeated while it still waits joins one card. A client that goes away takes its question with it. At most 20 questions wait at once. An answer from the access token as a Bearer, or from a Basic header, is refused (403), so a script cannot approve for the agent it serves; an MCP client's own OAuth token never reaches the app API. Run: `docs/e2e/2026-11-06-mcp-approvals.md`.

Not done: the agent-activity view on the KVM tab is not checked for an outside client's session. Not verified with a real MCP client (Claude Code, Codex, claude.ai, Executor); the run in `docs/e2e/2026-11-06-mcp-oauth.md` plays the client by hand.

## Running it

The host signs users in itself. There is no proxy or identity gateway to run in front of it, and none is needed for sign-in. A TLS
reverse proxy (Caddy, below) is still how you get https, and the host needs https for passwords and tokens to travel (see
"Where a secret may travel").

With no method configured the host binds only to loopback and refuses any other `HOST` with a message naming the three
groups below. The image sets `HOST=0.0.0.0`, so a container needs at least one method to start. Configure any combination.

### The three ways in

**1. Access token.** Set `PIKVM_ACCESS_TOKEN` to a long random string (`openssl rand -hex 32`).

- A remote PiKVM Desktop or a script sends `Authorization: Bearer <token>` on every route the console reaches. The host accepts
  it only with that exact token and answers 401 otherwise. No `?token=` is read; a request carrying an `Origin` that is not this
  host's own is refused (a browser page must never ride the token); plain http from a non-loopback peer is refused unless
  `PIKVM_SYNC_ALLOW_HTTP=1` (or the request is https, see below).
- The sign-in page also has a token field: type the same token and the host sets a session cookie.
- A bearer is never turned into a cookie, and a cookie is never accepted as a bearer.

**2. Password.** Set `PIKVM_LOGIN_USER` and a hash of the password:

```sh
docker run --rm -it pikvm-kvm:<tag> node dist/web-server.js --hash-password   # asks for the password without echoing it
printf '%s' "$PASSWORD" | docker run --rm -i pikvm-kvm:<tag> node dist/web-server.js --hash-password
```

It prints one line, `scrypt$N$r$p$salt$hash`, and nothing else: that is `PIKVM_LOGIN_PASSWORD_HASH`. In a `.env` file wrap it in
single quotes so compose leaves the `$` alone; written in the compose file itself, each `$` is `$$`. The host accepts N of 16384 or
more. `PIKVM_LOGIN_PASSWORD` takes the password itself instead; it works, but a
hash is better because the environment is easy to leak. Set one of the two.

- The sign-in page has a user name and password form. Scripts can use `Authorization: Basic` with the same credential.
- The user name and the password are each compared in constant time, and the password is always checked (against a dummy hash when
  the user is unknown), so neither how long a refusal takes nor its wording says which half was wrong: the page says
  "That did not work."
- Basic is judged by these rules only. A bearer is not a password and a password is not a bearer.

**3. OpenID Connect.** The host is the relying party of any OIDC provider (Pocket ID, Keycloak, Authentik, ...), directly. No
oauth2-proxy.

| Variable | Meaning |
| --- | --- |
| `PIKVM_OIDC_ISSUER` | The provider's issuer URL, e.g. `https://id.example.com`. https only (plain http is accepted only to loopback, for tests). The host reads `<issuer>/.well-known/openid-configuration`. |
| `PIKVM_OIDC_CLIENT_ID` | The client id. |
| `PIKVM_OIDC_CLIENT_SECRET` | The client secret. Unset: a public client, protected by PKCE alone. |
| `PIKVM_OIDC_SCOPES` | Default `openid email profile groups`. |
| `PIKVM_OIDC_ALLOWED_GROUPS` | Comma list. A user passes if their `groups` claim holds any of them. |
| `PIKVM_OIDC_ALLOWED_EMAILS` | Comma list, compared case-insensitively. A user passes if their `email` is in it **and** the id_token says `email_verified: true`; a missing claim, `false` or the string `"true"` does not count. |
| `PIKVM_OIDC_ALLOWED_SUBJECTS` | Comma list of `sub` values, exact and case-sensitive, for a provider that sends neither groups nor a verified email. |
| `PIKVM_PUBLIC_URL` | The https origin users see, e.g. `https://kvm.example.com`. Required. The redirect URI is `<PIKVM_PUBLIC_URL>/app/auth/callback`. |

A user passes with any one of the three rules. With all three lists empty **every user the provider signs in is refused**: the host says so at startup.

The flow is authorization code with PKCE (S256), `state` and `nonce`, which a short-lived signed HttpOnly cookie ties to the browser
that started it. The id_token is verified with `jose`: its signature against the issuer's JWKS (cached, fetched again for an unknown
key id at most every 30 seconds), the algorithm (RS256, ES256 or EdDSA only; `none` and HS256 are refused), `iss`, `aud` (your
client id), `exp` and `nbf` (60 seconds of skew), and the `nonce`. Only then do the allow rules run. Groups and email are read
from the id_token, so the provider must put them there (Pocket ID does when the `groups` and `email` scopes are requested).

In **Pocket ID**, create an OIDC client with the callback URL `<PIKVM_PUBLIC_URL>/app/auth/callback` (for example
`https://kvm.example.com/app/auth/callback`), give the client to a user group, and name that group in
`PIKVM_OIDC_ALLOWED_GROUPS`. The sign-in page then shows "Sign in with id.example.com".

### Sessions

The form methods and OIDC end in a signed cookie (`__pikvm_session`: HMAC-SHA256, HttpOnly, SameSite=Lax, Path=/). It holds the
method, the subject and its expiry, never a secret. It lasts 30 days and is renewed when a request finds it more than a day old.
It stops working when the token, the password, or the OIDC issuer, client or allow lists change. `GET /app/api/v1/session` tells the app who it is signed in as (`signIn`, `method`, `subject`, `canSignOut`; never a secret); only a cookie session can be signed out. `/app/logout` clears the cookie
in the browser; the cookie itself is stateless, so a copy of it stays valid until its expiry unless you change the secret or the
credential.

The key is `PIKVM_SESSION_SECRET` (at least 32 characters). Unset, the host makes 32 random bytes once and keeps them in
`<PIKVM_DATA_DIR>/session-secret` (mode 0600, written atomically), so sessions survive a restart and a new image on the same volume.
Deleting that file signs everyone out.

WebSocket upgrades use the same cookie and keep the chat socket's same-origin check. The sign-in form POST must come from a page of
this host (a foreign `Origin`, or `Sec-Fetch-Site: cross-site`, is refused). The return path after sign-in (`next`) must be a
relative path starting with a single `/`; anything else goes to `/app/`.

### Where a secret may travel

The password form, the token form and `Authorization: Basic` are refused with `403 Sign in over https.` over plain http from any
peer that is not this machine. There is no setting that turns this off. The host reads a request as https when
`PIKVM_PUBLIC_URL` is an https URL, or, only with `PIKVM_TRUST_PROXY=1`, when the proxy's last `X-Forwarded-Proto` says `https`
(a trusted `X-Forwarded-Proto: http` is refused even from a local peer). A bearer follows the same test, and
`PIKVM_SYNC_ALLOW_HTTP=1` is the one switch that lets a bearer through plain http from a remote peer.

`PIKVM_TRUST_PROXY=1` also makes the host read `X-Forwarded-For` (its last entry, the hop the proxy appended) as the client
address for the rate limit, and marks the cookie `Secure` from `X-Forwarded-Proto`. Leave it unset unless a proxy you control is the
only thing that can reach the port: anyone who can reach the port directly could forge those headers. Unset, they are ignored and the
socket's own address is used. The session cookie is also `Secure` whenever `PIKVM_PUBLIC_URL` is https.

### Failed attempts

Failed sign-ins (the form, Basic, a wrong bearer) are counted per client address. The first three are free; each one after that
doubles the wait before that address may try again (1 s, 2 s, 4 s, up to 15 minutes). While it waits every attempt, the right
password included, gets `429` with `Retry-After`. A success clears the address. Sixty failures from all addresses within a minute
make every attempt wait for the minute to pass. A session already signed in is never slowed. The submitted password and token are
never logged: a refusal logs its kind and the address only.

### Using this host as a server

A remote PiKVM Desktop (or a CLI) can use this host as its server: give it the host's URL and `PIKVM_ACCESS_TOKEN` as its bearer
token. The remote sends `Authorization: Bearer <token>`, which the host judges by the bearer rules alone: valid, or refused 401. It
does not fall back to a cookie or to Basic, and it never sets a cookie. Serve the host over https and leave `PIKVM_SYNC_ALLOW_HTTP`
unset. With `PIKVM_ACCESS_TOKEN` unset every bearer is refused.

### Signing a desktop app in with the browser

The desktop app asks for an address, then opens the host's own sign-in in the browser. The person signs in the way they always do
(password, identity provider or access token) and sees a page that names the app and says what it gets. They press Allow, the
browser goes back to the app, and the app saves a device token. No access token is typed or copied.

* `GET /app/auth/info` (public) says the host offers it. `GET`/`POST /app/auth/device` is the consent page and needs a normal
  browser session. `POST /app/auth/device/token` (public) trades the code for the device token.
* The app listens on `127.0.0.1` on a random port for five minutes, once. It sends a random `state` and a PKCE `S256` challenge.
  The host checks the loopback address, the state and the verifier. A code lasts 60 seconds and works once.
* A device token is `pkd_<id>_<secret>`. The host keeps only a hash, in `<data dir>/devices.json` (0600). It is judged by the
  bearer rules: it never sets a cookie, and a cookie is never accepted for it. It cannot list or revoke other devices.
* Revoke one in Settings > Account > Signed-in desktop apps (`DELETE /app/api/v1/devices/:id`). Forgetting the server in the app
  revokes its own token (`DELETE /app/api/v1/devices/self`).
* The access token field stays in the app, behind "Use an access token instead".

### A compose file for the host

No proxy and no oauth2 service: the host and its data. Set whichever methods you want; this one uses a password and Pocket ID.

```yaml
services:
    kvm:
        image: pikvm-kvm:<tag>              # built with `make image`, see above
        container_name: kvm
        restart: unless-stopped
        environment:
            PIKVM_URL: https://pikvm.example.ts.net
            PIKVM_USER: admin
            PIKVM_PASSWORD: ${PIKVM_PASSWORD:?set it in .env}
            PIKVM_PUBLIC_URL: https://kvm.example.com
            PIKVM_TRUST_PROXY: "1"          # Caddy below is the only thing that reaches the port
            # 1. the access token, for the desktop app's server link and scripts
            PIKVM_ACCESS_TOKEN: ${KVM_ACCESS_TOKEN:?openssl rand -hex 32}
            # 2. a password (use $$ for each $ of the hash in a compose file)
            PIKVM_LOGIN_USER: kieran
            PIKVM_LOGIN_PASSWORD_HASH: ${KVM_LOGIN_PASSWORD_HASH:?node dist/web-server.js --hash-password}
            # 3. OpenID Connect (Pocket ID): redirect URI https://kvm.example.com/app/auth/callback
            PIKVM_OIDC_ISSUER: https://id.example.com
            PIKVM_OIDC_CLIENT_ID: ${KVM_OIDC_CLIENT_ID:?}
            PIKVM_OIDC_CLIENT_SECRET: ${KVM_OIDC_CLIENT_SECRET:?}
            PIKVM_OIDC_ALLOWED_GROUPS: kvm
            PIKVM_KEYBOARD_LAYOUT: us
            PORT: "8080"
        volumes:
            - /path/to/kvm-data:/data       # the only thing to back up
        networks:
            - web                           # shared with Caddy; no port is published
        read_only: true
        tmpfs:
            - /tmp
        cap_drop:
            - ALL
        security_opt:
            - no-new-privileges:true

networks:
    web:
        external: true                      # the network your Caddy container is on
```

Caddy, on the same network, terminates TLS and needs one line for the site:

```
kvm.example.com {
    reverse_proxy kvm:8080
}
```

Caddy keeps the original `Host` and adds `X-Forwarded-For` and `X-Forwarded-Proto`, which is what `PIKVM_TRUST_PROXY=1` reads. Nothing
needs to be skipped or let through for sign-in: the host answers its own public paths (`/app/login`, `/app/auth`,
`/app/auth/callback`, the web manifest, the service worker, the icons and the iPhone launch images) without a session and
everything else, Chat's API and sockets included, needs one.

The model provider is called from this container, so the network it is on must have outbound internet: do not declare it `internal`.

**Volume ownership.** The image runs as uid 10001 and writes `/data`, including the `chat/` directory it creates on first
start. Either give that uid the volume (`chown -R 10001:10001 /path/to/kvm-data`), or add `user: "<uid>:<gid>"` to the service
to run as the volume's own owner. With neither, Chat cannot create `/data/chat` and the host stops at start.

### Image delivery: `docker save | ssh docker load`

To run exactly the image the e2e suites ran against, build it in a clean checkout of the tested commit and send the image
itself rather than building on the server:

- the image id is compared after the load, so what is deployed is byte-for-byte what was tested;
- a build on the server needs the toolchain's network at that moment (npm registry, GitHub for omp, Debian mirrors) and a build
  cache there, and a failure leaves a half-built tag. A transfer is one compressed stream of the final image;
- the compose file stops building anything, so nothing on the server drifts from the repository.

```sh
# on the workstation, in a clean checkout of the commit to ship (not a dirty tree)
git status --short                                  # must print nothing
SHA=$(git rev-parse --short=8 HEAD)
make image IMAGE_TOOL=docker IMAGE=pikvm-kvm:$SHA   # fails if omp's sha256 does not match deploy/omp.lock
docker image inspect -f '{{.Id}}' pikvm-kvm:$SHA    # note this id
docker save pikvm-kvm:$SHA | gzip | ssh your-server 'gunzip | docker load'
ssh your-server "docker image inspect -f '{{.Id}}' pikvm-kvm:$SHA"   # must be the same id
```

### Verify

```sh
docker inspect -f '{{.State.Health.Status}} {{.HostConfig.ReadonlyRootfs}} {{.Config.User}}' kvm   # healthy true <user> (after ~15 s)
docker logs kvm 2>&1 | grep -E '\[web\]|\[chat\]'    # "[web] console on http://0.0.0.0:8080/ ..." and "[chat] up, agent /opt/omp/omp"
curl -sI https://kvm.example.com/app/manifest.webmanifest | head -1   # HTTP/2 200 (the signed-out route)
```

Then in a signed-in browser at `https://kvm.example.com/app/`:

1. The KVM tab shows the picture.
2. Settings, Providers: add a model key. The models appear in Chat.
3. Chat: send a message and read the reply. If Chat says it is offline, the socket was refused: it needs the browser's `Origin` to equal the
   `Host` it reaches the container with, or `X-Forwarded-Host`; most proxies keep the original `Host` by default, so this only
   happens if a hop was changed. `docker logs kvm` shows nothing for a refused socket; the browser's network panel shows a 403 on `/app/chat/ws`.
4. Ask the agent to look at the screen. The KVM tab shows "Agent is working", a tap on the picture takes control back, and Stop ends the run.

`docker stats kvm --no-stream` once while a conversation runs: the container holds the host plus one omp process per active conversation,
and the compose file above sets no memory limit.

### Updating and rolling back

Before switching to a new image, keep the way back: tag the running image (`docker tag pikvm-kvm:<old> pikvm-kvm:previous`) and copy the
data volume's small files (`settings.json`, `macros.json`) aside. To roll back, point the compose file at the old tag and
`docker compose up -d kvm`. The data stays compatible between builds that share a data layout; if an older build misreads
`settings.json` after a run of the new one, restore the copy.

## Sandboxing the agent

The agent runs the *computer* profile: its tools are `ask`, `todo` and the PiKVM tools (`mcp__pikvm_*`). It has no
tool that reads files, runs commands or makes requests, and there is no process sandbox in the image (no bubblewrap,
no socat), so no relaxed seccomp on the container that holds the PiKVM password. The residual risk is a bug in omp or
in the tool allow-list, which is the reason to keep the container's default hardening.

## Verified how

`docs/e2e/2026-11-03-image-and-appimage.md` records the image and the Linux AppImage running against a fake kvmd and
a scripted model.

`deploy/e2e/compose.yml` is that stack for a person: `make image`, then `podman compose -f deploy/e2e/compose.yml up`,
then Settings, Providers, base URL `http://fake-model:9000/v1`. `deploy/e2e/up-inspectable.sh up` runs the same image with its
processes and `/data` readable by the invoking user, which `apps/web/e2e/chat.e2e.mjs` needs to inspect the agent (see
`docs/e2e/README.md`).

## The shared cursor

`GET /app/api/v1/cursor` is a server-sent-events stream behind the same gate as the rest of `/app/api` (so nothing new is public
behind the sign-in). Each event is `{x, y, source, seq}`: where the target's pointer is, in kvmd's own units (a fraction of the
screen, so any resolution), who moved it (the page's client id, `agent` for the chat agent's tools, or `socket-N` for a client that
named none) and a sequence number. The host learns positions from each page's `/api/ws` input socket (the page adds `?client=<id>`,
which the host takes off before kvmd sees the URL) and from the agent's mouse tools; at most one event goes out per frame, and a new
stream starts with the current position. A relative-mouse target is tracked from the last known position and clamped (its start is
unknown until the first absolute move or agent move, and the pointer's own acceleration is not known, so it drifts until the next
absolute move); a resolution change keeps an absolute position and keeps the pixel of a relative one. A proxy in front must not
buffer it (the response sends `x-accel-buffering: no`).

## The connection banner

The page watches its own connection and says so in a slim banner at the top, over every tab. It reports only failures it saw, one
channel at a time. The host probe is `GET /app/api/v1/session` every 5 s (every 15 s while the tab is hidden), with a 4 s time-out.
The host never needs to do more than answer it. The page sends it with high priority, because over HTTP/1.1 a browser keeps six
connections to a host and the page already holds several streams open. While a probe waits, the page also pings the event socket, which is not in the browser's connection queue. A quick pong means the host is alive and the probe was held up in the browser (over HTTP/1.1 a second tab can use up all six connections), so that probe counts as neither a failure nor a slow answer. A slow pong makes it a slow answer, and no pong leaves the probe's own result. Two probes in a row that fail say "No answer from the host"; two in a row that take
over 1.5 s say "The host is slow to answer". One failed probe that is followed by a good one shows nothing. The picture, the chat
socket and the target link are read from where the page already tracks them, so the banner and the status chip agree. "The host
cannot reach the PiKVM" comes only from the target link closing while the host still answers the probe promptly. The browser's offline event
is shown as "This device reports no network" and ends at the first answer from the host. The banner never says anything about
Wi-Fi or the internet. When it ends, a toast says how long it lasted. Settings, About, "Recent drops" lists the last 10 (time, length,
cause). They are kept in this tab's sessionStorage only. A proxy in front of the host should answer a dead host with 502, 503 or
504: the probe counts those as "no answer", and any other answer as the host being there.

## Video reconnection

The picture has two sources: MJPEG, which is always there, and WebRTC (Janus), which is sharper, carries the sound and is what the page shows once it plays. A phone on a bad connection loses WebRTC far more often than MJPEG, so the page never gives up on it and never trusts a stream that looks fine.

- **Retrying.** One owner times every retry: the page's video machine (`packages/kvm-engine/src/video/`). The Janus wrapper in the page reports a failed session once and has no retry of its own. A failed session is retried after 0.5 s, then 1, 2, 4, 8 and 15 s, and every 15 s after that, each pause spread by +-20 % so many phones that lost the same cell do not reconnect together. There is no limit on attempts. The pause starts again from 0.5 s only after a session has played for 10 s, so a link that keeps flapping does not become a tight loop. The network coming back (`online`) and the page coming back (visible, focus, restored from the back/forward cache) try at once. A hidden tab retries every 30 s, not faster, and tries at once when it is shown. A Pi with no WebRTC at all is retried at the 15 s pace and shows nothing about it.
- **What counts as a drop.** Anything that ends a session: the signalling socket refused or lost, a plugin or answer error, ICE or the connection `failed`, `disconnected` for 3 s, the Pi's hangup, no video track 12 s after the start, a track that does not play within 6 s, and a silent drop. A silent drop (the media path is gone but the signalling socket is up, so Janus says nothing and the `<video>` just freezes) is found from the browser's own stats once a second: when no video or audio byte, packet or frame has arrived for 4 s AND the transport's own counters (the selected candidate pair's bytes and STUN responses received) have not moved either. The second half is what makes a static desktop safe: the browser sends a STUN consent check every few seconds and the Pi answers it whether or not anything on the screen changes, so a screen that sends nothing is still seen to be alive. The check runs only while the page is visible, only after media has flowed once, and never on a browser whose report lacks the transport counters (ICE state still covers it there).
- **What the user sees.** A drop holds the last good frame, then MJPEG takes the picture (the frame is held before the video is stopped, so there is no black frame), and the status chip says "Live · reconnecting video" in amber, only to a page that had WebRTC, until the next session plays. When it does, the swap is the ordinary one: MJPEG is released only after the new `<video>` really plays. The speaker preference is the page's, not a session's: it is read when each session is created, so audio that was off stays off through any number of drops and audio that was on is unmuted once per swap (Safari still needs a tap, as for the first one). The microphone belongs to the session it was turned on in: a replacement session starts without it and the button goes back to Off.
- **The numbers for later.** While WebRTC plays the page keeps, every 2 s, the received video bitrate, the fraction of packets lost, the jitter, the round trip, the frames per second and the decoded size, with the time (`controller.rtcStats` in `apps/web/src/kvm/picture-controller.ts`, a plain object of numbers). Nothing sends it anywhere yet; a later phase that adapts the stream on the server can read it from there.
- **MJPEG** keeps its own backoff (0.8 s growing by x1.7 to 8 s) and the health poll (every 2.5 s) that reloads it when the host answers again; neither has an attempt limit.

Failure modes: `packages/kvm-engine/src/video/FAILURE_MODES.md` (W6 to W19, V11) and `apps/web/src/kvm/FAILURE_MODES.md` (K109 to K113). Proof, in real Chrome against the built app, a fake Pi (a Janus plugin and a WebRTC peer that sends H.264 and Opus) and a network that can be cut, with the scripts, the logs and the measured times: `~/.cache/pikvm-e2e/rtc-resilience/` (`REPORT.md`). Not proved there: a real cellular network, a real iPhone or Safari (the unmute and the decode of a video that is under the held frame), and the real Pi's own behaviour on a static screen (the fake has no frames at all when quiet, which is the harder case).

Known open: one black compositor frame can show at the instant a drop is handled (see W13 in `packages/kvm-engine/src/video/FAILURE_MODES.md`). It was measured only in headless Chrome. Abandoned attempts are destroyed once their socket opens late, so a long outage does not leave sessions on the Pi (checked on a Pi stand-in that reaps at 64 s, not on a real PiKVM).

### Reduced picture on a weak link

While the link is taken to be weak, the MJPEG picture comes from the host's per-device stream, `/app/api/v1/adaptive/stream`, not from the Pi's own stream. The host re-encodes it smaller and slower for that device and steps it up again by itself (see `src/server/adaptive/FAILURE_MODES.md`). The chip says `Live · reduced`, and its title names the rung once the status poll has answered (`/app/api/v1/adaptive/status`, every 5 s while the reduced picture is on a visible page).

- **When it is used.** After a WebRTC session that had played is lost, after two sessions in a row fail, or while WebRTC is held (`holdWebrtc`, `PictureController`). The first MJPEG load of a page is the Pi's own stream. The link stops being weak when a session has played for 10 s. The desktop app never uses it (loopback).
- **Device key.** A random 16-character key in `localStorage` (`pikvm-device-key`) tells the host which device it is serving, so the rung survives a reload. With storage blocked the key lasts as long as the page.
- **A host without the routes.** Three adaptive loads in a row that show no frame make the next load the Pi's own stream, as a trial. If that shows a frame, adaptive is left alone for a minute, and a probe of `/app/api/v1/adaptive/status` follows: a 404 says the host has no such routes and makes the wait 10 minutes; a 503 (the client limit, the Pi down) leaves it at a minute. If the trial fails too, the network is down and adaptive stays on.
- **The governor (automatic).** While WebRTC plays, the page reads its own stats every 2 s. A sample is bad at a round trip of 800 ms, a jitter of 150 ms, or 5 % lost video packets together with fewer than 15 decoded frames a second (20 % loss counts on its own); 4 bad of the latest 5 (10 s), or two drops of a session that had decoded frames within 2 minutes (a single drop is left to the normal retry), hold WebRTC off for 60 s and show the reduced picture. The page says so once ("Weak connection: showing a reduced picture. Full quality is tried again in a minute."). A bad session soon after a hold doubles the next one, up to 10 minutes; 10 good minutes forget it. Frames and bitrate are not judged (a quiet screen sends little). Moderate packet loss alone does not trigger it: retransmission hides 10 % loss completely.
- **Settings > Display > Picture on a weak connection.** Automatic (the governor), Always reduced (WebRTC is held with no expiry) or Always full (never reduced, never held). Kept in this browser; applies the next time the KVM screen opens.
- **Audio.** MJPEG has no sound. While the reduced picture is on screen there is no audio until WebRTC returns; the adaptive audio relay is a separate step.
- **Not proved.** Only Chrome against a Pi stand-in was run (`~/.cache/pikvm-e2e/adaptive-engine/REPORT.md`). Nothing decides yet, from the link's measured quality, to move a good WebRTC session to the reduced picture: that is the governor, a later step.


## Cached app shell and updates

The installed app opens from the service worker's cache, so a phone with a bad link gets the app at once, and still learns about a new deploy. The worker (`apps/web/public/sw.js`, with `shell-worker.ts` for the build-time list) is the only place that caches; the page and the worker are always one build.

- **Cached.** The build's own files (listed at build time, so the list cannot drift from the output) in `pikvm-shell-<build>`, and the hashed files under `/app/assets/`. Filled in the background, a few files at a time, one retry each. The grammars, maths renderer and second and third font formats are not in the precache.
- **Never cached.** `/app/api`, chat API and socket, terminal, legacy frame, `version.json`, sign-in and sign-out pages, recording media, event streams, any non-GET. Offline these fail; they are never stale.
- **Installing.** The worker never calls `skipWaiting` on its own and never claims pages. It waits and takes over when no page is left or a page asks. A refused file (sign-in redirect, 401, 404) ends the install at once and is not retried.
- **Applying.** A ready update is applied by the page only at a quiet moment (just started, or back from being put away, with nothing typed and not recording). Otherwise a toast offers Reload. A page reloads at most once per build per tab session.
- **Signed out.** The worker remembers a signed-out person and asks the network first for the next navigation, so the cached shell is not drawn over the sign-in page. When the host cannot be reached, a known signed-out person sees the retry page, not the cached shell.

Failure modes: `apps/web/src/kvm/FAILURE_MODES.md` (K93 to K108, K114, K115). Proof, in real Chrome against the built app with a fake host that can be stopped and a TCP proxy that delays and drops: `~/.cache/pikvm-e2e/shell-cache/` (`REPORT.md`, `run.mjs`, the logs and screenshots). Not proved there: a real iPhone or Safari standalone app, a real cellular link (the proxy only approximates one), and Cache Storage eviction after a week of disuse.

## Known limits

- Sizes: see the e2e record. omp's binary is about 277 MB of the image.
- The image is `linux/amd64` or `linux/arm64`; omp has no other Linux build pinned.
- `docker compose` and `podman compose` both work.
- Pop-up watch: the OCR was benchmarked on drawn toasts (Open Sans, flat cards), not on a real Windows PC's Segoe UI toasts; push delivery on a
  real network and a real Pi's snapshot cost under a look a second are not measured (see "Screen watch").
- Screen watch: delivery to a real iPhone is not verified (there is no iPhone here; headless Chrome in the iPhone 13 profile, with its own
  push service, stood in for the installed app in the earlier runs). A pop-up that never stays (a flash under 1.2 s) or keeps changing (a video) is not noticed.
