/** The Settings pages: one component each, listed once with their group and icon. */

import type { ComponentType } from "react";
import {
    type Icon,
    Bell,
    Brain,
    CloudArrowUp,
    Cursor,
    Eye,
    Info,
    Key,
    Keyboard,
    Lightning,
    Robot,
    Link,
    CircleHalf,
    SpeakerHigh,
    User,
} from "@pikvm/icons";
import { AboutPage } from "./pages/about";
import { AccountPage } from "./pages/account";
import { McpPage } from "./pages/mcp";
import { AudioPage } from "./pages/audio";
import { ConnectionPage } from "./pages/connection";
import { DisplayPage } from "./pages/display";
import { KeyboardPage } from "./pages/keyboard";
import { NotificationsPage } from "./pages/notifications";
import { YoutubePage } from "./pages/youtube";
import { MacrosPage } from "./pages/macros";
import { audioDevicesSupported } from "./pages/audio-devices";
import { AgentPage, ModelsPage, ProvidersPage } from "./chat-pages";

export type PageId =
    | "connection"
    | "notifications"
    | "keyboard"
    | "macros"
    | "providers"
    | "models"
    | "agent"
    | "mcp"
    | "display"
    | "audio"
    | "youtube"
    | "account"
    | "about";

export interface SettingsPageDef {
    readonly id: PageId;
    readonly title: string;
    readonly icon: Icon;
    readonly component: ComponentType;
    /** Omit the page when this says it cannot work here. */
    readonly available?: () => boolean;
}

export interface SettingsGroupDef {
    readonly title: string;
    readonly pages: ReadonlyArray<SettingsPageDef>;
}

export const SETTINGS_GROUPS: ReadonlyArray<SettingsGroupDef> = [
    {
        title: "Target",
        pages: [
            { id: "connection", title: "Connection", icon: Link, component: ConnectionPage },
            { id: "notifications", title: "Notifications", icon: Bell, component: NotificationsPage },
        ],
    },
    {
        title: "Input",
        pages: [
            { id: "keyboard", title: "Keyboard and mouse", icon: Keyboard, component: KeyboardPage },
            { id: "macros", title: "Macros", icon: Lightning, component: MacrosPage },
        ],
    },
    {
        title: "Agent",
        pages: [
            { id: "providers", title: "Model providers", icon: Key, component: ProvidersPage },
            { id: "models", title: "Models", icon: Brain, component: ModelsPage },
            { id: "agent", title: "Agent", icon: Robot, component: AgentPage },
            { id: "mcp", title: "MCP server", icon: Link, component: McpPage },
        ],
    },
    {
        title: "App",
        pages: [
            { id: "display", title: "Display", icon: CircleHalf, component: DisplayPage },
            {
                id: "audio",
                title: "Audio",
                icon: SpeakerHigh,
                component: AudioPage,
                available: audioDevicesSupported,
            },
            { id: "youtube", title: "YouTube uploads", icon: CloudArrowUp, component: YoutubePage },
            // The Account page is added by the list itself when the host signs users in; see SettingsList.
            { id: "about", title: "About", icon: Info, component: AboutPage },
        ],
    },
];

/** Shown only when the host signs users in, so it is not part of the static table. */
export const ACCOUNT_PAGE: SettingsPageDef = {
    id: "account",
    title: "Account",
    icon: User,
    component: AccountPage,
};

export function findPage(id: string): SettingsPageDef | undefined {
    return [...SETTINGS_GROUPS.flatMap((group) => group.pages), ACCOUNT_PAGE].find((page) => page.id === id);
}
