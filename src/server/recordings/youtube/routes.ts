import type { IncomingMessage, ServerResponse } from "node:http";
import { YOUTUBE_CALLBACK_PATH, YOUTUBE_PATH, YOUTUBE_SETTINGS_PAGE, type YoutubeView } from "@pikvm/contracts/youtube";
import { json } from "../../http";
import { YoutubeRefusal, type YoutubeAccountService } from "./account";
import type { YoutubeUploads } from "./uploads";

/**
 * `/app/api/v1/youtube/*`: Settings -> YouTube uploads, as packages/contracts/src/youtube.ts defines it.
 *
 * The route table has judged the sign-in and required a JSON body on every write before this runs, so a page on another site
 * cannot send one. The callback is a GET a browser makes after Google's consent page: it is behind the same sign-in, and the
 * single-use `state` of the connect this host started is what makes it count.
 */

export interface YoutubeRoutes {
    handles(path: string): boolean;
    handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<void>;
}

const MAX_BODY = 16 * 1024;

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_BODY) throw new YoutubeRefusal("That request is too large.", 413);
        chunks.push(chunk as Buffer);
    }
    try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
        return parsed as Record<string, unknown>;
    } catch {
        throw new YoutubeRefusal("The request body is not a JSON object.", 400);
    }
}

/** The host the browser used: the redirect address is built from it when the host has no public URL. */
const hostOf = (req: IncomingMessage): string | undefined => (typeof req.headers.host === "string" ? req.headers.host : undefined);

export function createYoutubeRoutes(account: YoutubeAccountService, uploads: YoutubeUploads): YoutubeRoutes {
    function view(req: IncomingMessage): YoutubeView {
        const plan = account.redirect(hostOf(req));
        return {
            ...account.state(),
            connectMode: plan.mode,
            redirectUri: plan.uri,
            redirectProblem: plan.problem,
            earlier: uploads.earlier(),
            uploads: uploads.summary(),
        };
    }

    async function route(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
        const method = req.method ?? "GET";
        const rest = path.slice(YOUTUBE_PATH.length);

        if (rest === "") {
            if (method === "GET") return json(res, 200, view(req));
            if (method === "PATCH") {
                account.update(await readJson(req));
                return json(res, 200, view(req));
            }
            return json(res, 405, { error: "GET or PATCH only" });
        }

        if (path === YOUTUBE_CALLBACK_PATH) {
            if (method !== "GET") return json(res, 405, { error: "GET only" });
            await account.finishConnect(new URL(req.url ?? "/", "http://localhost").searchParams);
            res.writeHead(302, { location: YOUTUBE_SETTINGS_PAGE, "cache-control": "no-store" });
            res.end();
            return;
        }

        if (method !== "POST") return json(res, 405, { error: "POST only" });
        const body = await readJson(req);

        if (rest === "/connect") return json(res, 200, { url: account.startConnect(hostOf(req)) });
        if (rest === "/finish") {
            const raw = body["url"];
            if (typeof raw !== "string" || raw.trim() === "") throw new YoutubeRefusal("Paste the address your browser was sent to.", 400);
            let query: URLSearchParams;
            try {
                query = new URL(raw.trim()).searchParams;
            } catch {
                throw new YoutubeRefusal("That is not an address. Copy the whole address from the browser's address bar.", 400);
            }
            if (!query.has("state")) throw new YoutubeRefusal("That address has no answer from Google in it. Copy the whole address from the browser's address bar.", 400);
            await account.finishConnect(query);
            return json(res, 200, view(req));
        }
        if (rest === "/disconnect") {
            await account.disconnect();
            return json(res, 200, view(req));
        }
        if (rest === "/retry") {
            if (!account.usable()) throw new YoutubeRefusal("Connect a YouTube account first.", 409);
            await uploads.retryFailed();
            return json(res, 200, view(req));
        }
        if (rest === "/upload-all") {
            if (!account.usable()) throw new YoutubeRefusal("Connect a YouTube account first.", 409);
            await uploads.queueEarlier();
            return json(res, 200, view(req));
        }
        return json(res, 404, { error: "Not found" });
    }

    return {
        handles: (path) => path === YOUTUBE_PATH || path.startsWith(`${YOUTUBE_PATH}/`),
        async handle(req, res, path) {
            try {
                await route(req, res, path);
            } catch (error) {
                if (error instanceof YoutubeRefusal) return json(res, error.status, { error: error.message });
                console.error("[youtube] route failed:", error instanceof Error ? error.message : String(error));
                json(res, 500, { error: "Internal error" });
            }
        },
    };
}
