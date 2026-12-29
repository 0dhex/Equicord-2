import { addContextMenuItem } from "@api/ContextMenu";
import { addChannelToolbarButton } from "@api/HeaderBar";
import { ChannelStore, GuildStore, SelectedChannelStore } from "@api/Stores";
import { EquicordDevs } from "@utils/constants";
import { showToast } from "@utils/native";
import definePlugin from "@utils/types";
import {
    abortAllCleanJobs,
    findDmChannelForUser,
    isCategoryChannel,
    isForumLikeChannel,
    isThreadChannel,
    resolveChannelTarget,
    resolveGuildTarget,
} from "./cleaner";
import { formatTargetSubtitle, getActiveJobs, stopAllJobs } from "./manager";
import { closeCleanerModal, openCleanerModal } from "./modal";
import { setToolbarSettingListener, settings } from "./settings";
import type { CleanChannel, CleanGuild } from "./types";

const cleanups: Array<() => void> = [];
let removeToolbarBtn: (() => void) | null = null;

function resolveTargetChannel(channelId?: string): CleanChannel | null {
    const selectedId = SelectedChannelStore.getChannelId();
    const selectedChannel = selectedId ? (ChannelStore.getChannel(selectedId) as CleanChannel | undefined) : undefined;
    const channel = channelId ? (ChannelStore.getChannel(channelId) as CleanChannel | undefined) : selectedChannel;
    if (!channel) return null;

    if (isForumLikeChannel(channel) && selectedChannel && isThreadChannel(selectedChannel) && selectedChannel.parent_id === channel.id) {
        return selectedChannel;
    }
    if (isCategoryChannel(channel) || isForumLikeChannel(channel)) {
        return null;
    }
    return channel;
}

function openForCurrentChannel(preferJobsIfActive = true): void {
    const selectedId = SelectedChannelStore.getChannelId();
    const channel = selectedId ? (ChannelStore.getChannel(selectedId) as CleanChannel | undefined) : undefined;
    const target = channel && !isCategoryChannel(channel) && !isForumLikeChannel(channel)
        ? resolveChannelTarget(channel)
        : undefined;

    if (preferJobsIfActive && getActiveJobs().length > 0) {
        openCleanerModal(target, "jobs");
        return;
    }
    if (!target) {
        showToast?.("Select a chat channel, DM, or thread to clean.", "critical");
        return;
    }
    openCleanerModal(target, "setup");
}

function syncToolbarButton(enabled: boolean): void {
    removeToolbarBtn?.();
    removeToolbarBtn = null;
    if (!enabled) return;

    removeToolbarBtn = addChannelToolbarButton(
        "message-cleaner-toolbar",
        () => {
            if (!settings.store.showToolbarButton) return null;
            const channelId = SelectedChannelStore.getChannelId();
            const active = getActiveJobs();
            if (!channelId && active.length === 0) return null;

            const first = active[0];
            const tooltip = first
                ? `Cleaning ${formatTargetSubtitle(first.target)} (${first.progress.deleted.toLocaleString()} deleted) - Click to view`
                : "Clean My Messages";

            return {
                icon: "icons/Trash.svg",
                label: active.length > 0 ? `Cleaning (${first.progress.deleted})` : "Clean My Messages",
                tooltip,
                active: active.length > 0,
                color: active.length > 0 ? (first.isPaused ? "default" : "brand") : "default",
                onClick() {
                    openForCurrentChannel(true);
                },
            };
        },
        9,
    );
}

definePlugin({
    name: "MessageCleaner",
    description: "Delete your own messages from any DM, group chat, channel, thread, or entire server with adaptive pacing and background execution.",
    authors: [EquicordDevs["0dhex"]],
    tags: ["Chat", "Privacy", "Utility"],

    settings,

    toolboxActions() {
        const active = getActiveJobs();
        const actions: Record<string, () => void> = {
            "Clean My Messages in Current Channel": () => openForCurrentChannel(false),
        };
        if (active.length > 0) {
            actions[`View Active Clean Jobs (${active.length})`] = () => openCleanerModal(undefined, "jobs");
            actions["Stop All Clean Jobs"] = () => {
                stopAllJobs();
                showToast?.("Stopped all active Message Cleaner jobs.", "info");
            };
        }
        return actions;
    },

    start() {
        setToolbarSettingListener(syncToolbarButton);
        syncToolbarButton(Boolean(settings.store.showToolbarButton));

        const channelItem = {
            id: "vc-msg-cleaner-channel",
            label: "Clean My Messages",
            icon: "icons/Trash.svg",
            danger: true,
            separatorBefore: true,
            render(context: Equicord.ContextMenuContext) {
                return resolveTargetChannel(context.channelId) ? {} : null;
            },
            onClick(event: Equicord.UiClickEvent) {
                const target = resolveTargetChannel(event.channelId);
                if (target) openCleanerModal(resolveChannelTarget(target), "setup");
            },
        };

        cleanups.push(
            addContextMenuItem("channel-context", channelItem),
            addContextMenuItem("thread-context", channelItem),
            addContextMenuItem("gdm-context", channelItem),
            addContextMenuItem("user-context", {
                id: "vc-msg-cleaner-user",
                label: "Clean My Messages",
                icon: "icons/Trash.svg",
                danger: true,
                separatorBefore: true,
                render(context: Equicord.ContextMenuContext) {
                    const ch = context.channelId ? (ChannelStore.getChannel(context.channelId) as CleanChannel | undefined) : undefined;
                    if (ch && !ch.guild_id) return {};
                    if (context.userId && findDmChannelForUser(context.userId)) return {};
                    return null;
                },
                onClick(event: Equicord.UiClickEvent) {
                    const ch = event.channelId ? (ChannelStore.getChannel(event.channelId) as CleanChannel | undefined) : undefined;
                    const dm = (ch && !ch.guild_id ? ch : null)
                        ?? (event.userId ? findDmChannelForUser(event.userId) : null);
                    if (dm) openCleanerModal(resolveChannelTarget(dm), "setup");
                },
            }),
            addContextMenuItem("guild-context", {
                id: "vc-msg-cleaner-guild",
                label: "Clean My Messages in Server",
                icon: "icons/Trash.svg",
                danger: true,
                separatorBefore: true,
                render(context: Equicord.ContextMenuContext) {
                    return context.guildId && GuildStore.getGuild(context.guildId) ? {} : null;
                },
                onClick(event: Equicord.UiClickEvent) {
                    const guild = event.guildId ? (GuildStore.getGuild(event.guildId) as CleanGuild | undefined) : undefined;
                    if (guild) openCleanerModal(resolveGuildTarget(guild), "setup");
                },
            }),
        );
    },

    stop() {
        setToolbarSettingListener(null);
        removeToolbarBtn?.();
        removeToolbarBtn = null;
        while (cleanups.length) cleanups.pop()?.();
        closeCleanerModal();
        stopAllJobs();
        abortAllCleanJobs();
    },
});
