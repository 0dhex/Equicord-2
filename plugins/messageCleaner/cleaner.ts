import { RestAPI } from "@api/RestAPI";
import { ChannelStore, GuildStore, UserStore } from "@api/Stores";
import { log } from "@utils/Logger";
import { DISCORD_EPOCH } from "../shared/snowflake";
import {
    CancelToken,
    CleanAbortedError,
    type CleanChannel,
    type CleanGuild,
    type CleanOptions,
    type CleanProgress,
    type CleanTarget,
    type RawCleanMessage,
} from "./types";

const HISTORY_PAGE_SIZE = 100;
const MAX_TRANSIENT_RETRIES = 3;
const EMIT_THROTTLE_MS = 160;
const DELETABLE_TYPES = new Set([0, 19, 20, 23]);
const THREAD_TYPES = new Set([10, 11, 12]);
const CATEGORY_TYPE = 4;
const FORUM_LIKE_TYPES = new Set([15, 16]);
const URL_REGEX = /https?:\/\/\S+/i;

const activeTokens = new Set<CancelToken>();

export function abortAllCleanJobs(): void {
    for (const token of activeTokens) {
        token.abort();
    }
    activeTokens.clear();
}

export function isCategoryChannel(channel?: CleanChannel | null): boolean {
    return channel?.type === CATEGORY_TYPE;
}

export function isForumLikeChannel(channel?: CleanChannel | null): boolean {
    return typeof channel?.type === "number" && FORUM_LIKE_TYPES.has(channel.type);
}

export function isThreadChannel(channel?: CleanChannel | null): boolean {
    return typeof channel?.type === "number" && THREAD_TYPES.has(channel.type);
}

function getRecipientName(entry: string | { id?: string; username?: string; global_name?: string; globalName?: string; }): string | undefined {
    if (typeof entry === "string") {
        const user = UserStore.getUser(entry);
        return user?.global_name || user?.globalName || user?.username;
    }
    const direct = entry.global_name || entry.globalName || entry.username;
    if (direct) return direct;
    if (entry.id) {
        const user = UserStore.getUser(entry.id);
        return user?.global_name || user?.globalName || user?.username;
    }
    return undefined;
}

function getRecipientIds(channel: CleanChannel): string[] {
    if (Array.isArray(channel.recipient_ids) && channel.recipient_ids.length > 0) {
        return channel.recipient_ids.map(String);
    }
    if (!Array.isArray(channel.recipients)) return [];
    const ids: string[] = [];
    for (const r of channel.recipients) {
        if (typeof r === "string") ids.push(r);
        else if (r?.id) ids.push(String(r.id));
    }
    return ids;
}

export function findDmChannelForUser(userId: string): CleanChannel | null {
    const channels = ChannelStore.getChannels();
    for (const ch of channels) {
        if (!ch || ch.guild_id || ch.type !== 1) continue;
        const ids = getRecipientIds(ch as CleanChannel);
        if (ids.includes(userId)) return ch as CleanChannel;
    }
    return null;
}

export function resolveChannelTarget(channel: CleanChannel): CleanTarget {
    if (channel.type === 1) {
        const firstRecipient = channel.recipients?.[0] ?? channel.recipient_ids?.[0];
        const name = firstRecipient ? getRecipientName(firstRecipient) : undefined;
        return { kind: "channel", channel, label: `DM with ${name || "Direct Message"}` };
    }

    if (channel.type === 3) {
        const source = channel.recipients?.length ? channel.recipients : (channel.recipient_ids ?? []);
        const names = source
            .map(entry => getRecipientName(entry))
            .filter((name): name is string => Boolean(name));
        const label = channel.name || (names.length > 0 ? names.join(", ") : "Group DM");
        return { kind: "channel", channel, label };
    }

    const guild = channel.guild_id ? (GuildStore.getGuild(channel.guild_id) as CleanGuild | undefined) : undefined;
    const channelName = channel.name || channel.id;
    const label = isThreadChannel(channel) ? channelName : `#${channelName}`;
    return { kind: "channel", channel, label, guild };
}

export function resolveGuildTarget(guild: CleanGuild): CleanTarget {
    return {
        kind: "guild",
        guild,
        label: `All channels in ${guild.name || guild.id}`,
    };
}

export class PauseController {
    private paused = false;
    private readonly waiters = new Set<() => void>();

    isPaused(): boolean {
        return this.paused;
    }

    setPaused(next: boolean): void {
        this.paused = next;
        if (!next) {
            for (const wake of this.waiters) wake();
            this.waiters.clear();
        }
    }

    waitIfPaused(token: CancelToken): Promise<void> {
        if (!this.paused) return Promise.resolve();
        return new Promise((resolve, reject) => {
            if (token.aborted) {
                reject(new CleanAbortedError());
                return;
            }
            const onWake = () => {
                unsub();
                resolve();
            };
            const unsub = token.onAbort(() => {
                this.waiters.delete(onWake);
                reject(new CleanAbortedError());
            });
            this.waiters.add(onWake);
        });
    }
}

function abortableSleep(ms: number, token: CancelToken): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
        if (token.aborted) {
            reject(new CleanAbortedError());
            return;
        }
        const timer = setTimeout(() => {
            unsub();
            resolve();
        }, ms);
        const unsub = token.onAbort(() => {
            clearTimeout(timer);
            reject(new CleanAbortedError());
        });
    });
}

function withJitter(baseMs: number, minJitterMs = 45, maxJitterMs = 175): number {
    return baseMs + minJitterMs + Math.floor(Math.random() * Math.max(1, maxJitterMs - minJitterMs));
}

interface HttpErrorShape {
    status?: number;
    body?: {
        code?: number;
        retry_after?: number;
        message?: string;
    };
}

interface SearchResponseBody {
    total_results?: number;
    messages?: RawCleanMessage[][];
    retry_after?: number;
}

interface BucketInfo {
    remaining: number | null;
    resetAfterMs: number;
}

function getHeaderValue(headers: Record<string, string> | undefined, name: string): string | undefined {
    if (!headers) return undefined;
    const direct = headers[name];
    if (direct !== undefined) return direct;
    const lower = name.toLowerCase();
    for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === lower) return value;
    }
    return undefined;
}

function parseBucketInfo(headers: Record<string, string> | undefined): BucketInfo {
    const remRaw = getHeaderValue(headers, "x-ratelimit-remaining");
    const resetRaw = getHeaderValue(headers, "x-ratelimit-reset-after");
    const remaining = remRaw !== undefined ? Number.parseInt(remRaw, 10) : NaN;
    const resetSec = resetRaw !== undefined ? Number.parseFloat(resetRaw) : NaN;
    return {
        remaining: Number.isFinite(remaining) ? remaining : null,
        resetAfterMs: Number.isFinite(resetSec) && resetSec > 0 ? Math.ceil(resetSec * 1000) + 180 : 0,
    };
}

function computeAdaptiveDelay(baseMs: number, bucket: BucketInfo, adaptive: boolean, penaltyMs: number): number {
    if (bucket.remaining === 0 && bucket.resetAfterMs > 0) {
        return Math.max(bucket.resetAfterMs, adaptive ? Math.round(baseMs * 0.5) : baseMs);
    }
    if (!adaptive) {
        return withJitter(baseMs + penaltyMs);
    }
    if (bucket.remaining !== null && bucket.remaining >= 2 && penaltyMs === 0) {
        const fastBase = Math.max(420, Math.round(baseMs * 0.62));
        return withJitter(fastBase, 35, 130);
    }
    if (bucket.remaining === 1) {
        return withJitter(Math.max(baseMs, 800) + penaltyMs, 50, 180);
    }
    return withJitter(baseMs + penaltyMs);
}

function timestampToSnowflake(timestampMs: number): string | undefined {
    const ms = BigInt(Math.floor(timestampMs));
    if (ms <= DISCORD_EPOCH) return undefined;
    return ((ms - DISCORD_EPOCH) << 22n).toString();
}

function decrementSnowflake(id: string): string {
    try {
        const val = BigInt(id);
        return val > 0n ? (val - 1n).toString() : "0";
    } catch {
        return id;
    }
}

function matchesFilters(
    msg: RawCleanMessage,
    currentUserId: string,
    options: CleanOptions,
    cutoffMs: number | null,
): "match" | "skip" {
    if (msg.author?.id !== currentUserId) return "skip";
    if (!DELETABLE_TYPES.has(msg.type)) return "skip";
    if (options.skipPinned && msg.pinned) return "skip";

    if (cutoffMs !== null) {
        const createdMs = Date.parse(msg.timestamp);
        if (Number.isFinite(createdMs) && createdMs > cutoffMs) {
            return "skip";
        }
    }

    if (options.onlyWithAttachments && (!msg.attachments || msg.attachments.length === 0)) {
        return "skip";
    }

    if (options.onlyWithLinks && !URL_REGEX.test(msg.content || "")) {
        return "skip";
    }

    const needle = options.containsText.trim().toLowerCase();
    if (needle && !(msg.content || "").toLowerCase().includes(needle)) {
        return "skip";
    }

    return "match";
}

function getSearchEndpoint(target: CleanTarget): { url: string; baseQuery: Record<string, string | number | boolean>; } {
    if (target.kind === "guild") {
        return {
            url: `/guilds/${target.guild.id}/messages/search`,
            baseQuery: { include_nsfw: true, sort_by: "timestamp", sort_order: "desc" },
        };
    }

    const { channel } = target;
    if (channel.guild_id) {
        return {
            url: `/guilds/${channel.guild_id}/messages/search`,
            baseQuery: {
                channel_id: channel.id,
                include_nsfw: true,
                sort_by: "timestamp",
                sort_order: "desc",
            },
        };
    }

    return {
        url: `/channels/${channel.id}/messages/search`,
        baseQuery: { sort_by: "timestamp", sort_order: "desc" },
    };
}

export interface RunCleanerParams {
    target: CleanTarget;
    options: CleanOptions;
    token: CancelToken;
    pauseController: PauseController;
    onProgress: (progress: CleanProgress) => void;
}

export async function runMessageCleaner(params: RunCleanerParams): Promise<CleanProgress> {
    const { target, options, token: outerToken, pauseController, onProgress } = params;
    const currentUser = UserStore.getCurrentUser();
    const currentUserId = typeof currentUser?.id === "string" ? currentUser.id : "";
    if (!currentUserId) {
        throw new Error("Could not identify your Discord account.");
    }

    const token = new CancelToken();
    activeTokens.add(token);
    const unsubOuter = outerToken.onAbort(() => token.abort());

    const cutoffMs = options.olderThanDays > 0
        ? Date.now() - options.olderThanDays * 86_400_000
        : null;

    const state: CleanProgress = {
        status: "scanning",
        deleted: 0,
        skipped: 0,
        failed: 0,
        scanned: 0,
        estimatedTotal: null,
        ratePerMin: 0,
        etaSeconds: null,
    };

    const startedAt = Date.now();
    let pausedTotalMs = 0;
    let penaltyMs = 0;
    let lastEmitAt = 0;
    const processedIds = new Set<string>();

    const updateSpeedMetrics = () => {
        const activeMs = Math.max(1000, Date.now() - startedAt - pausedTotalMs);
        const ratePerMin = state.deleted > 0 ? Math.round((state.deleted / activeMs) * 60_000) : 0;
        state.ratePerMin = ratePerMin;
        const targetCount = options.maxDelete > 0 ? options.maxDelete : state.estimatedTotal;
        if (targetCount && targetCount > state.deleted && ratePerMin > 0) {
            state.etaSeconds = Math.ceil(((targetCount - state.deleted) / ratePerMin) * 60);
        } else {
            state.etaSeconds = null;
        }
    };

    const emit = (patch?: Partial<CleanProgress>, force = false) => {
        const prevStatus = state.status;
        if (patch) Object.assign(state, patch);
        const now = Date.now();
        if (!force && state.status === prevStatus && now - lastEmitAt < EMIT_THROTTLE_MS) {
            return;
        }
        lastEmitAt = now;
        updateSpeedMetrics();
        onProgress({ ...state });
    };

    const checkPauseAndAbort = async () => {
        if (token.aborted) {
            throw new CleanAbortedError();
        }
        if (pauseController.isPaused()) {
            const prevStatus = state.status;
            const pauseStart = Date.now();
            emit({ status: "paused" }, true);
            await pauseController.waitIfPaused(token);
            pausedTotalMs += Date.now() - pauseStart;
            emit({ status: prevStatus === "paused" ? "deleting" : prevStatus }, true);
        }
    };

    const deleteSingleMessage = async (msg: RawCleanMessage): Promise<void> => {
        if (msg.author?.id !== currentUserId) return;

        let attempts = 0;
        while (true) {
            await checkPauseAndAbort();
            emit({ status: "deleting", lastTimestamp: msg.timestamp, retrySeconds: undefined });

            try {
                const res = await RestAPI.del({
                    url: `/channels/${msg.channel_id}/messages/${msg.id}`,
                });
                state.deleted += 1;
                if (penaltyMs > 0) penaltyMs = Math.max(0, penaltyMs - 40);
                emit({ status: "deleting" }, true);

                const bucket = parseBucketInfo(res.headers);
                const delay = computeAdaptiveDelay(options.deleteDelayMs, bucket, options.adaptiveSpeed, penaltyMs);
                await abortableSleep(delay, token);
                return;
            } catch (error: unknown) {
                if (error instanceof CleanAbortedError) throw error;
                const err = error as HttpErrorShape;
                if (err?.status === 429) {
                    const retrySec = typeof err.body?.retry_after === "number" && err.body.retry_after > 0
                        ? err.body.retry_after
                        : 4;
                    penaltyMs = Math.min(1500, penaltyMs + 250);
                    const waitMs = Math.ceil(retrySec * 1000) + 320;
                    emit({ status: "rate_limited", retrySeconds: Math.ceil(waitMs / 1000) }, true);
                    await abortableSleep(waitMs, token);
                    continue;
                }

                const code = err?.body?.code;
                if (err?.status === 404 || code === 10008 || code === 50021 || code === 50083) {
                    state.skipped += 1;
                    emit();
                    return;
                }

                if (err?.status === 403 || code === 50001 || code === 50013) {
                    state.failed += 1;
                    emit(undefined, true);
                    return;
                }

                attempts += 1;
                if (attempts > MAX_TRANSIENT_RETRIES) {
                    log.warn("MessageCleaner: skipped message after repeated delete errors", err?.status, code);
                    state.failed += 1;
                    emit(undefined, true);
                    return;
                }

                await abortableSleep(1100 * attempts, token);
            }
        }
    };

    const processBatch = async (messages: RawCleanMessage[]): Promise<boolean> => {
        for (const msg of messages) {
            await checkPauseAndAbort();
            if (processedIds.has(msg.id)) continue;
            processedIds.add(msg.id);
            state.scanned += 1;

            if (matchesFilters(msg, currentUserId, options, cutoffMs) === "skip") {
                if (msg.author?.id === currentUserId) {
                    state.skipped += 1;
                    emit();
                }
                continue;
            }

            await deleteSingleMessage(msg);
            if (options.maxDelete > 0 && state.deleted >= options.maxDelete) {
                return true;
            }
        }
        return false;
    };

    const runHistoryScan = async (
        channelId: string,
        maxPages = 0,
        initialBeforeId?: string,
    ): Promise<{ outcome: "reached_limit" | "exhausted" | "page_cap"; lastBeforeId?: string; }> => {
        let beforeId = initialBeforeId;
        let pagesFetched = 0;

        while (true) {
            await checkPauseAndAbort();
            emit({ status: "scanning", retrySeconds: undefined });

            const query: Record<string, string | number> = { limit: HISTORY_PAGE_SIZE };
            if (beforeId) query.before = beforeId;

            let batch: RawCleanMessage[] | null = null;
            let bucket: BucketInfo = { remaining: null, resetAfterMs: 0 };
            let failures = 0;

            while (batch === null) {
                await checkPauseAndAbort();
                try {
                    const res = await RestAPI.get({
                        url: `/channels/${channelId}/messages`,
                        query,
                    });
                    const body = res.body as unknown;
                    if (!Array.isArray(body)) {
                        throw new Error("Discord returned an unexpected history payload.");
                    }
                    batch = body as RawCleanMessage[];
                    bucket = parseBucketInfo(res.headers);
                } catch (error: unknown) {
                    if (error instanceof CleanAbortedError) throw error;
                    const err = error as HttpErrorShape;
                    if (err?.status === 429) {
                        const retrySec = typeof err.body?.retry_after === "number" && err.body.retry_after > 0
                            ? err.body.retry_after
                            : 3;
                        const waitMs = Math.ceil(retrySec * 1000) + 300;
                        emit({ status: "rate_limited", retrySeconds: Math.ceil(waitMs / 1000) }, true);
                        await abortableSleep(waitMs, token);
                        continue;
                    }
                    if (err?.status === 403) {
                        throw new Error("You do not have permission to read message history here.");
                    }
                    if (err?.status === 404) {
                        throw new Error("This channel could not be found.");
                    }
                    failures += 1;
                    if (failures > MAX_TRANSIENT_RETRIES) {
                        throw new Error(err?.body?.message || "Failed to read message history.");
                    }
                    await abortableSleep(1000 * failures, token);
                }
            }

            if (batch.length === 0) return { outcome: "exhausted", lastBeforeId: beforeId };

            const oldest = batch[batch.length - 1];
            beforeId = oldest.id;
            emit({ lastTimestamp: oldest.timestamp });

            const reachedLimit = await processBatch(batch);
            if (reachedLimit) return { outcome: "reached_limit", lastBeforeId: beforeId };

            if (batch.length < HISTORY_PAGE_SIZE) {
                return { outcome: "exhausted", lastBeforeId: beforeId };
            }

            pagesFetched += 1;
            if (maxPages > 0 && pagesFetched >= maxPages) {
                return { outcome: "page_cap", lastBeforeId: beforeId };
            }

            const pageDelay = computeAdaptiveDelay(options.searchDelayMs, bucket, options.adaptiveSpeed, 0);
            await abortableSleep(pageDelay, token);
        }
    };

    const runSearchScan = async (initialMaxId?: string): Promise<"completed" | "fallback"> => {
        const endpoint = getSearchEndpoint(target);
        let maxId = initialMaxId;

        const extraQuery: Record<string, string | number | boolean> = {};
        const needle = options.containsText.trim();
        if (needle) extraQuery.content = needle;
        if (options.onlyWithAttachments) extraQuery.has = "file";
        else if (options.onlyWithLinks) extraQuery.has = "link";

        while (true) {
            await checkPauseAndAbort();
            emit({ status: "scanning", retrySeconds: undefined });

            const query: Record<string, string | number | boolean> = {
                ...endpoint.baseQuery,
                ...extraQuery,
                author_id: currentUserId,
            };
            if (maxId) query.max_id = maxId;

            let hits: RawCleanMessage[] | null = null;
            let bucket: BucketInfo = { remaining: null, resetAfterMs: 0 };
            let failures = 0;

            while (hits === null) {
                await checkPauseAndAbort();
                try {
                    const res = await RestAPI.get({
                        url: endpoint.url,
                        query,
                    });

                    const body = res.body as SearchResponseBody | undefined;
                    if (res.status === 202) {
                        const waitSec = typeof body?.retry_after === "number" && body.retry_after > 0
                            ? body.retry_after
                            : 3;
                        const waitMs = Math.ceil(waitSec * 1000) + 300;
                        emit({ status: "indexing", retrySeconds: Math.ceil(waitMs / 1000) }, true);
                        await abortableSleep(waitMs, token);
                        continue;
                    }

                    if (typeof body?.total_results === "number" && state.estimatedTotal === null) {
                        state.estimatedTotal = options.maxDelete > 0
                            ? Math.min(body.total_results, options.maxDelete)
                            : body.total_results;
                    }

                    const groups = Array.isArray(body?.messages) ? body.messages : [];
                    hits = groups
                        .map(group => group.find(item => item.hit) ?? group[0])
                        .filter((item): item is RawCleanMessage => Boolean(item));

                    bucket = parseBucketInfo(res.headers);
                } catch (error: unknown) {
                    if (error instanceof CleanAbortedError) throw error;
                    const err = error as HttpErrorShape;
                    if (err?.status === 429) {
                        const retrySec = typeof err.body?.retry_after === "number" && err.body.retry_after > 0
                            ? err.body.retry_after
                            : 4;
                        const waitMs = Math.ceil(retrySec * 1000) + 350;
                        emit({ status: "rate_limited", retrySeconds: Math.ceil(waitMs / 1000) }, true);
                        await abortableSleep(waitMs, token);
                        continue;
                    }

                    if (err?.status === 403 || err?.status === 404) {
                        return "fallback";
                    }

                    failures += 1;
                    if (failures > MAX_TRANSIENT_RETRIES) {
                        log.warn("MessageCleaner: search failed repeatedly, falling back if possible", err?.status);
                        return "fallback";
                    }
                    await abortableSleep(1100 * failures, token);
                }
            }

            if (hits.length === 0) break;

            const oldestHit = hits[hits.length - 1];
            const nextMaxId = decrementSnowflake(oldestHit.id);
            if (nextMaxId === maxId) break;
            maxId = nextMaxId;

            emit({ lastTimestamp: oldestHit.timestamp });

            const reachedLimit = await processBatch(hits);
            if (reachedLimit) break;

            const pageDelay = computeAdaptiveDelay(options.searchDelayMs, bucket, options.adaptiveSpeed, 0);
            await abortableSleep(pageDelay, token);
        }

        return "completed";
    };

    const cutoffSnowflake = cutoffMs !== null ? timestampToSnowflake(cutoffMs) : undefined;

    try {
        if (target.kind === "guild") {
            const searchOutcome = await runSearchScan(cutoffSnowflake);
            if (searchOutcome === "fallback") {
                throw new Error("Discord search is not available for this server. Open a specific channel and use Direct History Scan instead.");
            }
        } else if (options.strategy === "history") {
            await runHistoryScan(target.channel.id, 0, cutoffSnowflake);
        } else {
            const recent = await runHistoryScan(target.channel.id, 1, cutoffSnowflake);
            if (recent.outcome === "page_cap") {
                const nextCursor = recent.lastBeforeId ? decrementSnowflake(recent.lastBeforeId) : cutoffSnowflake;
                const searchOutcome = await runSearchScan(nextCursor);
                if (searchOutcome === "fallback") {
                    await runHistoryScan(target.channel.id, 0, recent.lastBeforeId);
                }
            }
        }

        emit({ status: "done", retrySeconds: undefined, etaSeconds: 0 }, true);
        return { ...state };
    } catch (error: unknown) {
        if (error instanceof CleanAbortedError) {
            emit({ status: "stopped", retrySeconds: undefined, etaSeconds: null }, true);
            return { ...state };
        }
        throw error;
    } finally {
        unsubOuter();
        activeTokens.delete(token);
    }
}
