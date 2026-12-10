/**
 * Settings -> YouTube uploads: the person's own Google OAuth client, the connected Google account, and the switch that
 * uploads each new recording to that account's channel. The host does the uploading (src/server/recordings/youtube);
 * this page only edits the settings and shows how the queue is doing. Failure modes: kvm/FAILURE_MODES.md K128 to K139.
 */

import type { YoutubeClientType, YoutubePrivacy, YoutubeSettingsPatch, YoutubeView } from "@pikvm/contracts/youtube";
import { MAX_YOUTUBE_CLIENT_FIELD } from "@pikvm/contracts/youtube";
import { ConfirmDialog, Button, Notice, Select, SettingRow, SettingsCard, SettingsPage, SettingsSection, Spinner, Switch, TextField } from "@pikvm/chat-web/settings";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ChangeEvent, type FormEvent, useRef, useState } from "react";
import { desktopBridge, isDesktopApp } from "../../host/desktop";
import { connectYoutube, disconnectYoutube, finishYoutube, getYoutube, patchYoutube, retryYoutubeUploads, uploadEarlierRecordings, YoutubeApiError } from "../youtube-api";
import { LoadError } from "./load-error";

const youtubeKey = ["youtube"] as const;
const TITLE = "YouTube uploads";
const DESCRIPTION = "Send new session recordings to YouTube.";

const PRIVACY_OPTIONS: { value: YoutubePrivacy; label: string }[] = [
    { value: "private", label: "Private" },
    { value: "unlisted", label: "Unlisted" },
    { value: "public", label: "Public" },
];

const SETUP_STEPS = [
    "In Google Cloud, create a project and enable the YouTube Data API v3.",
    "Set up the OAuth consent screen. While it is in Testing, add your Google account as a test user. Google then ends the connection after 7 days, so publish it to keep uploads going.",
    "Create an OAuth client ID. For a Web application, add the redirect URI shown below. For a Desktop app, there is nothing to register. Then load the downloaded file here or paste the ID and secret.",
];

const CLIENT_TYPE_OPTIONS: { value: YoutubeClientType; label: string }[] = [
    { value: "web", label: "Web application" },
    { value: "installed", label: "Desktop app" },
];

type Pending = { kind: "client"; patch: YoutubeSettingsPatch } | { kind: "disconnect" } | { kind: "earlier" } | null;

interface LoadedClient {
    clientId: string;
    clientSecret: string;
    clientType: YoutubeClientType;
}

/** Reads the `web` or `installed` object of a client file downloaded from Google Cloud. Null when it is anything else. */
function parseClientFile(text: string): LoadedClient | null {
    let json: unknown;
    try {
        json = JSON.parse(text);
    } catch {
        return null;
    }
    if (typeof json !== "object" || json === null) return null;
    for (const clientType of ["web", "installed"] as const) {
        const entry: unknown = Reflect.get(json, clientType);
        if (typeof entry !== "object" || entry === null) continue;
        const id: unknown = Reflect.get(entry, "client_id");
        const secret: unknown = Reflect.get(entry, "client_secret");
        if (typeof id === "string" && id !== "" && typeof secret === "string" && secret !== "") {
            return { clientId: id, clientSecret: secret, clientType };
        }
    }
    return null;
}

export function YoutubePage() {
    const queryClient = useQueryClient();
    const [connecting, setConnecting] = useState(false);
    const view = useQuery<YoutubeView, YoutubeApiError>({
        queryKey: youtubeKey,
        queryFn: ({ signal }) => getYoutube(signal),
        refetchInterval: (query) => {
            const data = query.state.data;
            return (connecting && !data?.account) || data?.uploads.current ? 5_000 : 15_000;
        },
    });
    const accept = (next: YoutubeView) => queryClient.setQueryData(youtubeKey, next);
    const save = useMutation<YoutubeView, YoutubeApiError, YoutubeSettingsPatch>({ mutationFn: patchYoutube, onSuccess: accept });
    const settings = useMutation<YoutubeView, YoutubeApiError, YoutubeSettingsPatch>({ mutationFn: patchYoutube, onSuccess: accept });
    const disconnect = useMutation<YoutubeView, YoutubeApiError, void>({ mutationFn: disconnectYoutube, onSuccess: accept });
    const finish = useMutation<YoutubeView, YoutubeApiError, string>({
        mutationFn: finishYoutube,
        onSuccess: (next) => {
            accept(next);
            setPasteUrl("");
            setPasting(false);
        },
    });
    const earlier = useMutation<YoutubeView, YoutubeApiError, void>({ mutationFn: uploadEarlierRecordings, onSuccess: accept });
    const retry = useMutation<YoutubeView, YoutubeApiError, void>({ mutationFn: retryYoutubeUploads, onSuccess: accept });
    const connect = useMutation<{ url: string }, YoutubeApiError, void>({
        mutationFn: connectYoutube,
        onSuccess: ({ url }) => {
            const bridge = desktopBridge();
            // Paste mode keeps this page open: Google's last page does not load, and its address is pasted back here.
            const paste = view.data?.connectMode === "paste";
            if (paste) setPasting(true);
            if (isDesktopApp() && bridge) {
                if (!paste) setConnecting(true);
                bridge.openExternal(url).catch(() => setConnecting(false));
                return;
            }
            if (paste) {
                window.open(url, "_blank", "noopener");
                return;
            }
            window.location.assign(url);
        },
    });

    const [clientId, setClientId] = useState<string | undefined>(undefined);
    const [secret, setSecret] = useState("");
    const [clientType, setClientType] = useState<YoutubeClientType | undefined>(undefined);
    const [loaded, setLoaded] = useState("");
    const [fileError, setFileError] = useState("");
    const [pasting, setPasting] = useState(false);
    const [pasteUrl, setPasteUrl] = useState("");
    const [asking, setAsking] = useState<Pending>(null);
    const [copyFailed, setCopyFailed] = useState(false);
    const uri = useRef<HTMLElement>(null);
    const picker = useRef<HTMLInputElement>(null);

    if (view.isError) {
        return (
            <SettingsPage title={TITLE} description={DESCRIPTION}>
                <LoadError message={view.error.message} onRetry={() => void view.refetch()} />
            </SettingsPage>
        );
    }
    const data = view.data;
    if (!data) {
        return (
            <SettingsPage title={TITLE} description={DESCRIPTION}>
                <Spinner />
            </SettingsPage>
        );
    }

    const shownId = clientId ?? data.clientId ?? "";
    const idChanged = shownId.trim() !== (data.clientId ?? "");
    const shownType = clientType ?? data.clientType;
    const typeChanged = shownType !== data.clientType;
    const patch: YoutubeSettingsPatch = {
        ...(idChanged ? { clientId: shownId.trim() } : {}),
        ...(typeChanged ? { clientType: shownType } : {}),
        ...(secret !== "" ? { clientSecret: secret } : {}),
    };
    const dirty = Object.keys(patch).length > 0;

    const send = (next: YoutubeSettingsPatch) =>
        save.mutate(next, {
            onSuccess: () => {
                setClientId(undefined);
                setClientType(undefined);
                setSecret("");
                setLoaded("");
            },
        });

    const submit = (event: FormEvent) => {
        event.preventDefault();
        if (!dirty) return;
        // Only a new client ID forgets the account (its tokens belong to the old client); a new type keeps it.
        if (idChanged && data.account) {
            setAsking({ kind: "client", patch });
            return;
        }
        send(patch);
    };

    const loadFile = async (event: ChangeEvent<HTMLInputElement>) => {
        const input = event.currentTarget;
        const file = input.files?.[0];
        input.value = "";
        if (!file) return;
        setLoaded("");
        setFileError("");
        const found = parseClientFile(await file.text().catch(() => ""));
        if (!found) {
            setFileError("This is not a Google OAuth client file.");
            return;
        }
        setClientId(found.clientId);
        setSecret(found.clientSecret);
        setClientType(found.clientType);
        setLoaded(file.name);
    };

    const copy = async () => {
        setCopyFailed(false);
        try {
            await navigator.clipboard.writeText(data.redirectUri ?? "");
        } catch {
            setCopyFailed(true);
            const node = uri.current;
            if (node) {
                const range = document.createRange();
                range.selectNodeContents(node);
                const selection = window.getSelection();
                selection?.removeAllRanges();
                selection?.addRange(range);
            }
        }
    };

    const canConnect = data.clientId !== null && data.clientSecretSet && data.redirectUri !== null;
    const connected = data.account !== null;
    const { uploads } = data;
    const counts = `${uploads.uploaded} uploaded, ${uploads.pending} waiting, ${uploads.failed} failed`;
    const percent = uploads.current?.progress == null ? "" : ` (${Math.round(uploads.current.progress * 100)}%)`;

    return (
        <SettingsPage title={TITLE} description={DESCRIPTION}>
            <SettingsSection
                title="Google account"
                description="Recordings go to the YouTube channel of the Google account you connect, using your own OAuth client from Google Cloud."
            >
                <SettingsCard>
                    {data.clientId === null ? (
                        <div className="px-4 py-3">
                            <ol className="m-0 list-decimal ps-5 text-sm text-secondary">
                                {SETUP_STEPS.map((step) => (
                                    <li key={step} className="py-0.5">
                                        {step}
                                    </li>
                                ))}
                            </ol>
                        </div>
                    ) : null}
                    {data.clientId === null || shownType === "web" ? (
                    <SettingRow
                        label="Redirect URI"
                        description="Add this to the OAuth client's authorised redirect URIs."
                        stack
                        control={
                            data.redirectUri === null ? (
                                <Notice tone="warning">{data.redirectProblem ?? "This host cannot work out a redirect URI."}</Notice>
                            ) : (
                                <div className="flex w-full flex-wrap items-start gap-2">
                                    <code ref={uri} className="min-w-0 flex-1 select-all font-mono text-sm whitespace-pre-wrap break-all">
                                        {data.redirectUri}
                                    </code>
                                    <Button type="button" onClick={() => void copy()}>
                                        Copy
                                    </Button>
                                    {copyFailed ? <span className="w-full text-sm text-tertiary">Could not copy. The address is selected: copy it yourself.</span> : null}
                                </div>
                            )
                        }
                    />
                    ) : null}
                    <form onSubmit={submit} className="contents">
                        <SettingRow
                            label="Load the client file"
                            description="The JSON file you download from Google Cloud. It is read in this browser and fills the fields below."
                            control={
                                <>
                                    <input
                                        ref={picker}
                                        type="file"
                                        accept="application/json,.json"
                                        aria-label="Load the client file"
                                        className="sr-only"
                                        tabIndex={-1}
                                        disabled={save.isPending}
                                        onChange={(event) => void loadFile(event)}
                                    />
                                    <Button type="button" disabled={save.isPending} onClick={() => picker.current?.click()}>
                                        Choose file
                                    </Button>
                                </>
                            }
                        />
                        {loaded ? <Notice tone="success">Loaded from {loaded}. Press Save.</Notice> : null}
                        {fileError ? <Notice tone="danger">{fileError}</Notice> : null}
                        <SettingRow
                            label="Client type"
                            description="The type you chose when you created the OAuth client."
                            control={
                                <Select
                                    label="Client type"
                                    value={shownType}
                                    options={CLIENT_TYPE_OPTIONS}
                                    disabled={save.isPending}
                                    onChange={setClientType}
                                />
                            }
                        />
                        <SettingRow
                            label="Client ID"
                            stack
                            control={
                                <TextField
                                    label="Client ID"
                                    mono
                                    value={shownId}
                                    maxLength={MAX_YOUTUBE_CLIENT_FIELD}
                                    disabled={save.isPending}
                                    onChange={setClientId}
                                />
                            }
                        />
                        <SettingRow
                            label="Client secret"
                            description={data.clientSecretSet ? "A secret is stored. Leave this empty to keep it." : "The secret is stored on the host and never shown again."}
                            stack
                            control={
                                <TextField
                                    label="Client secret"
                                    type="password"
                                    autoComplete="new-password"
                                    mono
                                    value={secret}
                                    maxLength={MAX_YOUTUBE_CLIENT_FIELD}
                                    placeholder={data.clientSecretSet ? "A secret is stored. Type to replace it." : ""}
                                    disabled={save.isPending}
                                    onChange={setSecret}
                                />
                            }
                        />
                        {save.error ? (
                            <div className="px-4 pb-2">
                                <Notice tone="danger">Could not save: {save.error.message}</Notice>
                            </div>
                        ) : null}
                        <div className="flex justify-end px-4 pt-2 pb-4">
                            <Button type="submit" variant="primary" busy={save.isPending} disabled={!dirty}>
                                Save
                            </Button>
                        </div>
                    </form>
                    {data.account ? (
                        <SettingRow
                            label="Connected"
                            description={data.account.channelTitle}
                            control={
                                <Button type="button" busy={disconnect.isPending} onClick={() => setAsking({ kind: "disconnect" })}>
                                    Disconnect
                                </Button>
                            }
                        />
                    ) : (
                        <SettingRow
                            label="Not connected"
                            description={canConnect ? "Google asks you to allow uploads to your channel." : "Save a client ID and secret first."}
                            control={
                                <Button type="button" variant="primary" busy={connect.isPending} disabled={!canConnect || dirty} onClick={() => connect.mutate()}>
                                    Connect Google account
                                </Button>
                            }
                        />
                    )}
                </SettingsCard>
                {pasting && !data.account && data.connectMode === "paste" ? (
                    <SettingsCard>
                        <form
                            className="contents"
                            onSubmit={(event) => {
                                event.preventDefault();
                                if (pasteUrl.trim() !== "") finish.mutate(pasteUrl.trim());
                            }}
                        >
                            <SettingRow
                                label="Address from the browser"
                                description="Google then sends your browser to a localhost page that does not load. Copy that page's full address and paste it here."
                                stack
                                control={
                                    <TextField label="Address from the browser" mono value={pasteUrl} disabled={finish.isPending} onChange={setPasteUrl} />
                                }
                            />
                            {finish.error ? (
                                <div className="px-4 pb-2">
                                    <Notice tone="danger">{finish.error.message}</Notice>
                                </div>
                            ) : null}
                            <div className="flex justify-end px-4 pt-2 pb-4">
                                <Button type="submit" variant="primary" busy={finish.isPending} disabled={pasteUrl.trim() === ""}>
                                    Finish connecting
                                </Button>
                            </div>
                        </form>
                    </SettingsCard>
                ) : null}
                {connecting && !data.account ? <Notice tone="neutral">Finish in your browser. This page updates when Google sends you back.</Notice> : null}
                {data.accountProblem ? <Notice tone="warning">{data.accountProblem}</Notice> : null}
                {data.connectError ? <Notice tone="danger">{data.connectError}</Notice> : null}
                {connect.error ? <Notice tone="danger">Could not connect: {connect.error.message}</Notice> : null}
                {disconnect.error ? <Notice tone="danger">Could not disconnect: {disconnect.error.message}</Notice> : null}
            </SettingsSection>

            <SettingsSection title="Uploads">
                <SettingsCard>
                    <SettingRow
                        id="youtube-auto"
                        label="Upload new recordings automatically"
                        description="Only recordings that finish after this is on are uploaded, one at a time."
                        status={settings.isPending ? { state: "saving" } : { state: "idle" }}
                        control={
                            <Switch
                                label="Upload new recordings automatically"
                                checked={data.autoUpload}
                                disabled={!connected || settings.isPending}
                                onChange={(next) => settings.mutate({ autoUpload: next })}
                            />
                        }
                    />
                    <SettingRow
                        id="youtube-privacy"
                        label="Visibility"
                        description="Google keeps uploads private when your Google Cloud project is not verified, whatever you pick here."
                        control={
                            <Select
                                label="Visibility"
                                value={data.privacy}
                                options={PRIVACY_OPTIONS}
                                disabled={!connected || settings.isPending}
                                onChange={(next) => settings.mutate({ privacy: next })}
                            />
                        }
                    />
                    {connected && data.earlier > 0 ? (
                        <SettingRow
                            label="Earlier recordings"
                            description={`${data.earlier} ${data.earlier === 1 ? "recording" : "recordings"} made before uploads were on ${data.earlier === 1 ? "is" : "are"} still on the host.`}
                            control={
                                <Button type="button" busy={earlier.isPending} onClick={() => setAsking({ kind: "earlier" })}>
                                    {`Upload ${data.earlier} earlier ${data.earlier === 1 ? "recording" : "recordings"}`}
                                </Button>
                            }
                        />
                    ) : null}
                    <SettingRow
                        label="Status"
                        description={
                            <>
                                <span>{counts}</span>
                                {uploads.current ? (
                                    <span className="block">
                                        Uploading {uploads.current.title}
                                        {percent}
                                    </span>
                                ) : null}
                                {uploads.failed > 0 && uploads.lastError ? <span className="block text-tertiary">{uploads.lastError}</span> : null}
                            </>
                        }
                        control={
                            uploads.failed > 0 ? (
                                <Button type="button" busy={retry.isPending} disabled={!connected} onClick={() => retry.mutate()}>
                                    Retry failed uploads
                                </Button>
                            ) : undefined
                        }
                    />
                </SettingsCard>
                {settings.error ? <Notice tone="danger">Could not save: {settings.error.message}</Notice> : null}
                {earlier.error ? <Notice tone="danger">Could not upload: {earlier.error.message}</Notice> : null}
                {retry.error ? <Notice tone="danger">Could not retry: {retry.error.message}</Notice> : null}
            </SettingsSection>

            <ConfirmDialog
                open={asking !== null}
                onOpenChange={(open) => {
                    if (!open) setAsking(null);
                }}
                title={asking?.kind === "disconnect" ? "Disconnect this account?" : asking?.kind === "earlier" ? "Upload earlier recordings?" : "Change the client?"}
                description={
                    asking?.kind === "disconnect"
                        ? "Uploads stop until you connect again. Videos already on YouTube stay."
                        : asking?.kind === "earlier"
                          ? "They are uploaded one at a time with the visibility above. This can take a while and uses your YouTube quota."
                          : `Changing the client disconnects ${data.account?.channelTitle ?? "the account"}.`
                }
                confirmLabel={asking?.kind === "disconnect" ? "Disconnect" : asking?.kind === "earlier" ? "Upload them" : "Change client"}
                danger={asking?.kind !== "earlier"}
                onConfirm={() => {
                    const ask = asking;
                    setAsking(null);
                    if (ask?.kind === "disconnect") disconnect.mutate();
                    else if (ask?.kind === "earlier") earlier.mutate();
                    else if (ask) send(ask.patch);
                }}
            />
        </SettingsPage>
    );
}
