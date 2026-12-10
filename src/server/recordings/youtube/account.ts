import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
    MAX_YOUTUBE_CLIENT_FIELD,
    YOUTUBE_CALLBACK_PATH,
    YOUTUBE_CLIENT_TYPES,
    YOUTUBE_PRIVACY,
    YOUTUBE_SCOPES,
    type YoutubeAccount,
    type YoutubeClientType,
    type YoutubePrivacy,
    type YoutubeSettingsPatch,
} from "@pikvm/contracts/youtube";
import { createGoogleClient, GoogleError, type GoogleClient } from "./google";

/**
 * The Google side of the YouTube uploads that is kept on disk: the person's OAuth client, the connected account and the upload
 * settings, and the connect flow (authorization code + PKCE S256 + state).
 *
 *   <dataDir>/youtube.json               client ID and type, the account's channel, autoUpload, privacy, the last problems
 *   <dataDir>/youtube-credentials.json   the client secret and the refresh token (0600, written atomically)
 *
 * The access token lives in memory only and is refreshed when it is about to expire. Nothing here ever puts the secret or a
 * token into a view, a log line or an error.
 */

export class YoutubeRefusal extends Error {
    constructor(
        message: string,
        readonly status: number,
    ) {
        super(message);
        this.name = "YoutubeRefusal";
    }
}

/** The access token cannot be had: no account, or Google withdrew it. Uploads wait; no attempt is counted. */
export class AccountUnavailable extends Error {
    constructor(message: string) {
        super(message);
        this.name = "AccountUnavailable";
    }
}

interface StoredAccount {
    channelId: string;
    channelTitle: string;
    connectedAt: number;
}

interface Config {
    clientId: string | null;
    clientType: YoutubeClientType;
    autoUpload: boolean;
    privacy: YoutubePrivacy;
    account: StoredAccount | null;
    accountProblem: string | null;
    connectError: string | null;
}

interface Credentials {
    clientSecret?: string;
    refreshToken?: string;
}

interface Pending {
    state: string;
    verifier: string;
    redirectUri: string;
    expiresAt: number;
}

/** How long a started connect may take to come back. */
const CONNECT_TTL_MS = 10 * 60_000;
/** Refresh the access token this long before Google says it expires. */
const EXPIRY_MARGIN_MS = 60_000;
/** Where Google sends the browser for a desktop client on a host the browser cannot reach on loopback (paste mode). */
export const PASTE_REDIRECT_URI = "http://localhost/";

const DEFAULTS: Config = { clientId: null, clientType: "web", autoUpload: false, privacy: "private", account: null, accountProblem: null, connectError: null };

const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;
const CLIENT_ID = /^[A-Za-z0-9._-]+\.apps\.googleusercontent\.com$/;

export interface RedirectPlan {
    uri: string | null;
    mode: "redirect" | "paste";
    problem: string | null;
}

/**
 * Where Google should send the browser after consent, for this client type and this request's host. A web client goes to
 * PIKVM_PUBLIC_URL, else to the host the browser used when that is loopback. A desktop client takes loopback only: the host
 * itself when the browser reaches it on loopback, else a localhost page whose address the person pastes back.
 */
export function redirectFor(type: YoutubeClientType, publicOrigin: string | undefined, host: string | undefined): RedirectPlan {
    const loopback = host !== undefined && LOOPBACK_HOST.test(host);
    if (type === "installed") {
        if (loopback) return { uri: `http://${host}${YOUTUBE_CALLBACK_PATH}`, mode: "redirect", problem: null };
        return { uri: PASTE_REDIRECT_URI, mode: "paste", problem: null };
    }
    if (publicOrigin) return { uri: `${publicOrigin}${YOUTUBE_CALLBACK_PATH}`, mode: "redirect", problem: null };
    if (loopback) return { uri: `http://${host}${YOUTUBE_CALLBACK_PATH}`, mode: "redirect", problem: null };
    return {
        uri: null,
        mode: "redirect",
        problem: "This host does not know its public address. Set PIKVM_PUBLIC_URL to the https address people open it at, or use a Desktop app client.",
    };
}

function readJsonFile(path: string): Record<string, unknown> {
    try {
        const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
        return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    } catch {
        return {};
    }
}

/** Temporary file in the same folder, then a rename, so a crash leaves the old file or the new one. */
function writeAtomic(path: string, text: string): void {
    const dir = dirname(path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, text, { mode: 0o600 });
    // writeFileSync's mode is masked by the umask and ignored for an existing file.
    chmodSync(temp, 0o600);
    renameSync(temp, path);
}

function readConfig(path: string): Config {
    const c = readJsonFile(path);
    const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
    const a = typeof c["account"] === "object" && c["account"] !== null ? (c["account"] as Record<string, unknown>) : null;
    const account =
        a && typeof a["channelId"] === "string" && typeof a["channelTitle"] === "string" && typeof a["connectedAt"] === "number"
            ? { channelId: a["channelId"], channelTitle: a["channelTitle"], connectedAt: a["connectedAt"] }
            : null;
    return {
        clientId: str(c["clientId"]),
        clientType: YOUTUBE_CLIENT_TYPES.find((t) => t === c["clientType"]) ?? DEFAULTS.clientType,
        autoUpload: c["autoUpload"] === true,
        privacy: YOUTUBE_PRIVACY.find((p) => p === c["privacy"]) ?? DEFAULTS.privacy,
        account,
        accountProblem: str(c["accountProblem"]),
        connectError: str(c["connectError"]),
    };
}

export interface YoutubeAccountOptions {
    dataDir: string;
    /** PIKVM_PUBLIC_URL's origin, when the host has one. */
    publicOrigin?: string;
    google?: GoogleClient;
    log?: (line: string) => void;
    now?: () => number;
}

export interface YoutubeAccountState {
    clientId: string | null;
    clientSecretSet: boolean;
    clientType: YoutubeClientType;
    account: YoutubeAccount | null;
    accountProblem: string | null;
    connectError: string | null;
    autoUpload: boolean;
    privacy: YoutubePrivacy;
}

export interface YoutubeAccountService {
    readonly google: GoogleClient;
    state(): YoutubeAccountState;
    /** The redirect plan for a request that came in on `host`. */
    redirect(host: string | undefined): RedirectPlan;
    update(patch: unknown): void;
    /** Starts a connect: Google's consent page for the browser to open. */
    startConnect(host: string | undefined): string;
    /** Finishes a connect from the query Google sent the browser back with. Never throws: the outcome is in `state()`. */
    finishConnect(query: URLSearchParams): Promise<void>;
    disconnect(): Promise<void>;
    /** Whether uploads may run now: an account is connected and Google has not withdrawn it. */
    usable(): boolean;
    /** A current access token. Throws AccountUnavailable when there is no usable account. */
    accessToken(): Promise<string>;
    /** The access token was refused: the next `accessToken()` refreshes it. */
    invalidateAccessToken(): void;
    /** Told after every change of the settings or the account. */
    onChange(listener: () => void): () => void;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function createYoutubeAccount(options: YoutubeAccountOptions): YoutubeAccountService {
    const configPath = join(options.dataDir, "youtube.json");
    const credentialsPath = join(options.dataDir, "youtube-credentials.json");
    const google = options.google ?? createGoogleClient();
    const log = options.log ?? ((line: string) => console.log(line));
    const now = options.now ?? Date.now;
    let config = readConfig(configPath);
    const stored = readJsonFile(credentialsPath);
    let credentials: Credentials = {
        ...(typeof stored["clientSecret"] === "string" ? { clientSecret: stored["clientSecret"] } : {}),
        ...(typeof stored["refreshToken"] === "string" ? { refreshToken: stored["refreshToken"] } : {}),
    };
    let access: { token: string; expiresAt: number } | null = null;
    let refreshing: Promise<string> | null = null;
    let pending: Pending | null = null;
    const listeners = new Set<() => void>();

    function save(): void {
        writeAtomic(configPath, JSON.stringify({ version: 1, ...config }, null, 2) + "\n");
        writeAtomic(credentialsPath, JSON.stringify(credentials));
        for (const listener of listeners) listener();
    }

    /** Forgets the connected account here (the caller revokes at Google first when it should). */
    function forgetAccount(): void {
        config = { ...config, account: null, accountProblem: null };
        const { refreshToken: _dropped, ...rest } = credentials;
        credentials = rest;
        access = null;
    }

    function field(value: unknown, name: string): string {
        if (typeof value !== "string") throw new YoutubeRefusal(`${name} must be text.`, 400);
        const trimmed = value.trim();
        if (trimmed.length > MAX_YOUTUBE_CLIENT_FIELD) throw new YoutubeRefusal(`${name} is at most ${MAX_YOUTUBE_CLIENT_FIELD} characters.`, 400);
        return trimmed;
    }

    async function refresh(): Promise<string> {
        if (!config.clientId || !credentials.clientSecret || !credentials.refreshToken || !config.account) {
            throw new AccountUnavailable("No YouTube account is connected.");
        }
        try {
            const grant = await google.refresh({ clientId: config.clientId, clientSecret: credentials.clientSecret, refreshToken: credentials.refreshToken });
            access = { token: grant.accessToken, expiresAt: grant.expiresAt };
            return grant.accessToken;
        } catch (error) {
            if (error instanceof GoogleError && error.kind === "grant") {
                config = {
                    ...config,
                    accountProblem:
                        "Google no longer lets this host upload to the account. Connect it again. If this happens every week, publish the OAuth consent screen: in Testing, Google ends the connection after 7 days.",
                };
                access = null;
                save();
                log(`[youtube] the account's access was withdrawn: ${error.message}`);
                throw new AccountUnavailable(config.accountProblem!);
            }
            throw error;
        }
    }

    return {
        google,

        state() {
            return {
                clientId: config.clientId,
                clientSecretSet: Boolean(credentials.clientSecret),
                clientType: config.clientType,
                account: config.account
                    ? { channelId: config.account.channelId, channelTitle: config.account.channelTitle, connectedAt: new Date(config.account.connectedAt).toISOString() }
                    : null,
                accountProblem: config.accountProblem,
                connectError: config.connectError,
                autoUpload: config.autoUpload,
                privacy: config.privacy,
            };
        },

        redirect: (host) => redirectFor(config.clientType, options.publicOrigin, host),

        update(raw) {
            if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new YoutubeRefusal("The request body is not a JSON object.", 400);
            const patch = raw as Record<keyof YoutubeSettingsPatch, unknown>;
            const next = { ...config };
            let forget = false;
            if (patch.clientId !== undefined) {
                const id = field(patch.clientId, "clientId");
                if (id !== "" && !CLIENT_ID.test(id)) throw new YoutubeRefusal("That is not a Google OAuth client ID: it ends in .apps.googleusercontent.com.", 400);
                if (id !== (config.clientId ?? "")) forget = true;
                next.clientId = id === "" ? null : id;
            }
            if (patch.clientType !== undefined) {
                const type = YOUTUBE_CLIENT_TYPES.find((t) => t === patch.clientType);
                if (!type) throw new YoutubeRefusal(`clientType must be one of ${YOUTUBE_CLIENT_TYPES.join(", ")}.`, 400);
                next.clientType = type;
            }
            let secret: string | null = null;
            if (patch.clientSecret !== undefined) {
                const value = field(patch.clientSecret, "clientSecret");
                if (value !== "") secret = value;
            }
            if (patch.autoUpload !== undefined) {
                if (typeof patch.autoUpload !== "boolean") throw new YoutubeRefusal("autoUpload must be true or false.", 400);
                next.autoUpload = patch.autoUpload;
            }
            if (patch.privacy !== undefined) {
                const privacy = YOUTUBE_PRIVACY.find((p) => p === patch.privacy);
                if (!privacy) throw new YoutubeRefusal(`privacy must be one of ${YOUTUBE_PRIVACY.join(", ")}.`, 400);
                next.privacy = privacy;
            }
            config = next;
            if (next.clientId === null) {
                const { clientSecret: _dropped, ...rest } = credentials;
                credentials = rest;
            }
            if (secret !== null && next.clientId !== null) credentials = { ...credentials, clientSecret: secret };
            if (forget) {
                // The tokens belong to the old client; they are not revoked with the new one.
                forgetAccount();
                pending = null;
            }
            save();
        },

        startConnect(host) {
            const clientId = config.clientId;
            if (!clientId || !credentials.clientSecret) throw new YoutubeRefusal("Save the client ID and secret first.", 409);
            const plan = redirectFor(config.clientType, options.publicOrigin, host);
            if (!plan.uri) throw new YoutubeRefusal(plan.problem ?? "This host has no redirect address.", 409);
            const verifier = randomBytes(32).toString("base64url");
            const state = randomBytes(16).toString("hex");
            pending = { state, verifier, redirectUri: plan.uri, expiresAt: now() + CONNECT_TTL_MS };
            config = { ...config, connectError: null };
            save();
            return google.authUrl({
                clientId,
                redirectUri: plan.uri,
                scopes: YOUTUBE_SCOPES,
                state,
                challenge: createHash("sha256").update(verifier).digest("base64url"),
            });
        },

        async finishConnect(query) {
            const fail = (reason: string): void => {
                config = { ...config, connectError: reason };
                save();
                log(`[youtube] connect failed: ${reason}`);
            };
            const flow = pending;
            const state = query.get("state");
            if (!flow || state === null || state !== flow.state) return fail("That connect is not the one this host started. Press Connect again.");
            // Used once, whatever happens next.
            pending = null;
            if (flow.expiresAt < now()) return fail("That connect took longer than 10 minutes. Press Connect again.");
            const denied = query.get("error");
            if (denied !== null) return fail(denied === "access_denied" ? "Google was not allowed to connect the account." : `Google stopped the connect (${denied.slice(0, 60)}).`);
            const code = query.get("code");
            if (!code || !config.clientId || !credentials.clientSecret) return fail("Google sent no code back. Press Connect again.");
            try {
                const grant = await google.exchangeCode({ clientId: config.clientId, clientSecret: credentials.clientSecret, code, verifier: flow.verifier, redirectUri: flow.redirectUri });
                if (!grant.scopes.includes(YOUTUBE_SCOPES[0])) return fail("Google did not give permission to upload videos. Connect again and leave that permission ticked.");
                if (!grant.refreshToken) return fail("Google gave no refresh token. Remove this app's access in your Google account settings, then connect again.");
                const channel = await google.myChannel(grant.accessToken);
                if (!channel) return fail("This Google account has no YouTube channel. Create one, then connect again.");
                credentials = { ...credentials, refreshToken: grant.refreshToken };
                access = { token: grant.accessToken, expiresAt: grant.expiresAt };
                config = { ...config, account: { channelId: channel.id, channelTitle: channel.title, connectedAt: now() }, accountProblem: null, connectError: null };
                save();
                log(`[youtube] connected to the channel ${channel.id}`);
            } catch (error) {
                fail(`The connect could not be finished: ${messageOf(error)}`);
            }
        },

        async disconnect() {
            const token = credentials.refreshToken;
            if (token) {
                await google.revoke(token).catch((error: unknown) => log(`[youtube] the refresh token could not be revoked at Google: ${messageOf(error)}`));
            }
            forgetAccount();
            save();
            log("[youtube] the account was disconnected");
        },

        usable: () => config.account !== null && config.accountProblem === null && Boolean(credentials.refreshToken),

        async accessToken() {
            if (access && access.expiresAt - EXPIRY_MARGIN_MS > now()) return access.token;
            // One refresh at a time: concurrent callers share it.
            refreshing ??= refresh().finally(() => {
                refreshing = null;
            });
            return refreshing;
        },

        invalidateAccessToken() {
            access = null;
        },

        onChange(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
    };
}
