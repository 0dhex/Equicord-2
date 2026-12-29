import { definePluginSettings } from "@api/Settings";
import { Devs, EquicordDevs } from "@utils/constants";
import { openExternal, showToast } from "@utils/native";
import definePlugin, { OptionType } from "@utils/types";
import { getContextMessage } from "../viewRaw/messageContext";

interface ConvertedLink {
    app: string;
    original: string;
    uri: string;
}

const URL_RE = /https?:\/\/[^\s<>()]+/gi;

const settings = definePluginSettings({
    spotify: {
        type: OptionType.BOOLEAN,
        default: true,
        description: "Open Spotify links in the Spotify app",
    },
    steam: {
        type: OptionType.BOOLEAN,
        default: true,
        description: "Open Steam links in the Steam app",
    },
    epic: { type: OptionType.BOOLEAN, default: true, description: "Open Epic Games links in the Epic Games Launcher" },
    tidal: { type: OptionType.BOOLEAN, default: true, description: "Open Tidal links in the Tidal app" },
    itunes: { displayName: "iTunes", type: OptionType.BOOLEAN, default: true, description: "Open Apple Music links in the iTunes app" },
    vrcx: { type: OptionType.BOOLEAN, default: true, description: "Open VRChat links in the VRCX app" },
    telegram: { type: OptionType.BOOLEAN, default: true, description: "Open Telegram links in the Telegram app" },
});

function convertToAppUri(rawUrl: string): ConvertedLink | null {
    const cleaned = rawUrl.trim().replace(/[),.;!?]+$/, "");
    let parsed: URL;
    try {
        parsed = new URL(cleaned);
    } catch {
        return null;
    }
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname;

    if (settings.store.spotify && host === "open.spotify.com") {
        const match = path.match(/^\/(?:intl-[a-z-]+\/)?(track|album|playlist|artist|episode|show|user)\/([^/?#]+)/i);
        if (match) return { app: "Spotify", original: cleaned, uri: `spotify:${match[1].toLowerCase()}:${match[2]}` };
    }

    if (settings.store.steam && (host === "store.steampowered.com" || host === "steamcommunity.com" || host === "help.steampowered.com")) {
        return { app: "Steam", original: cleaned, uri: `steam://openurl/${cleaned}` };
    }

    if (settings.store.epic && host === "store.epicgames.com") {
        const match = path.match(/^\/(?:[a-z-]+\/)?(p|bundles)\/([^/?#]+)/i);
        if (match) return { app: "Epic Games", original: cleaned, uri: `com.epicgames.launcher://store/${match[1].toLowerCase()}/${match[2]}` };
    }

    if (settings.store.tidal && (host === "tidal.com" || host === "listen.tidal.com")) {
        const match = path.match(/^\/(?:browse\/)?(track|album|playlist|artist|video|mix)\/([^/?#]+)/i);
        if (match) return { app: "Tidal", original: cleaned, uri: `tidal://${match[1].toLowerCase()}/${match[2]}` };
    }

    if (settings.store.itunes && (host === "music.apple.com" || host === "itunes.apple.com")) {
        return { app: "iTunes", original: cleaned, uri: `itmss://${host}${path}${parsed.search}` };
    }

    if (settings.store.vrcx && (host === "vrchat.com" || host === "www.vrchat.com")) {
        const match = path.match(/^\/home\/(world|user|avatar|group)\/([^/?#]+)/i);
        if (match) return { app: "VRCX", original: cleaned, uri: `vrcx://${match[1].toLowerCase()}/${match[2]}` };
    }

    if (settings.store.telegram && (host === "t.me" || host === "telegram.me")) {
        const domain = path.replace(/^\/+/, "").split("/")[0];
        if (domain && !domain.startsWith("+")) {
            return { app: "Telegram", original: cleaned, uri: `tg://resolve?domain=${encodeURIComponent(domain)}` };
        }
    }

    return null;
}

function extractAppLinks(message: Record<string, any> | undefined): ConvertedLink[] {
    if (!message) return [];
    const candidates: string[] = [];
    if (typeof message.content === "string") {
        candidates.push(...(message.content.match(URL_RE) ?? []));
    }
    if (Array.isArray(message.embeds)) {
        for (const embed of message.embeds) {
            if (typeof embed?.url === "string") candidates.push(embed.url);
        }
    }
    const seen = new Set<string>();
    const out: ConvertedLink[] = [];
    for (const url of candidates) {
        const converted = convertToAppUri(url);
        if (converted && !seen.has(converted.uri)) {
            seen.add(converted.uri);
            out.push(converted);
        }
    }
    return out;
}

function launchLink(link: ConvertedLink): void {
    openExternal?.(link.uri);
    showToast?.(`Opening in ${link.app}...`, "info");
}

definePlugin({
    name: "OpenInApp",
    description: "Open supported Spotify, Steam, Epic, Tidal, iTunes, VRCX, and Telegram links directly in their desktop apps.",
    tags: ["Utility"],
    authors: [Devs.Ven, Devs.surgedevs, EquicordDevs["0dhex"]],
    isVencord: true,
    isModified: true,
    settings,

    messagePopoverButton: {
        icon: "icons/ArrowAngleRightUp.svg",
        render(message) {
            const links = extractAppLinks(message);
            if (!links.length) return null;
            const first = links[0];
            return {
                label: `Open in ${first.app}`,
                icon: "icons/ArrowAngleRightUp.svg",
                onClick() {
                    launchLink(first);
                },
            };
        },
    },

    contextMenus: {
        message(children, context) {
            if (!context.channelId || !context.messageId) return;
            const msg = equicord.stores.message(context.channelId, context.messageId);
            const links = extractAppLinks(msg);
            if (!links.length) {
                children.push([{
                    id: "open-in-app-fetch",
                    label: "Open Link in App",
                    icon: "icons/ArrowAngleRightUp.svg",
                    async onClick() {
                        const loaded = await getContextMessage(context);
                        const found = extractAppLinks(loaded);
                        if (!found.length) {
                            showToast?.("No supported app links found in this message.", "info");
                            return;
                        }
                        launchLink(found[0]);
                    },
                }]);
                return;
            }
            if (links.length === 1) {
                children.push([{
                    id: "open-in-app",
                    label: `Open in ${links[0].app}`,
                    icon: "icons/ArrowAngleRightUp.svg",
                    onClick: () => launchLink(links[0]),
                }]);
                return;
            }
            children.push([{
                id: "open-in-app-multi",
                label: "Open in App",
                icon: "icons/ArrowAngleRightUp.svg",
                children: links.map((link, idx) => ({
                    id: `open-in-app-${idx}`,
                    label: `${link.app} (${link.original.replace(/^https?:\/\//, "").slice(0, 36)})`,
                    onClick: () => launchLink(link),
                })),
            }]);
        },
    },
});
