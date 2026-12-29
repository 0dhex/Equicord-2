import { definePluginSettings } from "@api/Settings";
import { OptionType } from "@utils/types";
import type { ExecMode, PacingId } from "./types";

export interface PrivateData {
    rateLimit?: Record<string, number>;
    suspended?: Record<string, number>;
    resume?: Record<string, { ts: number; ids: string[]; auto: string[]; }>;
}

let listener: ((key: string) => void) | null = null;

export function onSettingChange(fn: ((key: string) => void) | null): void {
    listener = fn;
}

const tap = (key: string) => () => {
    listener?.(key);
};

export const settings = definePluginSettings({
    autoStart: {
        description: "Automatically enroll in the next eligible quest when a lane opens.",
        type: OptionType.BOOLEAN,
        default: true,
        onChange: tap("autoStart"),
    },
    autoComplete: {
        description: "Complete accepted quests quietly in the background.",
        type: OptionType.BOOLEAN,
        default: true,
        onChange: tap("autoComplete"),
    },
    autoClaim: {
        description: "Automatically claim rewards right after a quest finishes (skips cleanly if captcha is required).",
        type: OptionType.BOOLEAN,
        default: true,
    },
    executionMode: {
        description: "Choose between smart dual lane (1 video + 1 game), solo one by one, or full parallel.",
        type: OptionType.SELECT,
        options: [
            { label: "Smart Human (1 video + 1 game, staggered)", value: "smart", default: true },
            { label: "Solo (one quest at a time)", value: "sequential" },
            { label: "Parallel (all at once, higher risk)", value: "parallel" },
        ] satisfies { label: string; value: ExecMode; default?: boolean; }[],
        onChange: tap("executionMode"),
    },
    pacingProfile: {
        description: "Pick how conservatively or quickly quests run.",
        type: OptionType.SELECT,
        options: [
            { label: "Stealth (most human-like, chill default)", value: "stealth", default: true },
            { label: "Balanced (human-like and faster)", value: "balanced" },
            { label: "Fast (short pauses, higher risk)", value: "fast" },
        ] satisfies { label: string; value: PacingId; default?: boolean; }[],
        onChange: tap("pacingProfile"),
    },
    autoFetchQuests: {
        description: "Check quietly for newly dropped quests in the background.",
        type: OptionType.BOOLEAN,
        default: true,
        onChange: tap("autoFetchQuests"),
    },
    resumeInterruptedQuests: {
        description: "Pick up unfinished quests within one hour after restarting Discord.",
        type: OptionType.BOOLEAN,
        default: true,
        onChange: tap("resumeInterruptedQuests"),
    },
    showNotifications: {
        description: "Show notifications and toasts when quests start, finish, or pause.",
        type: OptionType.BOOLEAN,
        default: true,
    },
    revokeActivityOAuth: {
        description: "Clean up temporary activity OAuth grants after a natural delay.",
        type: OptionType.BOOLEAN,
        default: true,
    },
    completeVideoQuestsQuicker: {
        description: "Speed up video quests inside Discord's safe time window (higher risk).",
        type: OptionType.BOOLEAN,
        default: false,
    },
    makeMobileVideoQuestsDesktopCompatible: {
        description: "Complete mobile video quests automatically from desktop just like regular video quests.",
        type: OptionType.BOOLEAN,
        default: true,
        onChange: tap("mobile"),
    },
    allowDesktopV2Fallback: {
        description: "Try desktop V2 heartbeats when no safer route exists (may stall or flag).",
        type: OptionType.BOOLEAN,
        default: false,
        onChange: tap("v2"),
    },
    allowUnlinkedConsoleFallback: {
        description: "Run PlayStation and Xbox console quests from desktop even without a linked console account.",
        type: OptionType.BOOLEAN,
        default: true,
        onChange: tap("console"),
    },
    debugMode: {
        description: "Print extra runner traces to the Equicord log.",
        type: OptionType.BOOLEAN,
        default: false,
    },
}).withPrivateSettings<PrivateData>();
