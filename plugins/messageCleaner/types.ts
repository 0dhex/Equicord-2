export type CleanStrategy = "smart" | "history";

export interface CleanChannel {
    id: string;
    type?: number;
    name?: string;
    guild_id?: string;
    parent_id?: string;
    recipients?: Array<string | { id?: string; username?: string; global_name?: string; globalName?: string; }>;
    recipient_ids?: string[];
}

export interface CleanGuild {
    id: string;
    name?: string;
}

export type CleanTarget =
    | {
        kind: "channel";
        channel: CleanChannel;
        label: string;
        guild?: CleanGuild;
    }
    | {
        kind: "guild";
        guild: CleanGuild;
        label: string;
    };

export interface RawCleanMessage {
    id: string;
    channel_id: string;
    type: number;
    content: string;
    timestamp: string;
    pinned?: boolean;
    hit?: boolean;
    author: {
        id: string;
    };
    attachments?: Array<{ id: string; }>;
}

export interface CleanOptions {
    strategy: CleanStrategy;
    maxDelete: number;
    skipPinned: boolean;
    containsText: string;
    onlyWithAttachments: boolean;
    onlyWithLinks: boolean;
    olderThanDays: number;
    deleteDelayMs: number;
    searchDelayMs: number;
    adaptiveSpeed: boolean;
}

export interface CleanProgress {
    status: "scanning" | "indexing" | "deleting" | "paused" | "rate_limited" | "done" | "stopped" | "error";
    deleted: number;
    skipped: number;
    failed: number;
    scanned: number;
    estimatedTotal: number | null;
    retrySeconds?: number;
    lastTimestamp?: string;
    ratePerMin?: number;
    etaSeconds?: number | null;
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

export class CleanAbortedError extends Error {
    constructor() {
        super("Cleaner stopped.");
        this.name = "CleanAbortedError";
    }
}
