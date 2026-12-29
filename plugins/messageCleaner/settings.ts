import { definePluginSettings } from "@api/Settings";
import { OptionType } from "@utils/types";

let onToolbarChange: ((enabled: boolean) => void) | null = null;

export function setToolbarSettingListener(fn: ((enabled: boolean) => void) | null): void {
    onToolbarChange = fn;
}

export const settings = definePluginSettings({
    defaultStrategy: {
        type: OptionType.SELECT,
        description: "How messages are discovered before deletion.",
        options: [
            { label: "Smart Search (Fastest, falls back to history scan)", value: "smart", default: true },
            { label: "Direct History Scan (Reads every page in order)", value: "history" },
        ] as const,
    },
    skipPinnedByDefault: {
        type: OptionType.BOOLEAN,
        description: "Skip pinned messages by default when opening the cleaner.",
        default: true,
    },
    showToolbarButton: {
        type: OptionType.BOOLEAN,
        description: "Show a message cleaner button in the channel toolbar.",
        default: true,
        onChange(value: boolean) {
            onToolbarChange?.(value);
        },
    },
    adaptiveSpeed: {
        type: OptionType.BOOLEAN,
        description: "Adapt pacing from Discord's rate-limit headers for faster safe sweeps.",
        default: true,
    },
    notifyInBackground: {
        type: OptionType.BOOLEAN,
        description: "Show a notification when a background clean finishes.",
        default: true,
    },
    deleteDelayMs: {
        type: OptionType.SLIDER,
        description: "Base delay in milliseconds between deleted messages to stay gentle on Discord rate limits.",
        markers: [600, 900, 1200, 1600, 2200, 3000],
        default: 1000,
        stickToMarkers: false,
    },
    searchDelayMs: {
        type: OptionType.SLIDER,
        description: "Base delay in milliseconds between fetched search or history pages.",
        markers: [400, 750, 1000, 1500, 2000],
        default: 750,
        stickToMarkers: false,
    },
});
