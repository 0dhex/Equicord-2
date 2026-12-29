import { showNotification } from "@api/Notifications";
import { openChannel, showToast } from "@utils/native";
import { PauseController, runMessageCleaner } from "./cleaner";
import { settings } from "./settings";
import { CancelToken, type CleanOptions, type CleanProgress, type CleanTarget } from "./types";

export interface CleanJob {
    readonly id: string;
    readonly target: CleanTarget;
    readonly options: CleanOptions;
    readonly startedAt: number;
    finishedAt: number | null;
    progress: CleanProgress;
    error: string | null;
    readonly token: CancelToken;
    readonly pauser: PauseController;
    isPaused: boolean;
    active: boolean;
}

const MAX_RECENT_JOBS = 8;
let nextJobSeq = 1;
const jobs = new Map<string, CleanJob>();
const listeners = new Set<() => void>();
let tickTimer: number | null = null;

function notifyListeners(): void {
    for (const fn of listeners) {
        try {
            fn();
        } catch {
            // ignore UI listener errors
        }
    }
}

function syncTickTimer(): void {
    const hasActive = getActiveJobs().length > 0;
    if (hasActive && tickTimer === null) {
        tickTimer = setInterval(() => {
            if (getActiveJobs().length === 0) {
                if (tickTimer !== null) clearInterval(tickTimer);
                tickTimer = null;
                return;
            }
            notifyListeners();
        }, 1000);
    } else if (!hasActive && tickTimer !== null) {
        clearInterval(tickTimer);
        tickTimer = null;
    }
}

function pruneOldJobs(): void {
    if (jobs.size <= MAX_RECENT_JOBS) return;
    for (const [id, job] of Array.from(jobs.entries())) {
        if (jobs.size <= MAX_RECENT_JOBS) break;
        if (!job.active) jobs.delete(id);
    }
}

export function subscribeJobs(fn: () => void): () => void {
    listeners.add(fn);
    return () => {
        listeners.delete(fn);
    };
}

export function getAllJobs(): CleanJob[] {
    return Array.from(jobs.values()).sort((a, b) => {
        if (a.active !== b.active) return a.active ? -1 : 1;
        return b.startedAt - a.startedAt;
    });
}

export function getActiveJobs(): CleanJob[] {
    return Array.from(jobs.values()).filter(j => j.active);
}

export function getJob(id: string): CleanJob | undefined {
    return jobs.get(id);
}

export function targetKey(target: CleanTarget): string {
    return target.kind === "guild" ? `guild:${target.guild.id}` : `channel:${target.channel.id}`;
}

export function findActiveJobForTarget(target: CleanTarget): CleanJob | undefined {
    const key = targetKey(target);
    for (const job of jobs.values()) {
        if (job.active && targetKey(job.target) === key) return job;
    }
    return undefined;
}

export function formatTargetSubtitle(target: CleanTarget): string {
    return target.kind === "channel" && target.guild
        ? `${target.guild.name || target.guild.id} / ${target.label}`
        : target.label;
}

export function startCleanJob(target: CleanTarget, options: CleanOptions, isModalOpen: () => boolean): CleanJob {
    const id = `job-${nextJobSeq++}`;
    const token = new CancelToken();
    const pauser = new PauseController();

    const job: CleanJob = {
        id,
        target,
        options,
        startedAt: Date.now(),
        finishedAt: null,
        progress: {
            status: "scanning",
            deleted: 0,
            skipped: 0,
            failed: 0,
            scanned: 0,
            estimatedTotal: null,
            ratePerMin: 0,
            etaSeconds: null,
        },
        error: null,
        token,
        pauser,
        isPaused: false,
        active: true,
    };

    jobs.set(id, job);
    pruneOldJobs();
    syncTickTimer();
    notifyListeners();

    void runMessageCleaner({
        target,
        options,
        token,
        pauseController: pauser,
        onProgress(next) {
            job.progress = next;
            notifyListeners();
        },
    })
        .then(finalState => {
            job.progress = finalState;
            job.active = false;
            job.isPaused = false;
            job.finishedAt = Date.now();
            syncTickTimer();
            notifyListeners();

            const place = formatTargetSubtitle(target);
            if (finalState.status === "stopped") {
                showToast?.(`Stopped cleaning ${place} (${finalState.deleted.toLocaleString()} deleted).`, "info");
                return;
            }

            const summary = finalState.deleted > 0
                ? `Deleted ${finalState.deleted.toLocaleString()} messages in ${place}.`
                : `No matching messages found in ${place}.`;

            if (!isModalOpen() && settings.plain.notifyInBackground) {
                showNotification({
                    title: "Message Cleaner Finished",
                    body: summary,
                    onClick() {
                        if (target.kind === "channel") {
                            openChannel?.(target.channel.id, target.guild?.id ?? null);
                        }
                    },
                });
            } else {
                showToast?.(summary, "success");
            }
        })
        .catch((error: unknown) => {
            job.error = error instanceof Error ? error.message : "Failed to clean messages.";
            job.progress = { ...job.progress, status: "error", etaSeconds: null };
            job.active = false;
            job.isPaused = false;
            job.finishedAt = Date.now();
            syncTickTimer();
            notifyListeners();
            showToast?.(`Message Cleaner: ${job.error}`, "critical");
        });

    return job;
}

export function togglePauseJob(id: string): void {
    const job = jobs.get(id);
    if (!job || !job.active) return;
    const next = !job.pauser.isPaused();
    job.pauser.setPaused(next);
    job.isPaused = next;
    notifyListeners();
}

export function stopJob(id: string): void {
    const job = jobs.get(id);
    if (!job || !job.active) return;
    job.token.abort();
    notifyListeners();
}

export function dismissJob(id: string): void {
    const job = jobs.get(id);
    if (!job || job.active) return;
    jobs.delete(id);
    notifyListeners();
}

export function clearFinishedJobs(): void {
    for (const [id, job] of Array.from(jobs.entries())) {
        if (!job.active) jobs.delete(id);
    }
    notifyListeners();
}

export function stopAllJobs(): void {
    for (const job of jobs.values()) {
        if (job.active) job.token.abort();
    }
    if (tickTimer !== null) {
        clearInterval(tickTimer);
        tickTimer = null;
    }
    jobs.clear();
    notifyListeners();
}
