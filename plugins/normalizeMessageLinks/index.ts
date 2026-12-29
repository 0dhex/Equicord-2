import { ChannelStore } from "@api/Stores";
import { copyToClipboard } from "@utils/clipboard";
import { Devs, EquicordDevs } from "@utils/constants";
import { showToast } from "@utils/native";
import definePlugin from "@utils/types";

const DISCORD_LINK_RE = /https?:\/\/(?:canary\.|ptb\.)(discord(?:app)?\.com\/channels\/(?:\d+|@me)\/\d+(?:\/\d+)?)/gi;

function normalizeLinks(text: string): string {
    return text.replace(DISCORD_LINK_RE, "https://$1");
}

definePlugin({
    name: "NormalizeMessageLinks",
    description: "Strip canary/ptb subdomains from Discord message links.",
    authors: [Devs.bb010g, EquicordDevs["0dhex"]],
    tags: ["Chat"],

    onBeforeMessageSend(_channelId, message) {
        if (message.content) {
            message.content = normalizeLinks(message.content);
        }
    },

    onBeforeMessageEdit(_channelId, _messageId, message) {
        if (message.content) {
            message.content = normalizeLinks(message.content);
        }
    },

    contextMenus: {
        message(children, context) {
            if (!context.channelId || !context.messageId) return;
            const guildId = context.guildId ?? ChannelStore.getChannel(context.channelId)?.guild_id ?? "@me";
            const normalized = `https://discord.com/channels/${guildId}/${context.channelId}/${context.messageId}`;
            children.push([{
                id: "copy-normalized-message-link",
                label: "Copy Normalized Message Link",
                icon: "icons/Link.svg",
                onClick() {
                    if (copyToClipboard?.(normalized)) {
                        showToast?.("Copied normalized message link.", "success");
                    }
                },
            }]);
        },
    },
});
