export type PacingId = "stealth" | "balanced" | "fast";
export type ExecMode = "smart" | "sequential" | "parallel";

export type QuestTaskType =
    | "WATCH_VIDEO"
    | "WATCH_VIDEO_ON_MOBILE"
    | "PLAY_ACTIVITY"
    | "ACHIEVEMENT_IN_ACTIVITY"
    | "PLAY_ON_PLAYSTATION"
    | "PLAY_ON_XBOX"
    | "PLAY_ON_DESKTOP"
    | "PLAY_ON_DESKTOP_V2"
    | "STREAM_ON_DESKTOP"
    | "ACHIEVEMENT_IN_GAME";

export interface QuestTask {
    type: QuestTaskType;
    target: number;
    applications?: Array<{ id: string; }>;
}

export interface QuestProgressEntry {
    value: number;
    completedAt?: string | null;
}

export interface QuestUserStatus {
    enrolledAt?: string | null;
    completedAt?: string | null;
    claimedAt?: string | null;
    progress?: Record<string, QuestProgressEntry>;
}

export interface Quest {
    id: string;
    preview?: boolean;
    config: {
        startsAt?: string;
        expiresAt?: string;
        application?: { id?: string; name?: string; };
        messages?: { questName?: string; gameTitle?: string; };
        rewardPlatforms?: number[];
        taskConfigV2?: {
            joinOperator?: "and" | "or";
            tasks: Record<string, QuestTask>;
        };
    };
    userStatus?: QuestUserStatus;
}

export type Dist = readonly [m: number, s: number, a: number, b: number];
export type Kind = "watch" | "play" | "achievement";
export type Lane = "video" | "play";

export interface Pick {
    task: QuestTask;
    kind: Kind;
    risk: 0 | 1 | 2;
    appId?: string;
    streamKey?: string;
}

export interface Runner {
    id: string;
    name: string;
    task: QuestTask;
    kind: Kind;
    lane: Lane;
    source: "auto" | "manual" | "resume";
    appId?: string;
    streamKey?: string;
    target: number;
    progress: number;
    status: "queued" | "running";
    phase: string;
    token: CancelToken;
}

export interface ErrInfo {
    status: number | null;
    retry: number | null;
    rateLimited: boolean;
    forbidden: boolean;
    suspended: boolean;
    msg: string | null;
}

export interface Env {
    mobile: boolean;
    v2: boolean;
    unlinked: boolean;
    consoles: ReadonlySet<string>;
    streamKey?: string;
    running: ReadonlySet<string>;
    now: number;
}

export interface Outcome {
    ok: boolean;
    stalled?: boolean;
    err?: ErrInfo;
    why?: string;
}

export class CancelToken {
    private _aborted = false;
    private readonly listeners = new Set<() => void>();

    get aborted(): boolean {
        return this._aborted;
    }

    abort(): void {
        if (this._aborted) return;
        this._aborted = true;
        for (const fn of this.listeners) {
            try {
                fn();
            } catch {
                // ignore listener errors during abort
            }
        }
        this.listeners.clear();
    }

    onAbort(fn: () => void): () => void {
        if (this._aborted) {
            fn();
            return () => {};
        }
        this.listeners.add(fn);
        return () => {
            this.listeners.delete(fn);
        };
    }
}
