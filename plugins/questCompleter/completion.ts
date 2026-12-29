import { showNotification } from "@api/Notifications";
import { isPluginEnabled } from "@api/PluginManager";
import { RestAPI } from "@api/RestAPI";
import { UserStore } from "@api/Stores";
import { log } from "@utils/Logger";
import { showToast } from "@utils/native";
import {
    clock,
    debugLog,
    expiryOf,
    formatExpiry,
    injectMobileVideo,
    laneOf,
    ms,
    normalizeQuest,
    pacing,
    parseErr,
    pickTask,
    progressOf,
    questName,
    rankQuest,
    remainingOf,
    runtimeEnv,
    setLinkedConsoles,
    sleep,
    suspendUntil,
    targetOf,
    taskApp,
} from "./helpers";
import { beatOnce, cancelRevokes, type QuestAccess, runActivity, runPlay, runVideo } from "./runners";
import { settings } from "./settings";
import {
    CancelToken,
    type ErrInfo,
    type ExecMode,
    type Lane,
    type Pick,
    type Quest,
    type QuestUserStatus,
    type Runner,
} from "./types";

const RESUME_TTL = 3_600_000;
const BREAKER_MS = 21_600_000;

const S = {
    gen: 0,
    restored: -1,
    warnedSusp: 0,
    noDrain: false,
    enrolling: false,
    fetching: false,
    lastFetchedAt: 0,
    resync: false,
    batchActive: false,
    batchTotal: 0,
    batchDone: 0,
    batchCompletedIds: new Set<string>(),
    enrollToken: null as CancelToken | null,
    warmUntil: null as number | null,
    warmT: null as number | null,
    stagUntil: { video: null as number | null, play: null as number | null },
    stagT: { video: null as number | null, play: null as number | null },
    resyncT: null as number | null,
    cdT: null as number | null,
    fetchT: null as number | null,
    tick: null as number | null,
    quests: new Map<string, Quest>(),
    runners: new Map<string, Runner>(),
    claiming: new Set<string>(),
    claimNotes: new Map<string, string>(),
    claimingAll: false,
    paused: new Set<string>(),
    skipped: new Map<string, string>(),
    notified: new Set<string>(),
    subs: new Set<() => void>(),
};

const questAccess: QuestAccess = {
    get: id => S.quests.get(id),
    mergeStatus(id: string, status: QuestUserStatus | undefined) {
        if (!status) return;
        const existing = S.quests.get(id);
        if (!existing) return;
        existing.userStatus = {
            enrolledAt: status.enrolledAt ?? existing.userStatus?.enrolledAt ?? null,
            completedAt: status.completedAt ?? existing.userStatus?.completedAt ?? null,
            claimedAt: status.claimedAt ?? existing.userStatus?.claimedAt ?? null,
            progress: {
                ...(existing.userStatus?.progress ?? {}),
                ...(status.progress ?? {}),
            },
        };
    },
};

const uid = (): string | null => {
    const id = UserStore.getCurrentUser()?.id;
    return typeof id === "string" && id ? id : null;
};

const key = (u: string | null, id: string) => `${u ?? "anon"}:${id}`;
const conflict = () => isPluginEnabled("Questify");
const quests = () => Array.from(S.quests.values());
const refresh = (q: Quest) => S.quests.get(q.id) ?? q;
const mode = (): ExecMode => (settings.plain.executionMode as ExecMode) ?? "smart";

function paint(): void {
    for (const fn of S.subs) {
        try {
            fn();
        } catch {
            // ignore UI subscriber errors
        }
    }
}

export function subscribe(fn: () => void): () => void {
    S.subs.add(fn);
    return () => {
        S.subs.delete(fn);
    };
}

export function getCachedQuests(): Quest[] {
    return quests();
}

export function mergeQuestStatus(id: string, status: QuestUserStatus | undefined): void {
    questAccess.mergeStatus(id, status);
    paint();
}

const anyStagger = () => S.stagUntil.video !== null || S.stagUntil.play !== null;

function cdLeft(u: string): number {
    const sv = settings.plain.rateLimit?.[u] ?? 0;
    return Math.max(0, (Number.isFinite(sv) ? sv : 0) - Date.now());
}

function syncTick(): void {
    const u = uid();
    const need = S.runners.size > 0 || anyStagger() || S.warmUntil !== null || (u !== null && cdLeft(u) > 0);
    if (!need && S.tick !== null) {
        clearInterval(S.tick);
        S.tick = null;
    } else if (need && S.tick === null) {
        S.tick = setInterval(() => {
            const cu = uid();
            if (S.runners.size === 0 && !anyStagger() && S.warmUntil === null && (!cu || cdLeft(cu) <= 0)) {
                if (S.tick !== null) clearInterval(S.tick);
                S.tick = null;
                return;
            }
            paint();
        }, 1000);
    }
}

export function sessionGuard(): () => boolean {
    const u = uid();
    const g = S.gen;
    return () => u !== null && uid() === u && S.gen === g;
}

function localSusp(u: string | null): number {
    const t = u ? settings.plain.suspended?.[u] ?? 0 : 0;
    return Number.isFinite(t) ? t : 0;
}

const suspendedDate = () => suspendUntil(localSusp(uid()));

function clearLocalSusp(u: string | null): void {
    if (!u || !settings.plain.suspended?.[u]) return;
    const next = { ...settings.plain.suspended };
    delete next[u];
    settings.store.suspended = next;
    S.warnedSusp = 0;
}

function accessOk(): boolean {
    const d = suspendedDate();
    if (!d) return true;
    const ts = d.getTime();
    if (S.warnedSusp !== ts) {
        S.warnedSusp = ts;
        log.warn(`QuestCompleter: quest access paused until ${d.toLocaleString()}`);
    }
    return false;
}

function clearStagger(lane?: Lane): void {
    const targets: Lane[] = lane ? [lane] : ["video", "play"];
    for (const l of targets) {
        if (S.stagT[l] !== null) {
            clearTimeout(S.stagT[l]!);
            S.stagT[l] = null;
        }
        S.stagUntil[l] = null;
    }
}

function clearT(k: "warm" | "stag" | "cd" | "fetch" | "all"): void {
    if ((k === "warm" || k === "all") && S.warmT !== null) {
        clearTimeout(S.warmT);
        S.warmT = null;
        S.warmUntil = null;
    }
    if (k === "stag" || k === "all") clearStagger();
    if ((k === "cd" || k === "all") && S.cdT !== null) {
        clearTimeout(S.cdT);
        S.cdT = null;
    }
    if ((k === "fetch" || k === "all") && S.fetchT !== null) {
        clearTimeout(S.fetchT);
        S.fetchT = null;
    }
    if (k === "all") {
        if (S.resyncT !== null) {
            clearTimeout(S.resyncT);
            S.resyncT = null;
        }
        cancelRevokes();
    }
    syncTick();
}

function laneOpen(lane: Lane): boolean {
    const m = mode();
    if (m === "parallel") return true;
    if (m === "sequential") {
        return !Array.from(S.runners.values()).some(r => r.status === "running") && !anyStagger();
    }
    return !Array.from(S.runners.values()).some(r => r.status === "running" && r.lane === lane) && S.stagT[lane] === null;
}

function saveResume(u: string | null = uid()): void {
    if (!u) return;
    const prev = settings.plain.resume ?? {};
    if (!settings.plain.resumeInterruptedQuests || S.runners.size === 0) {
        if (prev[u]) {
            const next = { ...prev };
            delete next[u];
            settings.store.resume = next;
        }
        return;
    }
    settings.store.resume = {
        ...prev,
        [u]: {
            ts: Date.now(),
            ids: Array.from(S.runners.keys()),
            auto: Array.from(S.runners.values()).filter(r => r.source === "auto").map(r => r.id),
        },
    };
}

function hasRemainingEligible(u: string | null): boolean {
    if (!u) return false;
    const env = runtimeEnv();
    return quests().some(q => {
        const k = key(u, q.id);
        return !q.userStatus?.completedAt && !S.paused.has(k) && !S.skipped.has(k) && !S.runners.has(q.id) && Boolean(pickTask(q, env).pick);
    });
}

function finishBatchIfDone(): void {
    if (!S.batchActive) return;
    const u = uid();
    if (!u || S.enrolling || S.runners.size > 0 || anyStagger()) return;
    if (hasRemainingEligible(u)) return;

    const doneCount = S.batchDone;
    S.batchActive = false;
    S.batchTotal = 0;
    S.batchDone = 0;
    S.batchCompletedIds.clear();
    paint();

    if (doneCount > 0 && settings.plain.showNotifications) {
        showNotification({
            title: "Quest Completer Finished",
            body: `Completed ${doneCount} quest${doneCount === 1 ? "" : "s"} cleanly. Claim your rewards in Discord Quests.`,
        });
    }
}

function onFail(u: string | null, qId: string, name: string, err?: ErrInfo, stalled?: boolean, why?: string): void {
    const isGlobalBlock = Boolean(err && (err.suspended || (err.forbidden && qId === "fetch")));
    if (isGlobalBlock && err) {
        const until = Date.now() + BREAKER_MS;
        if (u) {
            settings.store.suspended = {
                ...(settings.plain.suspended ?? {}),
                [u]: Math.max(localSusp(u), until),
            };
        }
        stopAll(false, false);
        if (S.warnedSusp !== until) {
            S.warnedSusp = until;
            log.warn(`QuestCompleter: breaker tripped (${err.msg ?? "http 403"})`);
            if (settings.plain.showNotifications) {
                showToast?.("Discord restricted quest access, Quest Completer paused.", "critical");
            }
        }
        paint();
        return;
    }
    if (err?.rateLimited && u) {
        const until = Date.now() + Math.ceil(Math.max(5, Math.min(3600, err.retry ?? 45)) * 1000) + 1500;
        const prev = settings.plain.rateLimit ?? {};
        settings.store.rateLimit = { ...prev, [u]: Math.max(prev[u] ?? 0, until) };
        clearT("cd");
        S.cdT = setTimeout(() => {
            S.cdT = null;
            sync();
        }, Math.max(2000, until - Date.now() + ms([2500, 0.3, 1200, 5000])));
        syncTick();
        paint();
        return;
    }
    if (stalled || err?.forbidden || err?.status === 400 || err?.status === 404) {
        const reason = why ?? (err?.forbidden ? "blocked by Discord (platform/region)" : err?.msg ?? "rejected by server");
        S.skipped.set(key(u, qId), reason);
        log.warn(`QuestCompleter: skipped ${name} (${reason})`);
        if (err?.forbidden && settings.plain.showNotifications) {
            showToast?.(`${name}: ${reason}.`, "warning");
        }
        finishBatchIfDone();
    }
}

export async function fetchLinkedConnections(): Promise<void> {
    if (!uid()) return;
    try {
        const res = await RestAPI.get({ url: "/users/@me/connections" });
        if (!Array.isArray(res.body)) return;
        const active = (res.body as Array<{ type?: unknown; revoked?: unknown; }>)
            .filter(c => c && !c.revoked && typeof c.type === "string" && c.type)
            .map(c => String(c.type));
        setLinkedConsoles(active);
    } catch {
        // optional connection check
    }
}

export async function fetchQuests(force = true): Promise<Quest[]> {
    if (S.fetching || !uid()) return quests();
    if (!force && S.quests.size > 0 && Date.now() - S.lastFetchedAt < 30_000) return quests();
    S.fetching = true;
    const valid = sessionGuard();
    try {
        const res = await RestAPI.get({ url: "/quests/@me" });
        if (!valid()) return [];
        const rawList: unknown[] = Array.isArray(res.body?.quests) ? res.body.quests : [];
        const seen = new Set<string>();
        for (const item of rawList) {
            const q = normalizeQuest(item);
            if (!q) continue;
            seen.add(q.id);
            S.quests.set(q.id, q);
        }
        for (const id of Array.from(S.quests.keys())) {
            if (!seen.has(id)) S.quests.delete(id);
        }
        if (settings.plain.makeMobileVideoQuestsDesktopCompatible) {
            injectMobileVideo(quests());
        }
        S.lastFetchedAt = Date.now();
        debugLog(`fetched ${S.quests.size} quests`);
        paint();
        return quests();
    } catch (e) {
        const err = parseErr(e);
        if (err.forbidden || err.suspended) {
            onFail(uid(), "fetch", "quests", err);
        } else {
            debugLog("fetch failed", err.status, err.msg);
        }
        return quests();
    } finally {
        S.fetching = false;
    }
}

async function enrollOne(q: Quest, force = false): Promise<{ ok: boolean; err?: ErrInfo; }> {
    const u = uid();
    if (!u || !accessOk()) return { ok: false };
    const live = refresh(q);
    if (live.userStatus?.enrolledAt) return { ok: true };
    const env = force ? { ...runtimeEnv(), mobile: true, unlinked: true, v2: true } : runtimeEnv();
    if (!pickTask(live, env).pick || cdLeft(u) > 0) return { ok: false };

    const valid = sessionGuard();
    const name = questName(live);
    try {
        const res = await RestAPI.post({
            url: `/quests/${encodeURIComponent(live.id)}/enroll`,
            body: { location: 11, is_targeted: false, metadata_raw: null },
        });
        if (!valid()) return { ok: false };
        questAccess.mergeStatus(live.id, {
            enrolledAt: (res.body as any)?.enrolled_at ?? new Date().toISOString(),
        });
        if (settings.plain.showNotifications) {
            showToast?.(`Quest Completer: started ${name}.`, "info");
        }
        debugLog(`enrolled ${name}`);
        paint();
        return { ok: true };
    } catch (e) {
        const err = parseErr(e);
        onFail(u, live.id, name, err, false, err.msg ?? undefined);
        return { ok: false, err };
    }
}

function armStagger(lane: Lane, delay: number): void {
    if (S.noDrain || mode() === "parallel") return;
    const targetLane: Lane = mode() === "sequential" ? "play" : lane;
    clearStagger(targetLane);
    const d = Math.max(1000, delay);
    S.stagUntil[targetLane] = Date.now() + d;
    S.stagT[targetLane] = setTimeout(() => {
        S.stagT[targetLane] = null;
        S.stagUntil[targetLane] = null;
        syncTick();
        paint();
        drain();
        sync();
        finishBatchIfDone();
    }, d);
    syncTick();
    paint();
}

async function exec(q: Quest, r: Runner, jitter: number): Promise<void> {
    r.status = "running";
    r.phase = jitter > 0 ? "settling in" : "starting";
    saveResume();
    syncTick();
    paint();

    const u = uid();
    const valid = sessionGuard();
    let ok = false;
    try {
        if (jitter > 0) await sleep(jitter, r.token);
        const live = refresh(q);
        if (!live.userStatus?.enrolledAt || live.userStatus?.completedAt || !u || !valid()) return;
        const out = r.kind === "watch"
            ? await runVideo(live, r, paint, questAccess)
            : r.kind === "achievement"
                ? await runActivity(live, r, u, valid, paint, questAccess)
                : await runPlay(live, r, paint, questAccess);
        ok = out.ok;
        if (ok) {
            if (S.batchActive && !S.batchCompletedIds.has(live.id)) {
                S.batchCompletedIds.add(live.id);
                S.batchDone += 1;
            }
            const completedAt = refresh(live).userStatus?.completedAt ?? new Date().toISOString();
            questAccess.mergeStatus(live.id, { completedAt });
            const current = refresh(live);
            notifyDone(current.id, completedAt, current.userStatus?.claimedAt);
            if (settings.plain.autoClaim && !current.userStatus?.claimedAt) {
                setTimeout(() => {
                    if (valid()) void claimReward(current.id);
                }, ms([2600, 0.25, 1600, 4400]));
            }
            void fetchQuests(true);
        } else if (!r.token.aborted) {
            onFail(u, r.id, r.name, out.err, out.stalled, out.why);
        }
    } catch (e) {
        if (!r.token.aborted) {
            const err = parseErr(e);
            onFail(u, r.id, r.name, err, false, err.msg ?? undefined);
        }
    } finally {
        if (S.runners.get(r.id) === r) {
            S.runners.delete(r.id);
            saveResume(u);
            syncTick();
            paint();
            if (!S.noDrain && mode() !== "parallel" && accessOk()) {
                const live = S.quests.get(r.id);
                const more = Boolean(ok && live?.userStatus?.enrolledAt && !live.userStatus?.completedAt && pickTask(live).pick);
                if (more) {
                    armStagger(r.lane, ms(pacing().react));
                } else if (hasRemainingEligible(u) && (S.batchActive || S.runners.size > 0 || settings.plain.autoStart || settings.plain.autoComplete)) {
                    const breakDist = S.batchActive ? pacing().batchStagger : pacing().stagger;
                    armStagger(r.lane, ms(breakDist));
                } else {
                    finishBatchIfDone();
                }
            } else {
                finishBatchIfDone();
            }
        }
    }
}

function drain(): void {
    if (S.noDrain) return;
    const m = mode();
    for (const next of Array.from(S.runners.values())) {
        if (next.status !== "queued") continue;
        const q = S.quests.get(next.id);
        if (!q || q.userStatus?.completedAt) {
            S.runners.delete(next.id);
            saveResume();
            syncTick();
            continue;
        }
        if (m === "parallel") {
            void exec(q, next, ms(pacing().parJitter));
        } else if (laneOpen(next.lane)) {
            const otherRunning = Array.from(S.runners.values()).some(r => r.status === "running" && r.id !== next.id);
            const offset = m === "smart" && otherRunning ? ms(pacing().laneOffset) : 0;
            void exec(q, next, offset);
        }
    }
}

function startRunner(
    q: Quest,
    opts: { source?: "auto" | "manual" | "resume"; jitter?: boolean; force?: boolean; } = {},
): boolean {
    const live = refresh(q);
    if (!live.userStatus?.enrolledAt || live.userStatus?.completedAt) return false;
    const src = opts.source ?? "auto";
    const u = uid();
    if (src === "manual") {
        clearT("warm");
        clearLocalSusp(u);
    }
    if (!accessOk()) return false;

    const k = key(u, live.id);
    if (src === "manual") {
        S.paused.delete(k);
        S.skipped.delete(k);
    } else if (S.paused.has(k) || S.skipped.has(k)) {
        return false;
    }
    if (S.runners.has(live.id)) return true;

    const env = opts.force
        ? { ...runtimeEnv(), mobile: true, unlinked: true, v2: true }
        : runtimeEnv();
    const { pick } = pickTask(live, env);
    if (!pick) return false;
    const target = targetOf(pick.task);
    const lane = laneOf(pick.kind);
    const r: Runner = {
        id: live.id,
        name: questName(live),
        task: pick.task,
        kind: pick.kind,
        lane,
        source: src,
        appId: pick.appId,
        streamKey: pick.streamKey,
        target,
        progress: progressOf(live, pick.task),
        status: "queued",
        phase: "queued",
        token: new CancelToken(),
    };
    S.runners.set(live.id, r);
    saveResume(u);
    syncTick();
    paint();

    if (src === "manual") clearStagger(mode() === "sequential" ? undefined : lane);
    if (mode() === "parallel") void exec(live, r, opts.jitter ? ms(pacing().parJitter) : 0);
    else drain();
    return true;
}

export function stopRunner(id: string, opts: { manual?: boolean; terminal?: boolean; keep?: boolean; } = {}): boolean {
    const u = uid();
    if (opts.manual && u) S.paused.add(key(u, id));
    const r = S.runners.get(id);
    if (!r) return false;
    r.token.abort();
    S.runners.delete(id);
    if (opts.terminal && r.kind === "play" && r.status === "running") {
        const q = S.quests.get(id);
        const app = r.appId ?? (q ? taskApp(q, r.task) : undefined);
        if (q && app) void beatOnce(q, r, app, r.streamKey, true, questAccess);
    }
    if (!opts.keep) saveResume(u);
    syncTick();
    paint();
    if (!S.noDrain) {
        drain();
        finishBatchIfDone();
    }
    return true;
}

export function yieldGames(ids: readonly string[]): void {
    if (!ids.length) return;
    const set = new Set(ids);
    for (const r of Array.from(S.runners.values())) {
        if (r.kind !== "play") continue;
        if ((r.appId && set.has(r.appId)) || r.task.applications?.some(a => set.has(a.id))) {
            stopRunner(r.id, { manual: false, terminal: false });
        }
    }
}

export function armWarmup(): void {
    clearT("warm");
    if ((!settings.plain.autoStart && !settings.plain.autoComplete) || conflict() || suspendedDate()) return;
    const d = ms(pacing().warmup);
    S.warmUntil = Date.now() + d;
    S.warmT = setTimeout(() => {
        S.warmT = null;
        S.warmUntil = null;
        syncTick();
        paint();
        void fetchQuests().then(() => sync());
    }, d);
    syncTick();
    paint();
}

export function startFetchLoop(): void {
    clearT("fetch");
    if (!settings.plain.autoFetchQuests) return;
    const next = () => {
        S.fetchT = setTimeout(async () => {
            S.fetchT = null;
            if (!settings.plain.autoFetchQuests) return;
            if (uid() && accessOk() && !conflict()) {
                await fetchQuests();
                sync();
            }
            next();
        }, ms([43 * 60e3, 0.14, 34 * 60e3, 56 * 60e3]));
    };
    next();
}

async function runSync(): Promise<void> {
    if (S.enrolling) {
        S.resync = true;
        return;
    }
    const u = uid();
    if (!u) return;
    const all = quests();
    if (!all.length) {
        paint();
        return;
    }
    if (settings.plain.makeMobileVideoQuestsDesktopCompatible) injectMobileVideo(all);

    for (const [id, r] of Array.from(S.runners.entries())) {
        const q = S.quests.get(id);
        if (!q || q.userStatus?.completedAt || expiryOf(q) <= Date.now()) {
            r.token.abort();
            S.runners.delete(id);
        }
    }
    saveResume(u);
    syncTick();
    if (!accessOk() || conflict()) {
        paint();
        return;
    }

    if (S.restored !== S.gen) {
        S.restored = S.gen;
        const sv = settings.plain.resume?.[u];
        if (settings.plain.resumeInterruptedQuests && sv?.ids?.length) {
            if (Date.now() - sv.ts <= RESUME_TTL) {
                for (const id of new Set(sv.ids)) {
                    const q = S.quests.get(id);
                    if (q?.userStatus?.enrolledAt && !q.userStatus?.completedAt) {
                        startRunner(q, { source: sv.auto?.includes(id) ? "auto" : "resume", jitter: true });
                    }
                }
                saveResume(u);
            } else {
                const next = { ...(settings.plain.resume ?? {}) };
                delete next[u];
                settings.store.resume = next;
            }
        }
    }

    const allowStart = S.batchActive || Boolean(settings.plain.autoStart);
    const allowComplete = S.batchActive || Boolean(settings.plain.autoComplete);

    if ((!S.batchActive && S.warmUntil !== null && S.warmUntil > Date.now()) || (!allowStart && !allowComplete)) {
        paint();
        return;
    }

    const env = runtimeEnv();
    const list: Array<{ q: Quest; p: Pick; }> = [];
    for (const q of all) {
        const k = key(u, q.id);
        if (q.userStatus?.completedAt || S.paused.has(k) || S.skipped.has(k)) continue;
        const { pick } = pickTask(q, env);
        if (pick) list.push({ q, p: pick });
    }
    list.sort(rankQuest);
    if (!list.length) {
        finishBatchIfDone();
        paint();
        return;
    }

    const m = mode();
    if (m !== "parallel") {
        drain();
        if (allowComplete) {
            for (const x of list) {
                if (x.q.userStatus?.enrolledAt && !S.runners.has(x.q.id) && laneOpen(laneOf(x.p.kind))) {
                    startRunner(x.q, { source: S.batchActive ? "manual" : "auto" });
                }
            }
        }

        if (!allowStart) {
            paint();
            return;
        }

        const next = list.find(x => !x.q.userStatus?.enrolledAt && laneOpen(laneOf(x.p.kind)));
        if (!next || cdLeft(u) > 0) {
            paint();
            return;
        }

        S.enrolling = true;
        const token = new CancelToken();
        S.enrollToken = token;
        try {
            // Natural human "browse and click" delay before enrolling.
            const otherActive = S.runners.size > 0;
            await sleep(otherActive ? ms(pacing().laneOffset) : ms(pacing().browse), token);
            if (token.aborted || !accessOk()) return;

            const res = await enrollOne(next.q);
            if (!res.ok || token.aborted) return;
            if (allowComplete) {
                await sleep(ms(pacing().react), token);
                if (!token.aborted && accessOk()) {
                    startRunner(refresh(next.q), { source: S.batchActive ? "manual" : "auto" });
                }
            }
            if (m === "smart" && !token.aborted) S.resync = true;
        } catch {
            // cancelled or failed during enrollment
        } finally {
            if (S.enrollToken === token) S.enrollToken = null;
            S.enrolling = false;
            if (S.resync && !token.aborted) {
                S.resync = false;
                if (S.resyncT !== null) clearTimeout(S.resyncT);
                S.resyncT = setTimeout(() => {
                    S.resyncT = null;
                    sync();
                }, ms(pacing().laneOffset));
            }
        }
        return;
    }

    if (allowComplete) {
        for (const x of list) {
            if (x.q.userStatus?.enrolledAt) startRunner(x.q, { source: "auto", jitter: true });
        }
    }
    const todo = allowStart ? list.filter(x => !x.q.userStatus?.enrolledAt) : [];
    if (!todo.length) {
        paint();
        return;
    }

    S.enrolling = true;
    const token = new CancelToken();
    S.enrollToken = token;
    try {
        const p = pacing();
        let fails = 0;
        for (let i = 0; i < todo.length; i++) {
            if (token.aborted || !allowStart || !accessOk()) break;
            await sleep(i === 0 ? ms(p.browse) : ms(p.parEnroll), token);
            const cur = refresh(todo[i].q);
            const cu = uid();
            if (!cu || cdLeft(cu) > 0) break;
            if (cur.userStatus?.enrolledAt || cur.userStatus?.completedAt || !pickTask(cur).pick) continue;
            const res = await enrollOne(cur);
            if (res.ok) {
                fails = 0;
                if (allowComplete && !token.aborted) {
                    startRunner(refresh(cur), { source: "auto", jitter: true });
                }
            } else if (res.err?.suspended || res.err?.forbidden || res.err?.rateLimited || ++fails >= 3) {
                break;
            }
        }
    } catch {
        // cancelled during parallel enrollment
    } finally {
        if (S.enrollToken === token) S.enrollToken = null;
        S.enrolling = false;
        if (S.resync && !token.aborted) {
            S.resync = false;
            void runSync();
        }
    }
}

export function sync(): void {
    void runSync();
}

/**
 * Explicitly starts all eligible quests in smart human priority order.
 * Runs cleanly across dual lanes with organic pauses even if autoStart is off.
 */
export async function startAllSmart(): Promise<number> {
    if (conflict()) {
        showToast?.("Disable Questify first so both plugins do not overlap.", "warning");
        return 0;
    }
    const u = uid();
    if (!u) {
        showToast?.("Wait for Discord to finish connecting first.", "info");
        return 0;
    }

    S.paused.clear();
    S.skipped.clear();
    clearLocalSusp(u);
    clearT("warm");
    clearT("stag");

    await fetchLinkedConnections();
    await fetchQuests();

    const env = runtimeEnv();
    const eligible: Array<{ q: Quest; p: Pick; }> = [];
    for (const q of quests()) {
        if (q.userStatus?.completedAt) continue;
        const { pick } = pickTask(q, env);
        if (pick) eligible.push({ q, p: pick });
    }
    eligible.sort(rankQuest);

    if (eligible.length === 0) {
        S.batchActive = false;
        paint();
        showToast?.("No eligible quests available to start right now.", "info");
        return 0;
    }

    S.batchActive = true;
    S.batchTotal = eligible.length;
    S.batchDone = 0;
    S.batchCompletedIds.clear();
    paint();

    showToast?.(
        `Starting ${eligible.length} quest${eligible.length === 1 ? "" : "s"} in smart human order.`,
        "success",
    );
    sync();
    return eligible.length;
}

export function handleSetting(k: string): void {
    if (k === "autoFetchQuests") {
        if (settings.plain.autoFetchQuests) startFetchLoop();
        else clearT("fetch");
        return;
    }
    if (k === "executionMode") {
        clearStagger();
        drain();
        sync();
        paint();
        return;
    }
    if (k === "autoStart" && !settings.plain.autoStart && !S.batchActive) {
        S.enrollToken?.abort();
        S.enrollToken = null;
    }
    if (k === "resumeInterruptedQuests" && !settings.plain.resumeInterruptedQuests) {
        saveResume();
    }
    if (k === "mobile" || k === "v2" || k === "console") {
        S.skipped.clear();
        if (k === "mobile" && settings.plain.makeMobileVideoQuestsDesktopCompatible) {
            injectMobileVideo(quests());
        }
    }
    sync();
    paint();
}

export function resetSession(): void {
    S.gen++;
    S.restored = -1;
    S.warnedSusp = 0;
    S.batchActive = false;
    S.batchTotal = 0;
    S.batchDone = 0;
    S.batchCompletedIds.clear();
    S.quests.clear();
    S.claiming.clear();
    S.claimNotes.clear();
    S.claimingAll = false;
    S.paused.clear();
    S.skipped.clear();
    S.notified.clear();
    clearT("all");
}

export async function scanNow(): Promise<void> {
    S.paused.clear();
    S.skipped.clear();
    clearLocalSusp(uid());
    clearT("warm");
    clearT("stag");
    paint();
    await fetchLinkedConnections();
    await fetchQuests();
    sync();
}

export function stopAll(terminal = true, keep = false): void {
    S.resync = false;
    S.batchActive = false;
    S.batchTotal = 0;
    S.batchDone = 0;
    S.batchCompletedIds.clear();
    S.enrollToken?.abort();
    S.enrollToken = null;
    clearT("all");
    if (keep) saveResume();
    S.noDrain = true;
    try {
        for (const id of Array.from(S.runners.keys())) {
            stopRunner(id, { manual: false, terminal, keep });
        }
    } finally {
        S.noDrain = false;
    }
    if (!keep) saveResume();
    if (S.tick !== null) {
        clearInterval(S.tick);
        S.tick = null;
    }
    paint();
}

export async function manualStart(id: string, force = true): Promise<boolean> {
    const q = S.quests.get(id);
    if (!q) return false;
    clearT("warm");
    clearLocalSusp(uid());
    const live = refresh(q);
    if (!live.userStatus?.enrolledAt && !(await enrollOne(live, force)).ok) return false;
    return startRunner(refresh(live), { source: "manual", force });
}

export function clearSuspension(): void {
    clearLocalSusp(uid());
    S.paused.clear();
    S.skipped.clear();
    paint();
}

function isCaptchaError(err: unknown): boolean {
    const o = typeof err === "object" && err !== null ? (err as Record<string, unknown>) : null;
    const b = o && typeof o.body === "object" && o.body !== null ? (o.body as Record<string, unknown>) : null;
    if (!b) return false;
    return Boolean(b.captcha_key || b.captcha_sitekey || b.captcha_service || b.captcha_rqdata);
}

export async function claimReward(id: string): Promise<"claimed" | "captcha" | "failed"> {
    const q = S.quests.get(id);
    if (!q || !q.userStatus?.completedAt || q.userStatus?.claimedAt || S.claiming.has(id)) {
        return "failed";
    }
    const name = questName(q);
    const platforms = q.config.rewardPlatforms;
    const platform = platforms && platforms.length > 0 ? platforms[0] : 0;

    S.claiming.add(id);
    S.claimNotes.delete(id);
    paint();

    try {
        const res = await RestAPI.post({
            url: `/quests/${encodeURIComponent(id)}/claim-reward`,
            body: { platform, location: 11, is_targeted: false },
        });
        const claimedAt = (res.body as any)?.claimed_at ?? (res.body as any)?.user_status?.claimed_at ?? new Date().toISOString();
        questAccess.mergeStatus(id, { claimedAt });
        S.claimNotes.delete(id);
        showToast?.(`Claimed reward for ${name}.`, "success");
        void fetchQuests(true);
        return "claimed";
    } catch (e) {
        if (isCaptchaError(e)) {
            S.claimNotes.set(id, "Needs captcha — claim in Discord Quests");
            showToast?.(`${name} requires a captcha. Claim it in Discord Quests.`, "warning");
            return "captcha";
        }
        const err = parseErr(e);
        if (err.forbidden || err.suspended) {
            onFail(uid(), id, name, err);
            return "failed";
        }
        S.claimNotes.set(id, err.msg ? `Claim failed: ${err.msg}` : "Claim in Discord Quests");
        showToast?.(`Could not auto-claim ${name}. Claim it in Discord Quests.`, "info");
        return "failed";
    } finally {
        S.claiming.delete(id);
        paint();
    }
}

export async function claimAllRewards(): Promise<number> {
    if (S.claimingAll) return 0;
    const claimable = quests().filter(q => !q.preview && Boolean(q.userStatus?.completedAt) && !q.userStatus?.claimedAt);
    if (claimable.length === 0) {
        showToast?.("No unclaimed quest rewards right now.", "info");
        return 0;
    }

    S.claimingAll = true;
    paint();
    let claimed = 0;
    let needsCaptcha = 0;
    try {
        for (let i = 0; i < claimable.length; i++) {
            const outcome = await claimReward(claimable[i].id);
            if (outcome === "claimed") claimed += 1;
            else if (outcome === "captcha") needsCaptcha += 1;
            if (i + 1 < claimable.length) {
                await sleep(ms([1800, 0.28, 1100, 3200]));
            }
        }
        if (claimed > 0 && needsCaptcha > 0) {
            showToast?.(`Claimed ${claimed} reward(s). ${needsCaptcha} need captcha in Discord Quests.`, "info");
        }
    } finally {
        S.claimingAll = false;
        paint();
    }
    return claimed;
}

export function notifyDone(id?: string, doneAt?: string | null, claimedAt?: string | null): void {
    if (!id || !doneAt || claimedAt || S.notified.has(id)) return;
    const age = Date.now() - Date.parse(doneAt);
    const q = Number.isFinite(age) && age <= 15e3 ? S.quests.get(id) : undefined;
    if (!q) return;
    S.notified.add(id);
    if (settings.plain.showNotifications) {
        showToast?.(`Finished ${questName(q)}. Claim your reward in Quests.`, "success");
    }
}

export interface QueueRow {
    id: string;
    order: number;
    name: string;
    type: string;
    lane: Lane;
    risk: 0 | 1 | 2;
    remainingSec: number;
    expiryText: string;
    enrolled: boolean;
    status: string;
    isRunning: boolean;
    canStart: boolean;
}

export interface SimpleQuestRow {
    id: string;
    name: string;
    type: string;
    status: string;
    expiryText: string;
    claiming?: boolean;
    canForceStart?: boolean;
}

export function panelState() {
    const u = uid();
    const susp = suspendedDate();
    const conf = conflict();
    const cd = u ? cdLeft(u) : 0;
    const runners = Array.from(S.runners.values());
    const running = runners.some(r => r.status === "running");
    const warmLeft = S.warmUntil !== null && S.warmUntil > Date.now() ? (S.warmUntil - Date.now()) / 1000 : 0;
    const stagCandidates = [S.stagUntil.video, S.stagUntil.play].filter((x): x is number => x !== null && x > Date.now());
    const stagLeft = stagCandidates.length ? (Math.min(...stagCandidates) - Date.now()) / 1000 : 0;

    const env = runtimeEnv();
    const activeEligible: Array<{ q: Quest; p: Pick; }> = [];
    const doneRows: SimpleQuestRow[] = [];
    const blockedRows: SimpleQuestRow[] = [];

    for (const q of quests()) {
        if (q.preview || q.userStatus?.claimedAt) continue;
        const done = Boolean(q.userStatus?.completedAt);
        if (done) {
            doneRows.push({
                id: q.id,
                name: questName(q),
                type: (Object.keys(q.config.taskConfigV2?.tasks ?? {})[0] ?? "quest").toLowerCase().replaceAll("_", " "),
                status: S.claiming.has(q.id)
                    ? "Claiming reward..."
                    : S.claimNotes.get(q.id) ?? "Ready to claim",
                expiryText: formatExpiry(expiryOf(q), env.now),
                claiming: S.claiming.has(q.id),
            });
            continue;
        }
        if (expiryOf(q) <= env.now) continue;

        const res = pickTask(q, env);
        if (res.pick) {
            activeEligible.push({ q, p: res.pick });
        } else {
            const forced = pickTask(q, { ...env, mobile: true, unlinked: true, v2: true });
            blockedRows.push({
                id: q.id,
                name: questName(q),
                type: (res.type ?? forced.type ?? "unknown").toLowerCase().replaceAll("_", " "),
                status: res.why,
                expiryText: formatExpiry(expiryOf(q), env.now),
                canForceStart: Boolean(forced.pick),
            });
        }
    }

    activeEligible.sort(rankQuest);

    let videoEta = 0;
    let playEta = 0;
    const queueRows: QueueRow[] = activeEligible.map((item, idx) => {
        const { q, p } = item;
        const r = S.runners.get(q.id);
        const k = key(u, q.id);
        const skip = S.skipped.get(k);
        const lane = laneOf(p.kind);
        const rem = r ? Math.max(0, r.target - r.progress) : remainingOf(q, p);
        if (!skip && !S.paused.has(k)) {
            if (lane === "video") videoEta += rem;
            else playEta += rem;
        }
        const status = r?.status === "running"
            ? r.phase
            : r?.status === "queued"
                ? "queued"
                : skip
                    ? `skipped: ${skip}`
                    : S.paused.has(k)
                        ? "paused manually"
                        : q.userStatus?.enrolledAt
                            ? "enrolled · ready"
                            : "ready";

        return {
            id: q.id,
            order: idx + 1,
            name: questName(q),
            type: p.task.type.toLowerCase().replaceAll("_", " "),
            lane,
            risk: p.risk,
            remainingSec: rem,
            expiryText: formatExpiry(expiryOf(q), env.now),
            enrolled: Boolean(q.userStatus?.enrolledAt),
            status,
            isRunning: Boolean(r),
            canStart: !r,
        };
    });

    const m = mode();
    const totalEtaSec = m === "sequential"
        ? videoEta + playEta
        : m === "parallel"
            ? Math.max(0, ...queueRows.map(r => r.remainingSec))
            : Math.max(videoEta, playEta);

    const summary = susp
        ? "Quest access paused by safety breaker to protect your account."
        : conf
            ? "Questify is enabled. Disable Questify to run Quest Completer safely."
            : S.enrolling
                ? "Preparing and enrolling the next quest with natural pacing..."
                : running
                    ? S.batchActive
                        ? `Smart human queue running (${S.batchDone}/${S.batchTotal} done · ~${clock(totalEtaSec)} left).`
                        : `Working quietly in the background (~${clock(totalEtaSec)} left).`
                    : cd > 0
                        ? `Rate limit cooldown: waiting ${clock(cd / 1000)}.`
                        : stagLeft > 0
                            ? `Natural break between quests: next in ${clock(stagLeft)}.`
                            : warmLeft > 0
                                ? `Quiet startup warmup: checking in ${clock(warmLeft)}.`
                                : queueRows.length > 0
                                    ? `${queueRows.length} quest${queueRows.length === 1 ? "" : "s"} ready in smart order (~${clock(totalEtaSec)} total).`
                                    : S.quests.size === 0
                                        ? "Click Scan to fetch your active Discord quests."
                                        : doneRows.length > 0
                                            ? "All eligible quests completed. Claim your loot in Discord Quests."
                                            : "No eligible quests right now.";

    return {
        stackOk: true,
        profile: String(settings.plain.pacingProfile ?? "stealth"),
        modeLabel: m === "sequential" ? "Solo" : m === "parallel" ? "Parallel" : "Smart Dual-Lane",
        conflict: conf,
        suspText: susp ? susp.toLocaleDateString() : null,
        summary,
        batchActive: S.batchActive,
        batchDone: S.batchDone,
        batchTotal: S.batchTotal,
        eligibleCount: queueRows.length,
        completedCount: doneRows.length,
        totalEtaSec,
        canStop: S.batchActive || S.enrolling || runners.length > 0 || warmLeft > 0 || stagLeft > 0,
        canStartAll: !conf && !susp && queueRows.some(r => r.canStart),
        claimingAll: S.claimingAll,
        runners,
        queueRows,
        doneRows,
        blockedRows,
    };
}
