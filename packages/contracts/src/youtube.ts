/**
 * Uploading session recordings to YouTube: the wire types shared by the server (src/server/recordings/youtube) and the
 * Settings page (apps/web/src/settings/pages/youtube.tsx). Plain TypeScript: the routes are answered by hand-written handlers.
 *
 * The person brings their own Google OAuth client (a client ID and secret from Google Cloud, with the YouTube Data API v3
 * switched on) and connects one Google account with it. From then on, while `autoUpload` is on, the HOST uploads each new
 * recording to that account's YouTube channel once its file is ready, one at a time, with Google's resumable upload protocol.
 * Recordings made before uploads were on are uploaded only when the person asks (`POST /upload-all`). The host never deletes a
 * video on YouTube.
 *
 * Two kinds of OAuth client work. A "web" client has its redirect URI registered, so Google sends the browser straight back to
 * this host (`connectMode: "redirect"`). A "desktop" client (Google calls it "installed") only takes loopback addresses: on a host
 * the browser reaches on loopback that is still a straight redirect; on any other host Google sends the browser to a localhost
 * page that does not load, and the person pastes that page's address into Settings (`connectMode: "paste"`, `POST /finish`).
 *
 * Routes (every one under YOUTUBE_PATH; writes need a JSON body, `{}` when there is nothing to send):
 *   GET    /             -> YoutubeView
 *   PATCH  /             JSON YoutubeSettingsPatch                          -> YoutubeView
 *   POST   /connect      -> { url }: Google's consent page; the page sends the browser there
 *   GET    /callback     Google sends the browser back here (`?code=&state=` or `?error=&state=`); answers with a redirect
 *                        to YOUTUBE_SETTINGS_PAGE, and the outcome is in the view (`connectError`)
 *   POST   /finish       JSON { url }: the address Google sent the browser to, in paste mode   -> YoutubeView
 *   POST   /disconnect   revokes the refresh token at Google and forgets the account   -> YoutubeView
 *   POST   /retry        retries every failed upload now                    -> YoutubeView
 *   POST   /upload-all   queues every recording that still has its file and was never queued (`earlier`)   -> YoutubeView
 *
 * The client secret and every token stay on the host: no reply carries them, only `clientSecretSet`. Errors are JSON `{ error }`.
 * Failure modes: apps/web/src/kvm/FAILURE_MODES.md K128 to K139.
 */

export const YOUTUBE_CLIENT_TYPES = ["web", "installed"] as const;
export type YoutubeClientType = (typeof YOUTUBE_CLIENT_TYPES)[number];

export const YOUTUBE_PATH = "/app/api/v1/youtube";
export const YOUTUBE_CALLBACK_PATH = `${YOUTUBE_PATH}/callback`;
/** Where the callback sends the browser back to. */
export const YOUTUBE_SETTINGS_PAGE = "/app/settings/youtube";

/** What Google asks the person to allow: uploading, and reading the channel's name so the page can show where uploads go. */
export const YOUTUBE_SCOPES = ["https://www.googleapis.com/auth/youtube.upload", "https://www.googleapis.com/auth/youtube.readonly"] as const;

export const YOUTUBE_PRIVACY = ["private", "unlisted", "public"] as const;
export type YoutubePrivacy = (typeof YOUTUBE_PRIVACY)[number];

/** The longest client ID or secret the host takes. */
export const MAX_YOUTUBE_CLIENT_FIELD = 512;

/** The YouTube channel the connected account uploads to. */
export interface YoutubeAccount {
    channelId: string;
    channelTitle: string;
    /** ISO time the account was connected. */
    connectedAt: string;
}

/** The recording being uploaded now. */
export interface YoutubeCurrentUpload {
    id: string;
    title: string;
    /** 0..1, or null before the first byte is sent. */
    progress: number | null;
}

/** How many recordings are uploaded, waiting, and failing. */
export interface YoutubeUploadSummary {
    uploaded: number;
    pending: number;
    failed: number;
    current: YoutubeCurrentUpload | null;
    /** The reason of the most recent failure among the recordings that are failing, in a sentence; null when none fails. */
    lastError: string | null;
}

export interface YoutubeView {
    clientId: string | null;
    clientSecretSet: boolean;
    /** What kind of OAuth client it is: "web" (Web application) or "installed" (Desktop app). */
    clientType: YoutubeClientType;
    /** "redirect": Google sends the browser back to this host. "paste": the person pastes the address Google sent them to (`POST /finish`). */
    connectMode: "redirect" | "paste";
    /** The redirect URI to register on the OAuth client; null when this host cannot know one (see `redirectProblem`). */
    redirectUri: string | null;
    /** Why there is no redirect URI, in a sentence; null when there is one. */
    redirectProblem: string | null;
    account: YoutubeAccount | null;
    /** Set when Google withdrew the account's access: connect again. Queued uploads wait for it. */
    accountProblem: string | null;
    /** Why the last connect did not finish, in a sentence; cleared by the next connect. */
    connectError: string | null;
    autoUpload: boolean;
    privacy: YoutubePrivacy;
    /** Recordings that still have their file and were never queued: what `POST /upload-all` would add. */
    earlier: number;
    uploads: YoutubeUploadSummary;
}

export interface YoutubeSettingsPatch {
    /** A new client ID. A different one forgets the connected account. "" forgets the client and the account. */
    clientId?: string;
    /** A new client secret. "" keeps the stored one. */
    clientSecret?: string;
    clientType?: YoutubeClientType;
    autoUpload?: boolean;
    privacy?: YoutubePrivacy;
}

/** A recording's upload as its view shows it. */
export interface RecordingYoutube {
    state: "pending" | "uploading" | "uploaded" | "failed";
    /** The video's id once uploaded. */
    videoId: string | null;
    /** ISO time the upload finished. */
    uploadedAt: string | null;
    /** Why the last try failed, in a sentence; null otherwise. */
    error: string | null;
}

/** The address of an uploaded video. */
export const youtubeVideoUrl = (videoId: string): string => `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
