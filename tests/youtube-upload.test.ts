/**
 * YouTube uploads end to end on real sockets: the host's `/app/api/v1/youtube` routes, a real recording store on disk, and a fake
 * Google (OAuth token endpoint with PKCE, channels.list, the resumable upload protocol) on a loopback port.
 *
 * What it proves (apps/web/src/kvm/FAILURE_MODES.md K128 to K139): the client secret and tokens never come back in a reply; a
 * connect checks `state` once and trades the code with the PKCE verifier; an upload cut off half way resumes from the byte Google
 * holds; a refresh Google refuses marks the account for connecting again without counting an attempt; a session Google forgot
 * starts again from the first byte.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RecordingStore } from "../src/server/recordings/store";
import { limitsFromEnv } from "../src/server/recordings/limits";
import { createYoutubeAccount, redirectFor } from "../src/server/recordings/youtube/account";
import { createGoogleClient } from "../src/server/recordings/youtube/google";
import { createYoutubeRoutes } from "../src/server/recordings/youtube/routes";
import { createYoutubeUploads } from "../src/server/recordings/youtube/uploads";

const CLIENT_ID = "1234-test.apps.googleusercontent.com";
const SECRET = "GOCSPX-test-secret-canary";
const REFRESH = "refresh-token-canary";

interface FakeGoogle {
    origin: string;
    challenge: string | null;
    redirectUri: string | null;
    /** Bytes the upload session holds. */
    received: Buffer;
    expected: number;
    /** Cut the next upload PUT off after this many bytes. */
    cutAfter: number | null;
    /** The token endpoint refuses refreshes with invalid_grant. */
    refuseRefresh: boolean;
    /** The session is forgotten: status queries answer 404. */
    forgetSession: boolean;
    metadata: unknown;
    refreshes: number;
    revoked: string[];
    close(): Promise<void>;
}

async function body(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
}

async function fakeGoogle(): Promise<FakeGoogle> {
    let accessToken = "access-1";
    const fake = {
        challenge: null as string | null,
        redirectUri: null as string | null,
        received: Buffer.alloc(0),
        expected: 0,
        cutAfter: null as number | null,
        refuseRefresh: false,
        forgetSession: false,
        metadata: null as unknown,
        refreshes: 0,
        revoked: [] as string[],
    };
    const send = (res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(value));
    };
    const server: Server = createServer(async (req, res) => {
        const url = new URL(req.url ?? "/", "http://fake");
        const authorised = req.headers.authorization === `Bearer ${accessToken}`;
        if (url.pathname === "/token") {
            const form = new URLSearchParams((await body(req)).toString());
            if (form.get("client_id") !== CLIENT_ID || form.get("client_secret") !== SECRET) return send(res, 401, { error: "invalid_client" });
            if (form.get("grant_type") === "authorization_code") {
                const verifier = form.get("code_verifier") ?? "";
                const ok = form.get("code") === "good-code" && createHash("sha256").update(verifier).digest("base64url") === fake.challenge && form.get("redirect_uri") === fake.redirectUri;
                if (!ok) return send(res, 400, { error: "invalid_grant", error_description: "Bad code or verifier." });
                return send(res, 200, { access_token: accessToken, expires_in: 3600, refresh_token: REFRESH, scope: "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly" });
            }
            if (form.get("grant_type") === "refresh_token") {
                if (fake.refuseRefresh || form.get("refresh_token") !== REFRESH) return send(res, 400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
                fake.refreshes += 1;
                accessToken = `access-${fake.refreshes + 1}`;
                return send(res, 200, { access_token: accessToken, expires_in: 3600 });
            }
            return send(res, 400, { error: "unsupported_grant_type" });
        }
        if (url.pathname === "/revoke") {
            fake.revoked.push(new URLSearchParams((await body(req)).toString()).get("token") ?? "");
            return send(res, 200, {});
        }
        if (!authorised) return send(res, 401, { error: { code: 401, message: "Invalid Credentials", errors: [{ reason: "authError" }] } });
        if (url.pathname === "/youtube/v3/channels") return send(res, 200, { items: [{ id: "UC-test", snippet: { title: "Test channel" } }] });
        if (url.pathname === "/upload/youtube/v3/videos" && req.method === "POST") {
            fake.metadata = JSON.parse((await body(req)).toString());
            fake.expected = Number(req.headers["x-upload-content-length"]);
            fake.received = Buffer.alloc(0);
            return send(res, 200, {}, { location: `${origin}/upload/youtube/v3/videos?upload_id=session-1` });
        }
        if (url.pathname === "/upload/youtube/v3/videos" && req.method === "PUT") {
            if (url.searchParams.get("upload_id") !== "session-1") return send(res, 404, { error: { code: 404, message: "Not found" } });
            const range = String(req.headers["content-range"] ?? "");
            if (range.startsWith("bytes */")) {
                if (fake.forgetSession) return send(res, 404, { error: { code: 404, message: "Session gone" } });
                if (fake.received.length === fake.expected) return send(res, 201, { id: "video-1" });
                res.writeHead(308, fake.received.length > 0 ? { range: `bytes=0-${fake.received.length - 1}` } : {});
                return res.end();
            }
            const start = range === "" ? 0 : Number(/^bytes (\d+)-/.exec(range)?.[1]);
            assert.equal(start, fake.received.length, "a resume starts at the byte the session holds");
            const cut = fake.cutAfter;
            fake.cutAfter = null;
            for await (const chunk of req) {
                fake.received = Buffer.concat([fake.received, chunk as Buffer]);
                if (cut !== null && fake.received.length >= cut) {
                    fake.received = fake.received.subarray(0, cut);
                    req.socket.destroy();
                    return;
                }
            }
            if (fake.received.length === fake.expected) return send(res, 201, { id: "video-1", snippet: { channelId: "UC-test" } });
            res.writeHead(308, { range: `bytes=0-${fake.received.length - 1}` });
            return res.end();
        }
        send(res, 404, { error: { code: 404, message: "Unknown fake path" } });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return Object.assign(fake, {
        origin,
        close: () => {
            server.closeAllConnections();
            return new Promise<void>((done) => server.close(() => done()));
        },
    });
}

async function setup() {
    const google = await fakeGoogle();
    const dataDir = mkdtempSync(join(tmpdir(), "pikvm-youtube-test-"));
    const logs: string[] = [];
    const log = (line: string) => logs.push(line);
    let clock = Date.now();
    const store = new RecordingStore({ dataDir, limits: limitsFromEnv({}), log });
    await store.load();
    const client = createGoogleClient({
        auth: `${google.origin}/auth`,
        token: `${google.origin}/token`,
        revoke: `${google.origin}/revoke`,
        api: `${google.origin}/youtube/v3`,
        upload: `${google.origin}/upload/youtube/v3/videos`,
    });
    const account = createYoutubeAccount({ dataDir, google: client, log, now: () => clock });
    const uploads = createYoutubeUploads({ store, account, log, now: () => clock, pumpEveryMs: 3_600_000 });
    const routes = createYoutubeRoutes(account, uploads);
    const host = createServer((req, res) => void routes.handle(req, res, new URL(req.url ?? "/", "http://x").pathname));
    await new Promise<void>((done) => host.listen(0, "127.0.0.1", done));
    const base = `http://127.0.0.1:${(host.address() as AddressInfo).port}/app/api/v1/youtube`;
    const replies: string[] = [];
    const call = async (path: string, init: { method?: string; body?: unknown } = {}) => {
        const res = await fetch(`${base}${path}`, {
            method: init.method ?? "GET",
            redirect: "manual",
            ...(init.body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(init.body) } : {}),
        });
        const text = await res.text();
        replies.push(text);
        return { status: res.status, headers: res.headers, json: text === "" ? undefined : (JSON.parse(text) as Record<string, any>) };
    };
    /** A finished host recording with a file of `size` bytes. */
    const recording = async (size: number) => {
        const view = await store.createHost({ startedAt: new Date(clock).toISOString(), target: null, title: "Weekly sync <draft>", mic: false, transcribe: false });
        const file = Buffer.alloc(size);
        for (let i = 0; i < size; i += 1) file[i] = (i * 31) % 251;
        writeFileSync(store.outputPath(view.id), file);
        await store.measureFile(view.id);
        await store.update(view.id, { status: "ready", endedAt: clock, durationMs: 180_000 });
        return { id: view.id, file };
    };
    /** Saves the client and connects the account through the routes, as the Settings page and Google's redirect would. */
    const connect = async () => {
        const saved = await call("", { method: "PATCH", body: { clientId: CLIENT_ID, clientSecret: SECRET, clientType: "web" } });
        assert.equal(saved.status, 200);
        assert.equal(saved.json?.clientSecretSet, true);
        const started = await call("/connect", { method: "POST", body: {} });
        assert.equal(started.status, 200);
        const consent = new URL(started.json?.url);
        assert.equal(consent.searchParams.get("code_challenge_method"), "S256");
        assert.equal(consent.searchParams.get("access_type"), "offline");
        google.challenge = consent.searchParams.get("code_challenge");
        google.redirectUri = consent.searchParams.get("redirect_uri");
        assert.match(google.redirectUri ?? "", /^http:\/\/127\.0\.0\.1:\d+\/app\/api\/v1\/youtube\/callback$/);
        const back = await call(`/callback?code=good-code&state=${consent.searchParams.get("state")}`);
        assert.equal(back.status, 302);
        assert.equal(back.headers.get("location"), "/app/settings/youtube");
        return consent.searchParams.get("state")!;
    };
    return {
        google,
        store,
        uploads,
        call,
        connect,
        recording,
        logs,
        replies,
        advance: (ms: number) => {
            clock += ms;
        },
        teardown: async () => {
            await uploads.stop();
            host.closeAllConnections();
            await new Promise<void>((done) => host.close(() => done()));
            await google.close();
            rmSync(dataDir, { recursive: true, force: true });
        },
    };
}

test("youtube: connect with PKCE, upload an earlier recording, resume a cut-off upload, keep secrets out of replies", async () => {
    const t = await setup();
    try {
        const { id, file } = await t.recording(300_000);
        const state = await t.connect();
        let view = (await t.call("")).json!;
        assert.equal(view.account?.channelTitle, "Test channel");
        assert.equal(view.connectError, null);
        assert.equal(view.earlier, 1, "a recording made before the connect is not queued on its own");

        // The same state again is refused: a connect is used once.
        await t.call(`/callback?code=good-code&state=${state}`);
        view = (await t.call("")).json!;
        assert.match(view.connectError, /not the one this host started/);
        assert.equal(view.account?.channelTitle, "Test channel", "a refused callback leaves the connected account alone");

        // Upload it, cut off after 100 000 bytes.
        t.google.cutAfter = 100_000;
        view = (await t.call("/upload-all", { method: "POST", body: {} })).json!;
        await t.uploads.pump();
        assert.equal(t.store.youtubeOf(id)?.state, "failed");
        assert.ok(t.store.youtubeOf(id)?.sessionUrl, "the session address is kept for the resume");
        assert.equal(t.google.received.length, 100_000);
        const meta = t.google.metadata as { snippet: { title: string }; status: { privacyStatus: string; selfDeclaredMadeForKids: boolean } };
        assert.equal(meta.snippet.title, "Weekly sync draft", "YouTube refuses < and > in a title");
        assert.equal(meta.status.privacyStatus, "private");
        assert.equal(meta.status.selfDeclaredMadeForKids, false);

        // Not due yet: nothing is sent.
        await t.uploads.pump();
        assert.equal(t.google.received.length, 100_000);
        // Due: it asks Google what it holds and sends the rest.
        t.advance(61_000);
        await t.uploads.pump();
        assert.equal(t.store.youtubeOf(id)?.state, "uploaded");
        assert.equal(t.store.youtubeOf(id)?.videoId, "video-1");
        assert.equal(t.store.youtubeOf(id)?.sessionUrl, null);
        assert.ok(t.google.received.equals(file), "Google holds exactly the recording's bytes");
        view = (await t.call("")).json!;
        assert.equal(view.uploads.uploaded, 1);
        assert.equal(view.earlier, 0);
        assert.equal(t.store.view(id).youtube?.videoId, "video-1");

        for (const reply of t.replies) {
            assert.ok(!reply.includes(SECRET) && !reply.includes(REFRESH) && !reply.includes("access-"), "no reply carries a secret or token");
            assert.ok(!reply.includes("upload_id"), "no reply carries the upload session address");
        }
        for (const line of t.logs) assert.ok(!line.includes(SECRET) && !line.includes(REFRESH), "no log line carries a secret or token");
    } finally {
        await t.teardown();
    }
});

test("youtube: a refused refresh marks the account for connecting again and counts no attempt; a forgotten session starts over", async () => {
    const t = await setup();
    try {
        const { id } = await t.recording(50_000);
        await t.connect();
        await t.call("", { method: "PATCH", body: { autoUpload: true } });

        // The access token expires and Google refuses the refresh.
        t.advance(2 * 3_600_000);
        t.google.refuseRefresh = true;
        await t.call("/upload-all", { method: "POST", body: {} });
        await t.uploads.pump();
        assert.equal(t.store.youtubeOf(id)?.state, "pending", "the upload waits");
        assert.equal(t.store.youtubeOf(id)?.attempts, 0, "no attempt is counted against it");
        let view = (await t.call("")).json!;
        assert.match(view.accountProblem, /Connect it again/);

        // Connected again: the waiting upload goes. A session Google forgot is started again from the first byte.
        t.google.refuseRefresh = false;
        await t.connect();
        await t.uploads.pump();
        assert.equal(t.store.youtubeOf(id)?.state, "uploaded");

        const second = await t.recording(40_000);
        t.google.cutAfter = 10_000;
        t.uploads.consider(second.id);
        await t.uploads.pump();
        assert.equal(t.store.youtubeOf(second.id)?.state, "failed");
        t.google.forgetSession = true;
        t.advance(61_000);
        // The status query is refused (404), so the host opens a new session and sends the whole file from the first byte.
        await t.uploads.pump();
        assert.equal(t.store.youtubeOf(second.id)?.state, "uploaded");
        assert.ok(t.google.received.equals(second.file));
        assert.ok(t.logs.some((line) => line.includes("forgot the upload session")));

        // Disconnect revokes the refresh token at Google and forgets the account.
        view = (await t.call("/disconnect", { method: "POST", body: {} })).json!;
        assert.equal(view.account, null);
        assert.deepEqual(t.google.revoked, [REFRESH]);
        assert.equal(view.clientSecretSet, true, "the client stays, so connecting again is one click");
    } finally {
        await t.teardown();
    }
});

test("youtube: a desktop client gets a straight redirect on loopback and a paste-back address on a named host", async () => {
    assert.deepEqual(redirectFor("installed", "https://kvm.example.com", "kvm.example.com"), { uri: "http://localhost/", mode: "paste", problem: null });
    assert.equal(redirectFor("web", "https://kvm.example.com", "kvm.example.com").uri, "https://kvm.example.com/app/api/v1/youtube/callback");
    assert.equal(redirectFor("web", undefined, "kvm.example.com").uri, null, "a web client on a host with no public address cannot connect");
    const t = await setup();
    try {
        await t.call("", { method: "PATCH", body: { clientId: CLIENT_ID, clientSecret: SECRET, clientType: "installed" } });
        const started = await t.call("/connect", { method: "POST", body: {} });
        const consent = new URL(started.json?.url);
        // Reached on 127.0.0.1, a desktop client still gets a straight redirect to this host.
        assert.match(consent.searchParams.get("redirect_uri") ?? "", /^http:\/\/127\.0\.0\.1:\d+\/app\/api\/v1\/youtube\/callback$/);
        t.google.challenge = consent.searchParams.get("code_challenge");
        t.google.redirectUri = consent.searchParams.get("redirect_uri");
        const pasted = await t.call("/finish", { method: "POST", body: { url: `${t.google.redirectUri}?state=${consent.searchParams.get("state")}&code=good-code&scope=x` } });
        assert.equal(pasted.status, 200);
        assert.equal(pasted.json?.account?.channelTitle, "Test channel");
        const junk = await t.call("/finish", { method: "POST", body: { url: "not an address" } });
        assert.equal(junk.status, 400);
    } finally {
        await t.teardown();
    }
});
