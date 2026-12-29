import { ChannelStore, PresenceStore, SelectedChannelStore, UserStore, VoiceStateStore } from "@api/Stores";
import { log } from "@utils/Logger";
import { settings } from "./settings";
import type {
    CancelToken,
    Dist,
    Env,
    ErrInfo,
    Kind,
    Lane,
    PacingId,
    Pick,
    Quest,
    QuestProgressEntry,
    QuestTask,
    QuestTaskType,
    QuestUserStatus,
} from "./types";

export const VIDEO_MAX_FUTURE = 7.5;
const URGENT_EXPIRY_MS = 36 * 3_600_000;

const VALID_TASKS = new Set<QuestTaskType>([
    "WATCH_VIDEO",
    "WATCH_VIDEO_ON_MOBILE",
    "PLAY_ACTIVITY",
    "ACHIEVEMENT_IN_ACTIVITY",
    "PLAY_ON_PLAYSTATION",
    "PLAY_ON_XBOX",
    "PLAY_ON_DESKTOP",
    "PLAY_ON_DESKTOP_V2",
    "STREAM_ON_DESKTOP",
    "ACHIEVEMENT_IN_GAME",
]);

export type PacingKey =
    | "warmup"
    | "stagger"
    | "batchStagger"
    | "browse"
    | "laneOffset"
    | "react"
    | "parEnroll"
    | "parJitter"
    | "vidWarm"
    | "vidTick"
    | "microPause"
    | "beat"
    | "dwell"
    | "preSubmit"
    | "revoke";

export const PACING: Record<PacingId, Record<PacingKey, Dist>> = {
    stealth: {
        warmup: [32e3, 0.34, 16e3, 58e3],
        stagger: [68e3, 0.4, 34e3, 140e3],
        batchStagger: [18e3, 0.36, 9e3, 36e3],
        browse: [4600, 0.32, 2400, 8800],
        laneOffset: [7400, 0.34, 4200, 14e3],
        react: [5400, 0.3, 3000, 10500],
        parEnroll: [9500, 0.32, 5500, 17e3],
        parJitter: [4800, 0.35, 2200, 9500],
        vidWarm: [2300, 0.28, 1400, 4200],
        vidTick: [7.6, 0.16, 6.1, 10.2],
        microPause: [2200, 0.28, 1300, 3600],
        beat: [59800, 0.018, 58200, 61800],
        dwell: [36e3, 0.28, 22e3, 56e3],
        preSubmit: [4600, 0.3, 2400, 8200],
        revoke: [24e3, 0.32, 14e3, 42e3],
    },
    balanced: {
        warmup: [14e3, 0.3, 8e3, 24e3],
        stagger: [24e3, 0.36, 12e3, 45e3],
        batchStagger: [9500, 0.32, 5000, 18e3],
        browse: [2600, 0.3, 1400, 5000],
        laneOffset: [3800, 0.32, 2000, 7200],
        react: [3400, 0.28, 1800, 6400],
        parEnroll: [5600, 0.3, 3200, 10e3],
        parJitter: [2800, 0.32, 1400, 5600],
        vidWarm: [1600, 0.25, 900, 2800],
        vidTick: [7.3, 0.14, 6.0, 9.2],
        microPause: [1800, 0.25, 1100, 2900],
        beat: [59400, 0.016, 58000, 61200],
        dwell: [18e3, 0.26, 11e3, 28e3],
        preSubmit: [2800, 0.26, 1600, 5000],
        revoke: [9500, 0.28, 5500, 16e3],
    },
    fast: {
        warmup: [3000, 0.28, 1600, 5800],
        stagger: [6500, 0.32, 3400, 12e3],
        batchStagger: [3600, 0.3, 1900, 6800],
        browse: [1300, 0.28, 700, 2500],
        laneOffset: [1900, 0.28, 1000, 3500],
        react: [1500, 0.25, 800, 2800],
        parEnroll: [3000, 0.26, 1800, 5400],
        parJitter: [1800, 0.3, 800, 3600],
        vidWarm: [800, 0.22, 450, 1400],
        vidTick: [6.9, 0.12, 5.9, 8.4],
        microPause: [1200, 0.22, 700, 1900],
        beat: [58900, 0.014, 57500, 60500],
        dwell: [7800, 0.24, 4800, 12e3],
        preSubmit: [1300, 0.22, 750, 2300],
        revoke: [3200, 0.25, 1800, 5500],
    },
};

export const clamp = (x: number, a: number, b: number) => (x < a ? a : x > b ? b : x);
export const round = (x: number, n = 6) => Number(x.toFixed(n));
export const gauss = () => Math.sqrt(-2 * Math.log(Math.max(1e-12, Math.random()))) * Math.cos(2 * Math.PI * Math.random());
export const logn = ([m, s, a, b]: Dist) => clamp(m * Math.exp(s * gauss()), a, b);
export const ms = (d: Dist) => Math.round(logn(d));
export const sec = (d: Dist) => round(logn(d), 4);
export const smooth = (t: number) => {
    const u = clamp(t, 0, 1);
    return u * u * (3 - 2 * u);
};
export const backoff = (k: number) => Math.round(Math.min(30e3, 2400 * 2 ** Math.max(0, k - 1)) * logn([1, 0.18, 0.75, 1.35]));

export function clock(s: number): string {
    const n = Math.max(0, Math.floor(s));
    const h = Math.floor(n / 3600);
    const m = Math.floor((n % 3600) / 60);
    const rem = n % 60;
    if (h > 0) return `${h}h ${m}m`;
    return m > 0 ? `${m}m ${rem}s` : `${rem}s`;
}

export function formatExpiry(expiresMs: number, nowMs = Date.now()): string {
    if (!Number.isFinite(expiresMs)) return "";
    const diff = expiresMs - nowMs;
    if (diff <= 0) return "Expired";
    const hours = Math.floor(diff / 3_600_000);
    if (hours < 1) return `Ends in ${Math.max(1, Math.ceil(diff / 60_000))}m`;
    if (hours < 48) return `Ends in ${hours}h`;
    return `Ends in ${Math.floor(hours / 24)}d`;
}

export function riskMeta(risk: 0 | 1 | 2): { label: string; color: string; bg: string; } {
    if (risk === 0) return { label: "Safe", color: "#ffffff", bg: "#23a55a" };
    if (risk === 1) return { label: "Standard", color: "#ffffff", bg: "#5865f2" };
    return { label: "Opt-in", color: "#111214", bg: "#f0b232" };
}

export const laneOf = (k: Kind): Lane => (k === "watch" ? "video" : "play");
export const pacing = () => PACING[(settings.plain.pacingProfile as PacingId) ?? "stealth"] ?? PACING.stealth;

export function isSnowflake(v: unknown): v is string {
    if (typeof v !== "string" || !/^[1-9]\d{0,19}$/.test(v)) return false;
    try {
        return BigInt(v) <= 0xffffffffffffffffn;
    } catch {
        return false;
    }
}

export function randomUuidV4(): string {
    const hex = "0123456789abcdef";
    let out = "";
    for (let i = 0; i < 36; i++) {
        if (i === 8 || i === 13 || i === 18 || i === 23) {
            out += "-";
        } else if (i === 14) {
            out += "4";
        } else if (i === 19) {
            out += hex[(Math.floor(Math.random() * 16) & 0x3) | 0x8];
        } else {
            out += hex[Math.floor(Math.random() * 16)];
        }
    }
    return out;
}

/** Keeps quick video reports inside Discord's server maxFuture tolerance (~10s past real elapsed). */
export function videoSafeCeiling(enrolledMs: number, raw: number, nowMs = Date.now()): number {
    if (!Number.isFinite(enrolledMs)) return raw;
    return round(clamp((nowMs - enrolledMs) / 1000 + VIDEO_MAX_FUTURE, 0, raw));
}

export function sleep(t: number, token?: CancelToken): Promise<void> {
    return new Promise<void>((res, rej) => {
        if (token?.aborted) {
            rej(new Error("aborted"));
            return;
        }
        if (t <= 0) {
            res();
            return;
        }
        const h = setTimeout(() => {
            unsub?.();
            res();
        }, t);
        const unsub = token?.onAbort(() => {
            clearTimeout(h);
            rej(new Error("aborted"));
        });
    });
}

export function normalizeUserStatus(raw: any): QuestUserStatus | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    const rawProg = raw.progress;
    const progress: Record<string, QuestProgressEntry> = {};
    if (rawProg && typeof rawProg === "object") {
        for (const [key, entry] of Object.entries(rawProg) as [string, any][]) {
            if (!entry || typeof entry !== "object") continue;
            progress[key] = {
                value: typeof entry.value === "number" && Number.isFinite(entry.value) ? entry.value : 0,
                completedAt: entry.completed_at ?? entry.completedAt ?? null,
            };
        }
    }
    return {
        enrolledAt: raw.enrolled_at ?? raw.enrolledAt ?? null,
        completedAt: raw.completed_at ?? raw.completedAt ?? null,
        claimedAt: raw.claimed_at ?? raw.claimedAt ?? null,
        progress,
    };
}

export function normalizeQuest(raw: any): Quest | null {
    const id = typeof raw?.id === "string" ? raw.id : typeof raw?.id === "number" ? String(raw.id) : "";
    if (!id) return null;

    const cfg = raw.config ?? {};
    const messages = cfg.messages ?? {};
    const taskCfg = cfg.task_config_v2 ?? cfg.taskConfigV2 ?? cfg.task_config;
    const tasks: Record<string, QuestTask> = {};

    if (taskCfg?.tasks && typeof taskCfg.tasks === "object") {
        for (const [k, v] of Object.entries(taskCfg.tasks) as [string, any][]) {
            const type = String(v?.type ?? k) as QuestTaskType;
            if (!VALID_TASKS.has(type)) continue;
            const apps = Array.isArray(v?.applications)
                ? v.applications
                    .map((a: any) => (typeof a?.id === "string" && a.id ? { id: a.id } : null))
                    .filter((a: { id: string; } | null): a is { id: string; } => Boolean(a))
                : undefined;
            tasks[type] = {
                type,
                target: Number(v?.target ?? 0) || 0,
                ...(apps?.length ? { applications: apps } : {}),
            };
        }
    }

    const rawJoin = String(taskCfg?.join_operator ?? taskCfg?.joinOperator ?? "or").toLowerCase();
    const joinOperator: "and" | "or" = rawJoin === "and" ? "and" : "or";
    const rawPlatforms = cfg.rewards_config?.platforms ?? cfg.rewardsConfig?.platforms;
    const rewardPlatforms = Array.isArray(rawPlatforms)
        ? rawPlatforms.map(Number).filter(n => Number.isInteger(n) && n >= 0)
        : undefined;

    return {
        id,
        preview: Boolean(raw.preview),
        config: {
            startsAt: cfg.starts_at ?? cfg.startsAt,
            expiresAt: cfg.expires_at ?? cfg.expiresAt,
            application: cfg.application
                ? { id: cfg.application.id, name: cfg.application.name }
                : undefined,
            messages: {
                questName: messages.quest_name ?? messages.questName,
                gameTitle: messages.game_title ?? messages.gameTitle,
            },
            ...(rewardPlatforms?.length ? { rewardPlatforms } : {}),
            taskConfigV2: Object.keys(tasks).length > 0 ? { joinOperator, tasks } : undefined,
        },
        userStatus: normalizeUserStatus(raw.user_status ?? raw.userStatus),
    };
}

export const isVideo = (t: QuestTaskType) => t === "WATCH_VIDEO" || t === "WATCH_VIDEO_ON_MOBILE";

export const questName = (q: Quest) =>
    (q.config.messages?.questName?.trim() ?? q.config.messages?.gameTitle?.trim() ?? q.id)
        .replace(/\s+quest$/i, "")
        .trim() || "quest";

export const expiryOf = (q: Quest) => {
    const t = q.config.expiresAt ? Date.parse(q.config.expiresAt) : NaN;
    return Number.isFinite(t) ? t : Infinity;
};

export const taskApp = (q: Quest, t: QuestTask): string | undefined => {
    const cfg = q.config.application?.id;
    return t.applications?.find(a => a.id === cfg)?.id ?? t.applications?.find(a => a.id)?.id ?? cfg;
};

export const taskLive = (q: Quest, t: QuestTask, running: ReadonlySet<string>) =>
    running.size > 0 && (
        Boolean(t.applications?.some(a => running.has(a.id)))
        || Boolean(q.config.application?.id && running.has(q.config.application.id))
    );

export const progressOf = (q: Quest, t: QuestTask): number => {
    if (q.userStatus?.completedAt) return t.target;
    const p = q.userStatus?.progress;
    if (!p) return 0;
    if (isVideo(t.type)) {
        return Math.max(p.WATCH_VIDEO?.value ?? 0, p.WATCH_VIDEO_ON_MOBILE?.value ?? 0);
    }
    const v = p[t.type]?.value;
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
};

export const targetOf = (t: QuestTask) => Math.max(1, t.target || 1);

export const remainingOf = (q: Quest, p: Pick): number => {
    if (p.kind === "achievement") return Math.round(pacing().dwell[0] / 1000);
    const tgt = targetOf(p.task);
    return Math.max(0, tgt - progressOf(q, p.task));
};

const synthetic = new WeakSet<object>();

export function injectMobileVideo(qs: readonly Quest[]): void {
    for (const q of qs) {
        const cfg = q.config.taskConfigV2;
        const m = cfg?.tasks?.WATCH_VIDEO_ON_MOBILE;
        if (!cfg || m?.type !== "WATCH_VIDEO_ON_MOBILE" || cfg.tasks.WATCH_VIDEO) continue;
        const v: QuestTask = { ...m, type: "WATCH_VIDEO" };
        synthetic.add(v);
        cfg.tasks = { WATCH_VIDEO: v, ...cfg.tasks };
    }
}

const linkedConsoles = new Set<string>();
const observedRunningApps = new Set<string>();

export function setLinkedConsoles(types: Iterable<string>): void {
    linkedConsoles.clear();
    for (const t of types) linkedConsoles.add(t.toLowerCase());
}

export function setObservedRunningApps(ids: Iterable<string>): void {
    observedRunningApps.clear();
    for (const id of ids) {
        if (id) observedRunningApps.add(id);
    }
}

export function runningIds(): Set<string> {
    const out = new Set<string>(observedRunningApps);
    const status = PresenceStore.getStatus();
    if (Array.isArray(status?.activities)) {
        for (const act of status.activities) {
            const appId = act?.application_id ?? act?.applicationId;
            if (typeof appId === "string" && appId) out.add(appId);
        }
    }
    return out;
}

export function streamKey(): string | undefined {
    const uid = UserStore.getCurrentUser()?.id;
    if (typeof uid !== "string" || !uid) return undefined;
    const vs = VoiceStateStore.getVoiceStateForUser(uid);
    if (!vs?.self_stream || !vs?.channel_id) return undefined;
    const channelId = String(vs.channel_id);
    const guildId = vs.guild_id ? String(vs.guild_id) : undefined;
    return guildId ? `guild:${guildId}:${channelId}:${uid}` : `call:${channelId}:${uid}`;
}

export function activityStreamKey(): string | undefined {
    const uid = UserStore.getCurrentUser()?.id;
    const vs = typeof uid === "string" && uid ? VoiceStateStore.getVoiceStateForUser(uid) : undefined;
    if (vs?.channel_id) return `call:${vs.channel_id}:1`;

    const dms = equicord.stores.cachedDmSummaries();
    if (dms.length > 0 && dms[0]?.channel_id) return `call:${dms[0].channel_id}:1`;

    const active = SelectedChannelStore.getChannelId();
    if (active) return `call:${active}:1`;

    const firstDm = ChannelStore.getChannels().find((c: any) => !c?.guild_id && c?.id);
    return firstDm?.id ? `call:${firstDm.id}:1` : undefined;
}

export function runtimeEnv(): Env {
    return {
        mobile: Boolean(settings.plain.makeMobileVideoQuestsDesktopCompatible),
        v2: Boolean(settings.plain.allowDesktopV2Fallback),
        unlinked: Boolean(settings.plain.allowUnlinkedConsoleFallback),
        consoles: linkedConsoles,
        streamKey: streamKey(),
        running: runningIds(),
        now: Date.now(),
    };
}

function rankOf(t: QuestTaskType, e: Env): number {
    const map: Record<QuestTaskType, number> = {
        WATCH_VIDEO: 0,
        WATCH_VIDEO_ON_MOBILE: 1,
        PLAY_ACTIVITY: 2,
        ACHIEVEMENT_IN_ACTIVITY: 3,
        PLAY_ON_PLAYSTATION: e.consoles.has("playstation") ? 4 : 8,
        PLAY_ON_XBOX: e.consoles.has("xbox") ? 5 : 9,
        PLAY_ON_DESKTOP: 6,
        STREAM_ON_DESKTOP: 7,
        PLAY_ON_DESKTOP_V2: 10,
        ACHIEVEMENT_IN_GAME: 11,
    };
    return map[t] ?? 12;
}

function evalOne(q: Quest, t: QuestTask, e: Env): { pick: Pick | null; why: string; } {
    const appId = taskApp(q, t);
    switch (t.type) {
        case "WATCH_VIDEO": {
            const syn = synthetic.has(t);
            return syn && !e.mobile
                ? { pick: null, why: "mobile video toggle off" }
                : { pick: { task: t, kind: "watch", risk: syn ? 1 : 0 }, why: "ready" };
        }
        case "WATCH_VIDEO_ON_MOBILE":
            return e.mobile
                ? { pick: { task: t, kind: "watch", risk: 1 }, why: "ready (mobile video)" }
                : { pick: null, why: "mobile video toggle off" };
        case "PLAY_ACTIVITY":
            return appId
                ? { pick: { task: t, kind: "play", risk: 0, appId }, why: "ready" }
                : { pick: null, why: "missing app id" };
        case "ACHIEVEMENT_IN_ACTIVITY":
            return appId
                ? { pick: { task: t, kind: "achievement", risk: 1, appId }, why: "ready" }
                : { pick: null, why: "missing app id" };
        case "PLAY_ON_PLAYSTATION":
        case "PLAY_ON_XBOX": {
            const k = t.type === "PLAY_ON_PLAYSTATION" ? "playstation" : "xbox";
            const linked = e.consoles.has(k);
            return linked || e.unlinked
                ? { pick: { task: t, kind: "play", risk: linked ? 0 : 1, appId }, why: linked ? `ready (${k})` : `ready (${k} · desktop)` }
                : { pick: null, why: `${k} not linked` };
        }
        case "PLAY_ON_DESKTOP":
            return taskLive(q, t, e.running)
                ? { pick: null, why: "real game running" }
                : { pick: { task: t, kind: "play", risk: 1, appId }, why: "ready" };
        case "PLAY_ON_DESKTOP_V2":
            if (taskLive(q, t, e.running)) return { pick: null, why: "real game running" };
            return e.v2
                ? { pick: { task: t, kind: "play", risk: 2, appId }, why: "ready (desktop v2)" }
                : { pick: null, why: "desktop v2 opt-in off" };
        case "STREAM_ON_DESKTOP":
            return appId && e.streamKey
                ? { pick: { task: t, kind: "play", risk: 0, appId, streamKey: e.streamKey }, why: "ready active stream" }
                : { pick: null, why: "start a live stream" };
        default:
            return { pick: null, why: "manual in-game SDK" };
    }
}

export function pickTask(q: Quest, e: Env = runtimeEnv()): { pick: Pick | null; type: QuestTaskType | null; why: string; } {
    if (q.preview) return { pick: null, type: null, why: "preview" };
    if (q.userStatus?.completedAt) return { pick: null, type: null, why: "done, claim loot" };
    if (expiryOf(q) <= e.now) return { pick: null, type: null, why: "expired" };
    const st = q.config.startsAt ? Date.parse(q.config.startsAt) : NaN;
    if (Number.isFinite(st) && st > e.now) return { pick: null, type: null, why: "not started" };

    const cfg = q.config.taskConfigV2;
    const list = Object.values(cfg?.tasks ?? {}).filter((t): t is QuestTask => Boolean(t));
    if (!cfg || list.length === 0) return { pick: null, type: null, why: "no tasks" };

    if (cfg.joinOperator === "and" && list.length > 1) {
        const left = list.filter(t => !q.userStatus?.progress?.[t.type]?.completedAt && progressOf(q, t) < t.target);
        if (left.length === 0) return { pick: null, type: list[0].type, why: "all steps done" };
        const res = left.map(t => ({ t, r: evalOne(q, t, e) }));
        const block = res.find(x => !x.r.pick);
        if (block) return { pick: null, type: block.t.type, why: `blocked (${block.r.why})` };
        return { pick: res[0].r.pick, type: res[0].t.type, why: `ready (${left.length} steps)` };
    }

    const sorted = [...list].sort((a, b) => rankOf(a.type, e) - rankOf(b.type, e));
    const liveDesk = sorted.find(t => (t.type === "PLAY_ON_DESKTOP" || t.type === "PLAY_ON_DESKTOP_V2") && taskLive(q, t, e.running));
    if (liveDesk) return { pick: null, type: liveDesk.type, why: "real game running" };

    let why = "no eligible task";
    let { type } = sorted[0];
    for (const t of sorted) {
        const r = evalOne(q, t, e);
        if (r.pick) return { pick: r.pick, type: t.type, why: r.why };
        if (why === "no eligible task") {
            why = r.why;
            ({ type } = t);
        }
    }
    return { pick: null, type, why };
}

/**
 * Smart human priority ordering:
 * 1. Already enrolled & in-progress quests first (highest completion ratio first).
 * 2. Urgent expiring quests (< 36h) in safe/standard tiers before non-urgent ones.
 * 3. Lowest risk tier first (Safe -> Standard -> Opt-in).
 * 4. Quickest remaining duration first (fast video/activity wins before long sessions), then soonest expiry.
 */
export function rankQuest(a: { q: Quest; p: Pick; }, b: { q: Quest; p: Pick; }): number {
    const now = Date.now();
    const aEnr = a.q.userStatus?.enrolledAt ? 1 : 0;
    const bEnr = b.q.userStatus?.enrolledAt ? 1 : 0;
    const aProg = progressOf(a.q, a.p.task);
    const bProg = progressOf(b.q, b.p.task);
    const aRatio = aEnr && aProg > 0 ? aProg / targetOf(a.p.task) : 0;
    const bRatio = bEnr && bProg > 0 ? bProg / targetOf(b.p.task) : 0;

    if ((aRatio > 0) !== (bRatio > 0)) return aRatio > 0 ? -1 : 1;
    if (aRatio > 0 && bRatio > 0 && Math.abs(bRatio - aRatio) > 0.02) {
        return bRatio - aRatio;
    }

    if (aEnr !== bEnr) return bEnr - aEnr;

    const aUrgent = a.p.risk <= 1 && expiryOf(a.q) - now <= URGENT_EXPIRY_MS ? 0 : 1;
    const bUrgent = b.p.risk <= 1 && expiryOf(b.q) - now <= URGENT_EXPIRY_MS ? 0 : 1;
    if (aUrgent !== bUrgent) return aUrgent - bUrgent;

    if (a.p.risk !== b.p.risk) return a.p.risk - b.p.risk;

    const aRem = remainingOf(a.q, a.p);
    const bRem = remainingOf(b.q, b.p);
    if (Math.abs(aRem - bRem) >= 30) return aRem - bRem;

    const expDiff = expiryOf(a.q) - expiryOf(b.q);
    if (expDiff !== 0) return expDiff;

    return a.q.id.localeCompare(b.q.id);
}

const SUSP_RE = /suspend|inauthentic|violat|quest access|policy|enrollment.*block|access.*restrict/i;

export function parseErr(err: unknown): ErrInfo {
    const o = typeof err === "object" && err !== null ? (err as Record<string, unknown>) : null;
    const b = o && typeof o.body === "object" && o.body !== null ? (o.body as Record<string, unknown>) : null;
    const rs = o?.status ?? o?.httpStatus ?? o?.statusCode;
    const status = typeof rs === "number" && Number.isInteger(rs) && rs >= 100 && rs <= 599 ? rs : null;
    const rr = b?.retry_after ?? b?.retryAfter ?? o?.retry_after ?? o?.retryAfter;
    const retry = typeof rr === "number" && Number.isFinite(rr) && rr > 0 ? rr : status === 429 ? 30 : null;
    const rm = b?.message ?? o?.message ?? (typeof err === "string" ? err : null);
    const msg = typeof rm === "string" && rm.trim() ? rm.trim() : null;
    const forbidden = status === 403;
    return {
        status,
        retry,
        rateLimited: status === 429 || (status === null && retry !== null),
        forbidden,
        suspended: Boolean(msg && SUSP_RE.test(msg)),
        msg,
    };
}

export function suspendUntil(localMs = 0): Date | null {
    const now = Date.now();
    return Number.isFinite(localMs) && localMs > now ? new Date(localMs) : null;
}

export function debugLog(...args: unknown[]): void {
    if (settings.plain.debugMode) log.info("QuestCompleter:", ...args);
}
