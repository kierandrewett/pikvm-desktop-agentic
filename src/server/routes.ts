/**
 * The whole route table, in the order it is evaluated.
 *
 * Read it top to bottom: the first route that matches handles the request, and
 * the last one forwards to kvmd. Our surface lives under `/app`; kvmd owns `/`,
 * `/kvm/`, `/login/`, `/api/`, `/streamer/`, `/janus/`, `/share/` and `/extras/`
 * and everything else.
 *
 *   remote server              while one is in use: what is not local-only, to it (sync/forward.ts); first
 *   /                          redirect to /app/ (kvmd's own page for ?native=1
 *                              and for the desktop shell)
 *   /app/login, /logout, /auth, /auth/callback   sign-in (public)
 *   /app/{manifest,sw.js,icons} PWA files (public, see auth.ts)
 *   /app/api/v1/servers*       this app's server switch (always local)
 *   /app/chat/api/*            the chat server's REST routes (its own request header on mutations)
 *   /app/chat/ws (upgrade)     its socket: the gate, then a same-origin check
 *   /app/api/v1/agent/*        what the agent is doing (SSE), Stop, Hand back
 *   /app/api/v1/watch/*        the screen watch: its settings, push subscriptions, test and check log
 *   /app/api/v1/recordings*    session recordings: the writes carry `x-pikvm-recording: 1` and a JSON body; `/live` is also a stream of events
 *   /app/api/v1/recordings/<id>/mic (upgrade)   the microphone socket of a recording in progress: the gate, then a same-origin check
 *   /app/api/v1/youtube*       uploads to YouTube: the account, its settings, the connect callback; JSON body on every write
 *   /app/api/v1/cursor         where the target's pointer is, for every client (SSE)
 *   /app/api/v1/adaptive/*     the per-device picture for a poor link: re-encoded MJPEG that is never queued, and its status (GET only)
 *   /app/api/v1/*              our HttpApi
 *   /app/, /app/kvm, /chat, /recordings/*, /settings/*   the web app's index.html (the console at
 *                              /app/ until the app is built); /app/legacy/ the console
 *   /app/<file>                the app's build (hashed /app/assets/*), then the console bundle
 *   anything else              kvmd (HTTP and WebSocket upgrades alike)
 *
 * The gate runs before the table, once, for HTTP and for upgrades: auth.ts on the desktop, web-auth/ on the web host
 * (`webAuth`, which also serves /app/login, /app/auth, /app/auth/callback and /app/logout); no route below checks a
 * token itself.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { gate, loginPage, ROOT_ICON, sameOrigin, sessionValue, SESSION_COOKIE, tokenMatches } from "./auth";
import type { SignedIn, WebAuth } from "./web-auth";
import { MCP_PATH as MCP_ENDPOINT } from "./web-auth";
import { RECORDING_HEADER, RECORDING_LIVE_PATH } from "@pikvm/contracts/recordings";
import { judgeModern, SUPPORTED_VERSIONS } from "./mcp-modern";

/** The protocol versions the PiKVM MCP server speaks: the modern one (mcp-modern.ts) and the legacy ones (packages/pikvm-mcp SUPPORTED_PROTOCOLS). */
const MCP_PROTOCOLS: readonly string[] = SUPPORTED_VERSIONS;
import type { AgentRoutes } from "./agent/routes";
import { json, readBody } from "./http";
import type { LiveConnections } from "./live";
import { RETIRE_WORKER } from "./legacy-prefix";

/** A proxy that forwards a whole request to somewhere else. */
export interface HttpForwarder {
    handleHttp(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
}

/** Everything a route can dispatch to. The server builds these; the table only
 *  decides which one a request reaches. */
export interface RouteTargets {
    /** The access token, read per request so a change takes effect at once. */
    accessToken: () => string;
    kvmd: HttpForwarder & {
        handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void | Promise<void>;
    };
    /** Where the target's pointer is, as server-sent events: one cursor for every client. */
    cursor: {
        handles(path: string): boolean;
        handle(req: IncomingMessage, res: ServerResponse): void;
    };
    /** The chat server in this process, or what answers while it is not up. */
    chat: {
        handleRest(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
        /** False when the chat server is not up (the upgrade is then refused). */
        handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
        /** One JSON-RPC message for the PiKVM MCP server, from a client outside the app. `client` names who is asking (one control session each). Undefined for a notification. */
        mcp(message: unknown, signal: AbortSignal, client: string): Promise<unknown>;
    };
    /** The connections served here (sockets, event streams): ended when the server in use changes. */
    live: LiveConnections;
    /** What the agent is doing with the PiKVM, Stop and Hand back. */
    agent: AgentRoutes;
    /** The screen watch's settings and notification routes. */
    watch: {
        handles(path: string): boolean;
        handle(req: IncomingMessage, res: ServerResponse, path: string): void | Promise<void>;
    };
    /** Uploads of finished recordings to YouTube, and the Settings page's account and connect (src/server/recordings/youtube). */
    youtube: {
        handles(path: string): boolean;
        handle(req: IncomingMessage, res: ServerResponse, path: string): void | Promise<void>;
    };
    /** Session recordings: record, store, play, transcribe and delete (src/server/recordings). */
    recordings: {
        handles(path: string): boolean;
        handle(req: IncomingMessage, res: ServerResponse, path: string): void | Promise<void>;
        /** The microphone socket of a recording in progress. */
        handlesUpgrade(path: string): boolean;
        handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, path: string): void;
    };
    /** The picture for a poor link (src/server/adaptive): a stream and a status, per device key, per signed-in subject. */
    adaptive: {
        handles(path: string): boolean;
        handle(req: IncomingMessage, res: ServerResponse, path: string, signedIn?: SignedIn): void;
    };
    /** The web host's own sign-in (src/server/web-auth): its three methods, its session cookie, its sign-in routes.
     *  Absent on the desktop, which has the single token gate in auth.ts. When present it judges every request and
     *  every upgrade, with no loopback exemption, and the desktop gate is not consulted. */
    webAuth?: WebAuth;
    api: { handle(req: IncomingMessage, res: ServerResponse, signedIn?: SignedIn): Promise<void> };
    /** While a remote server is in use: everything that is not local-only goes to it (sync/forward.ts). */
    forward?: {
        handles(path: string, url: URL): boolean;
        handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void>;
        handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
    };
    assets: { serve(path: string, res: ServerResponse): boolean };
    /** The built web app (apps/web/dist); `has` is false until it is built. */
    app: { has(path: string): boolean; serve(path: string, res: ServerResponse): boolean };
}

/** One request, parsed once. */
interface Hit {
    req: IncomingMessage;
    res: ServerResponse;
    url: URL;
    /** The pathname, e.g. `/app/api/v1/state`. */
    path: string;
    method: string;
    /** Who the web host's sign-in says this is; absent on the desktop and for a public path. */
    signedIn?: SignedIn;
}

interface Route {
    /** Shown in tests and logs; says what the route is for. */
    name: string;
    match(hit: Hit): boolean;
    run(hit: Hit): void | Promise<void>;
}

const CONSOLE_PAGE = "console.html";
const CHAT_API = "/app/chat/api";
export const CHAT_SOCKET = "/app/chat/ws";

/** `/app/x` matches prefix `/app/x` and `/app/x/...`, never `/app/xy`. */
function under(path: string, prefix: string): boolean {
    return path === prefix || path.startsWith(prefix + "/");
}

function redirect(res: ServerResponse, location: string, headers: Record<string, string> = {}): void {
    res.writeHead(302, { location, ...headers });
    res.end();
}

/** The client-side routes of the web app: the shell, KVM, Chat, Recordings (and one recording) and Settings. */
function isAppPage(path: string): boolean {
    return path === "/app/" || path === "/app/kvm" || path === "/app/chat" || under(path, "/app/recordings") || under(path, "/app/settings");
}

export function createRoutes(t: RouteTargets): Route[] {
    return [
        {
            // First, so it wins over every route below while a remote server is in use. What is local-only never
            // matches (sync/forward.ts): public paths, sign-in, the web app's own files, this app's server switch.
            name: "remote server forward",
            match: ({ path, url }) => t.forward?.handles(path, url) === true,
            run: ({ req, res, url, method, path }) => {
                // A JSON body on every write under /app forces a preflight this server never answers (as for our API).
                const mutating = method !== "GET" && method !== "HEAD";
                if (under(path, "/app") && mutating && !String(req.headers["content-type"] ?? "").startsWith("application/json")) {
                    return json(res, 415, { error: "Expected application/json" });
                }
                return t.forward!.handle(req, res, url);
            },
        },
        {
            // `/?native=1` is the Full-UI frame, which loads the Pi's own page by
            // design; it is not ours to redirect.
            name: "kvmd's own front page",
            match: ({ method, path, url }) => method === "GET" && path === "/" && url.searchParams.get("native") === "1",
            run: ({ req, res }) => void t.kvmd.handleHttp(req, res),
        },
        {
            name: "root -> /app/",
            match: ({ method, path }) => (method === "GET" || method === "HEAD") && path === "/",
            run: ({ res }) => redirect(res, "/app/"),
        },
        {
            name: "/app -> /app/",
            match: ({ method, path }) => method === "GET" && path === "/app",
            run: ({ res }) => redirect(res, "/app/"),
        },
        {
            // iOS's own fallback icon names at the site root (auth.ts ROOT_ICON): the app's icon, so a home-screen
            // shortcut made without a page to read (Firefox for iOS) still gets it instead of a letter.
            name: "root icon names",
            match: ({ method, path }) => (method === "GET" || method === "HEAD") && ROOT_ICON.test(path),
            run: ({ path, res }) => {
                const file = path === "/favicon.ico" ? "icon-192.png" : "apple-touch-icon.png";
                if (!t.app.serve(file, res)) json(res, 404, { error: "Not found" });
            },
        },

        {
            // The web host's own sign-in: the page, the form post, the OpenID Connect start and callback, sign-out. It is
            // ahead of the desktop's three routes below, which only run where there is no `webAuth`.
            name: "web host sign-in",
            match: ({ method, path }) => t.webAuth?.handles(method, path) === true,
            run: ({ req, res, url, signedIn }) => t.webAuth!.handle(req, res, url, signedIn),
        },

        /* The desktop's sign-in: one access token. Public: auth.ts lets these three through the gate. */
        {
            name: "login page",
            match: ({ method, path }) => method === "GET" && path === "/app/login",
            run: ({ res, url }) => {
                res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
                res.end(loginPage(url.searchParams.get("error") === "1", url.searchParams.get("bye") === "1"));
            },
        },
        {
            name: "logout",
            match: ({ path }) => path === "/app/logout",
            run: ({ res }) =>
                redirect(res, "/app/login?bye=1", {
                    "set-cookie": `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`,
                }),
        },
        {
            name: "sign in",
            match: ({ method, path }) => method === "POST" && path === "/app/auth",
            run: async ({ req, res }) => {
                const submitted = new URLSearchParams(await readBody(req)).get("token") ?? "";
                const token = t.accessToken();
                if (tokenMatches(submitted, token)) {
                    redirect(res, "/app/", {
                        "set-cookie": `${SESSION_COOKIE}=${sessionValue(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=31536000`,
                    });
                    return;
                }
                redirect(res, "/app/login?error=1");
            },
        },

        {
            // The PiKVM MCP server for any MCP client: Streamable HTTP, one JSON reply per POST. Signed in by the gate above (an access
            // token, or the device token an OAuth sign-in made); a GET (the optional event stream) is refused as the specification allows.
            name: "MCP endpoint",
            match: ({ path }) => path === MCP_ENDPOINT,
            run: async ({ req, res, method, signedIn }) => {
                // MCP, Streamable HTTP: an Origin that is not this site's is refused (DNS rebinding); a client that is not a browser sends none.
                if (req.headers.origin !== undefined && !sameOrigin(req)) return json(res, 403, { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Forbidden origin" } });
                // And a protocol version this server does not speak is a 400. Absent is allowed: the negotiated one in `initialize` stands.
                const version = req.headers["mcp-protocol-version"];
                if (version !== undefined && !MCP_PROTOCOLS.includes(String(version))) return json(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32022, message: "Unsupported protocol version", data: { supported: SUPPORTED_VERSIONS, requested: String(version).slice(0, 40) } } });
                if (method !== "POST") return json(res, 405, { error: "POST JSON-RPC messages here" });
                if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return json(res, 415, { error: "Expected application/json" });
                let message: unknown;
                try {
                    message = JSON.parse(await readBody(req, 256 * 1024));
                } catch {
                    return json(res, 200, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
                }
                // A batch would hide calls from the per-call approval and the control session, so each message is sent alone.
                if (typeof message !== "object" || message === null || Array.isArray(message)) {
                    return json(res, 200, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Send one JSON-RPC message at a time" } });
                }
                const describe = async () => {
                    const init = (await t.chat.mcp({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "host", version: "0" } } }, new AbortController().signal, "describe")) as { result?: { capabilities?: unknown; serverInfo?: unknown; instructions?: unknown } } | undefined;
                    return { capabilities: init?.result?.capabilities ?? {}, serverInfo: init?.result?.serverInfo ?? {}, instructions: init?.result?.instructions };
                };
                const verdict = await judgeModern(message, req.headers, describe);
                if (verdict.kind === "answer") {
                    if (verdict.body === undefined) {
                        res.writeHead(verdict.status);
                        res.end();
                        return;
                    }
                    return json(res, verdict.status, verdict.body);
                }
                if (verdict.kind === "run") message = verdict.message;
                const abort = new AbortController();
                res.on("close", () => abort.abort());
                const reply = await t.chat.mcp(message, abort.signal, signedIn?.deviceId ?? signedIn?.method ?? "local");
                if (reply === undefined) {
                    res.writeHead(202);
                    res.end();
                    return;
                }
                json(res, 200, verdict.kind === "run" ? verdict.wrap(reply) : reply);
            },
        },

        {
            name: "chat REST",
            match: ({ path }) => under(path, CHAT_API),
            // Chat's own routes require its request header on every mutation, which no other site can send.
            run: ({ req, res }) => void t.chat.handleRest(req, res),
        },
        {
            name: "agent activity, approvals, stop and hand back",
            match: ({ path }) => t.agent.handles(path),
            run: ({ req, res, path, method, signedIn }) => {
                const mutating = method !== "GET" && method !== "HEAD";
                if (mutating && !String(req.headers["content-type"] ?? "").startsWith("application/json")) {
                    return json(res, 415, { error: "Expected application/json" });
                }
                t.live.track(res);
                t.agent.handle(req, res, path, signedIn);
            },
        },

        {
            name: "screen watch",
            match: ({ path }) => t.watch.handles(path),
            // Same rule as the rest of our API: a JSON body on every write forces a preflight this server never answers.
            run: ({ req, res, path, method }) => {
                const mutating = method !== "GET" && method !== "HEAD";
                if (mutating && !String(req.headers["content-type"] ?? "").startsWith("application/json")) {
                    return json(res, 415, { error: "Expected application/json" });
                }
                return t.watch.handle(req, res, path);
            },
        },

        {
            name: "session recordings",
            match: ({ path }) => t.recordings.handles(path),
            // A write carries `x-pikvm-recording: 1`, a custom header that forces a preflight this server never answers, and the
            // recordings routes then require a JSON body on it.
            run: ({ req, res, path, method }) => {
                const mutating = method !== "GET" && method !== "HEAD";
                if (mutating && req.headers[RECORDING_HEADER] !== "1") {
                    return json(res, 403, { error: `Expected the ${RECORDING_HEADER}: 1 header` });
                }
                // `/live` may be an event stream: ended when the server in use changes, like the other streams served here.
                if (path === RECORDING_LIVE_PATH) t.live.track(res);
                return t.recordings.handle(req, res, path);
            },
        },

        {
            // Settings -> YouTube uploads. Same rule as the rest of our API: a JSON body on every write forces a preflight this
            // server never answers. The connect callback is a GET, behind the sign-in like everything else here.
            name: "youtube uploads",
            match: ({ path }) => t.youtube.handles(path),
            run: ({ req, res, path, method }) => {
                const mutating = method !== "GET" && method !== "HEAD";
                if (mutating && !String(req.headers["content-type"] ?? "").startsWith("application/json")) {
                    return json(res, 415, { error: "Expected application/json" });
                }
                return t.youtube.handle(req, res, path);
            },
        },

        {
            // Read-only server-sent events: nothing to forge, no body to check.
            name: "shared cursor",
            match: ({ path }) => t.cursor.handles(path),
            run: ({ req, res }) => {
                t.live.track(res);
                t.cursor.handle(req, res);
            },
        },
        {
            // GET only (the handler says 405 otherwise). The stream is a long response, ended when the server in use changes.
            name: "adaptive picture",
            match: ({ path }) => t.adaptive.handles(path),
            run: ({ req, res, path, signedIn }) => {
                t.live.track(res);
                t.adaptive.handle(req, res, path, signedIn);
            },
        },
        {
            name: "our API",
            match: ({ path }) => under(path, "/app/api"),
            run: ({ req, res, method, signedIn }) => {
                // A cross-site page can send a text/plain POST without a preflight,
                // and loopback skips the gate; requiring JSON forces the preflight,
                // which this server never answers. So the API is same-origin only.
                const mutating = method !== "GET" && method !== "HEAD";
                if (mutating && !String(req.headers["content-type"] ?? "").startsWith("application/json")) {
                    return json(res, 415, { error: "Expected application/json" });
                }
                void t.api.handle(req, res, signedIn);
            },
        },

        {
            // The web app's pages. Its router lives in the browser, so each client
            // route answers with the same index.html. Only when the app has been
            // built: without it /app/ is still the console (below).
            name: "web app page",
            match: ({ method, path }) => method === "GET" && isAppPage(path) && t.app.has("index.html"),
            run: ({ res }) => void t.app.serve("index.html", res),
        },
        {
            // The console that predates the app. It stays at /app/legacy/ for the
            // app's KVM tab to frame, and is /app/ itself while there is no app build.
            name: "console page",
            match: ({ method, path }) =>
                method === "GET" && (path === "/app/" || path === "/app/legacy" || path === "/app/legacy/"),
            run: ({ res }) => {
                if (!t.assets.serve(CONSOLE_PAGE, res)) json(res, 404, { error: "Not found" });
            },
        },
        {
            name: "static bundle",
            match: ({ method, path }) => method === "GET" && path.startsWith("/app/"),
            // The app's build (hashed /app/assets/*, icons) first, then the console's
            // files. A missing file is a 404 of ours, not a fall-through to kvmd: the
            // whole of /app belongs to this server.
            run: ({ path, res }) => {
                const file = path.slice("/app/".length);
                if (t.app.serve(file, res) || t.assets.serve(file, res)) return;
                json(res, 404, { error: "Not found" });
            },
        },
        {
            name: "unknown /app path",
            match: ({ path }) => under(path, "/app"),
            run: ({ res }) => json(res, 404, { error: "Not found" }),
        },

        {
            // The only remnant of the old /_agent/ prefix; see legacy-prefix.ts for
            // why it exists and when to delete it.
            name: "retire the old service worker",
            match: ({ method, path }) => method === "GET" && path === "/_agent/sw.js",
            run: ({ res }) => {
                res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
                res.end(RETIRE_WORKER);
            },
        },
        {
            name: "old /_agent/ paths -> /app/",
            match: ({ method, path }) => (method === "GET" || method === "HEAD") && under(path, "/_agent"),
            run: ({ res }) => redirect(res, "/app/"),
        },
        {
            name: "kvmd passthrough",
            match: () => true,
            run: ({ req, res }) => void t.kvmd.handleHttp(req, res),
        },
    ];
}

export interface Router {
    onRequest(req: IncomingMessage, res: ServerResponse): void;
    onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
}

export function createRouter(targets: RouteTargets): Router {
    const routes = createRoutes(targets);

    const dispatch = (req: IncomingMessage, res: ServerResponse, url: URL, signedIn?: SignedIn): void => {
        const hit: Hit = { req, res, url, path: url.pathname, method: req.method ?? "GET", ...(signedIn ? { signedIn } : {}) };
        // The final route matches everything, so there is always one.
        const route = routes.find((r) => r.match(hit))!;
        void Promise.resolve(route.run(hit)).catch((err: unknown) => {
            console.error(`[server] route "${route.name}" failed:`, err);
            if (!res.headersSent) json(res, 500, { error: "Internal error" });
            else res.end();
        });
    };

    /* What an upgrade does once the gate has let it in: not from another site, whatever the gate let through (forwarding
     * rewrites Origin, so this is checked first), then the server while one is connected (its chat socket and the
     * kvmd HID/video/Janus sockets), otherwise chat, otherwise kvmd. An unknown `/app/*` upgrade is refused here; it
     * used to be forwarded to the Pi as a path the Pi has never heard of. */
    const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer, url: URL): void => {
        const path = url.pathname;
        const micSocket = targets.recordings.handlesUpgrade(path);
        if ((path === CHAT_SOCKET || micSocket) && !sameOrigin(req)) {
            socket.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n");
            return;
        }
        if (targets.forward?.handles(path, url)) {
            targets.forward.handleUpgrade(req, socket, head);
            return;
        }
        if (path === CHAT_SOCKET) {
            targets.live.track(socket);
            if (!targets.chat.handleUpgrade(req, socket, head)) {
                socket.end("HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\n\r\n");
            }
            return;
        }
        if (micSocket) {
            targets.live.track(socket);
            targets.recordings.handleUpgrade(req, socket, head, path);
            return;
        }
        if (under(path, "/app")) {
            socket.end("HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n");
            return;
        }
        targets.live.track(socket);
        void targets.kvmd.handleUpgrade(req, socket, head);
    };

    return {
        onRequest(req, res) {
            const url = new URL(req.url ?? "/", "http://localhost");

            // The web host signs people in itself (web-auth/): bearer, Basic and the session cookie are told apart there.
            const webAuth = targets.webAuth;
            if (webAuth) {
                webAuth.judge(req, url.pathname).then(
                    (verdict) => {
                        if (verdict.kind === "login") return redirect(res, webAuth.loginRedirect(url));
                        if (verdict.kind === "deny") {
                            res.setHeader("cache-control", "no-store");
                            // An MCP client learns from this where to sign in.
                            if (verdict.status === 401 && url.pathname === MCP_ENDPOINT) {
                                res.setHeader("www-authenticate", `Bearer resource_metadata="${webAuth.resourceMetadata(req)}"`);
                            }
                            if (verdict.retryAfterSec !== undefined) res.setHeader("retry-after", String(verdict.retryAfterSec));
                            return json(res, verdict.status, { error: verdict.error });
                        }
                        if (verdict.setCookie) res.setHeader("set-cookie", verdict.setCookie);
                        dispatch(req, res, url, verdict.signedIn);
                    },
                    (err: unknown) => {
                        console.error("[server] sign-in check failed:", err);
                        json(res, 500, { error: "Internal error" });
                    },
                );
                return;
            }

            const verdict = gate(req, url.pathname, targets.accessToken());
            if (verdict === "login") return redirect(res, "/app/login");
            if (verdict === "deny") return json(res, 401, { error: "Unauthorized" });
            dispatch(req, res, url);
        },

        /* WebSocket upgrades: the same gate (the session cookie, for the web host), then `upgrade` above. */
        onUpgrade(req, socket, head) {
            const url = new URL(req.url ?? "/", "http://localhost");
            const webAuth = targets.webAuth;
            if (webAuth) {
                webAuth.judge(req, url.pathname).then(
                    (verdict) => (verdict.kind === "allow" ? upgrade(req, socket, head, url) : socket.destroy()),
                    () => socket.destroy(),
                );
                return;
            }
            if (gate(req, url.pathname, targets.accessToken()) !== "allow") {
                socket.destroy();
                return;
            }
            upgrade(req, socket, head, url);
        },
    };
}
