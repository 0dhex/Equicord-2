import { openModal } from "@utils/modal";
import { showToast } from "@utils/native";
import { resolveGuildTarget } from "./cleaner";
import {
    type CleanJob,
    clearFinishedJobs,
    dismissJob,
    findActiveJobForTarget,
    formatTargetSubtitle,
    getActiveJobs,
    getAllJobs,
    getJob,
    startCleanJob,
    stopJob,
    subscribeJobs,
    togglePauseJob,
} from "./manager";
import { settings } from "./settings";
import type { CleanOptions, CleanStrategy, CleanTarget } from "./types";

const BAR_WIDTH = 420;

let activeModal: Equicord.CustomModalHandle | null = null;
let unsubJobs: (() => void) | null = null;

export function isCleanerModalOpen(): boolean {
    return activeModal !== null;
}

export function closeCleanerModal(): void {
    unsubJobs?.();
    unsubJobs = null;
    activeModal?.close();
    activeModal = null;
}

function formatDuration(seconds: number): string {
    const s = Math.max(0, Math.floor(seconds));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    if (hrs > 0) return `${hrs}h ${mins}m`;
    return mins > 0 ? `${mins}m ${rem}s` : `${rem}s`;
}

function statusVisual(job: CleanJob): { dot: string; label: string; } {
    const p = job.progress;
    if (job.error) return { dot: "danger", label: job.error };
    switch (p.status) {
        case "deleting": {
            const parts = ["Deleting"];
            if (p.ratePerMin && p.ratePerMin > 0) parts.push(`${p.ratePerMin}/min`);
            if (p.etaSeconds && p.etaSeconds > 0) parts.push(`~${formatDuration(p.etaSeconds)} left`);
            return { dot: "positive", label: parts.join(" · ") };
        }
        case "scanning":
            return {
                dot: "brand",
                label: p.lastTimestamp ? `Scanning · ${p.lastTimestamp.slice(0, 10)}` : "Scanning messages...",
            };
        case "indexing":
            return { dot: "brand", label: `Indexing · ${p.retrySeconds ?? 3}s` };
        case "paused":
            return { dot: "warn", label: "Paused" };
        case "rate_limited":
            return { dot: "danger", label: `Rate limit · resuming in ${p.retrySeconds ?? 4}s` };
        case "done":
            return {
                dot: "positive",
                label: p.deleted > 0 ? `Done · ${p.deleted.toLocaleString()} deleted` : "Done · nothing to delete",
            };
        case "stopped":
            return { dot: "muted", label: "Stopped" };
        case "error":
            return { dot: "danger", label: "Error" };
    }
}

function metricColumn(label: string, value: string, color: string): Equicord.UiNode {
    return {
        type: "stack",
        gap: 2,
        flexGrow: 1,
        children: [
            { type: "text", text: label, size: 11, weight: 600, color: "muted" },
            { type: "text", text: value, size: 15, weight: 700, color },
        ],
    };
}

function buildProgressBar(percent: number | null, status: CleanJob["progress"]["status"]): Equicord.UiNode {
    const fillColor = status === "rate_limited" || status === "error"
        ? "danger"
        : status === "paused"
            ? "warn"
            : status === "done" || status === "deleting"
                ? "positive"
                : "brand";
    const fillWidth = percent === null
        ? Math.round(BAR_WIDTH * 0.28)
        : Math.max(percent > 0 ? 6 : 0, Math.round((BAR_WIDTH * percent) / 100));

    return {
        type: "row",
        height: 6,
        width: BAR_WIDTH,
        radius: 3,
        background: "surface",
        overflowHidden: true,
        children: fillWidth > 0
            ? [{
                type: "row",
                height: 6,
                width: fillWidth,
                radius: 3,
                background: fillColor,
                children: [],
            }]
            : [],
    };
}

function buildJobBlock(job: CleanJob, showInlineControls: boolean): Equicord.UiNode {
    const p = job.progress;
    const vis = statusVisual(job);
    const elapsedSec = Math.floor(((job.finishedAt ?? Date.now()) - job.startedAt) / 1000);
    const targetCount = job.options.maxDelete > 0 ? job.options.maxDelete : p.estimatedTotal;
    const percent = p.status === "done"
        ? 100
        : targetCount && targetCount > 0
            ? Math.min(100, Math.round((p.deleted / targetCount) * 100))
            : null;

    const rightCounter = percent !== null
        ? `${percent}%`
        : `${p.scanned.toLocaleString()} scanned`;

    const children: Equicord.UiNode[] = [
        {
            type: "row",
            justify: "between",
            align: "center",
            gap: 8,
            children: [
                {
                    type: "row",
                    gap: 8,
                    align: "center",
                    flexGrow: 1,
                    children: [
                        { type: "dot", color: vis.dot, size: 8 },
                        {
                            type: "stack",
                            gap: 1,
                            flexGrow: 1,
                            children: [
                                { type: "text", text: formatTargetSubtitle(job.target), size: 14, weight: 600, color: "text" },
                                { type: "text", text: vis.label, size: 12, color: job.error ? "danger" : "muted" },
                            ],
                        },
                    ],
                },
                { type: "text", text: rightCounter, size: 12, weight: 600, color: "muted" },
            ],
        },
        buildProgressBar(percent, p.status),
        {
            type: "row",
            gap: 12,
            paddingY: 4,
            children: [
                metricColumn("Deleted", p.deleted.toLocaleString(), p.deleted > 0 ? "positive" : "text"),
                { type: "divider", vertical: true, height: 28 },
                metricColumn("Skipped", p.skipped.toLocaleString(), "muted"),
                { type: "divider", vertical: true, height: 28 },
                metricColumn("Failed", p.failed.toLocaleString(), p.failed > 0 ? "danger" : "muted"),
                { type: "divider", vertical: true, height: 28 },
                metricColumn("Elapsed", formatDuration(elapsedSec), "text"),
            ],
        },
    ];

    if (showInlineControls) {
        const btns: Equicord.UiNode[] = job.active
            ? [
                {
                    type: "button",
                    id: `mc-pause-${job.id}`,
                    label: job.isPaused ? "Resume" : "Pause",
                    variant: "secondary",
                    size: "small",
                    action: `pause:${job.id}`,
                },
                {
                    type: "button",
                    id: `mc-stop-${job.id}`,
                    label: "Stop",
                    variant: "danger_secondary",
                    size: "small",
                    action: `stop:${job.id}`,
                },
            ]
            : [{
                type: "button",
                id: `mc-dismiss-${job.id}`,
                label: "Clear",
                variant: "secondary",
                size: "small",
                action: `dismiss:${job.id}`,
            }];

        children.push({ type: "row", justify: "end", gap: 6, children: btns });
    }

    return {
        type: "stack",
        gap: 10,
        padding: 12,
        radius: 8,
        background: "surface",
        children,
    };
}

export function openCleanerModal(initialTarget?: CleanTarget, initialTab?: "setup" | "jobs"): void {
    closeCleanerModal();

    const defaults = settings.plain;
    const allAtOpen = getAllJobs();
    const activeAtOpen = getActiveJobs();

    let tab: "setup" | "jobs" = initialTab
        ?? (!initialTarget || activeAtOpen.length > 0 ? "jobs" : "setup");
    let focusedJobId: string | null = activeAtOpen[0]?.id ?? allAtOpen[0]?.id ?? null;

    const canChooseGuildScope = Boolean(initialTarget && initialTarget.kind === "channel" && initialTarget.guild);
    let scope: "channel" | "guild" = initialTarget?.kind ?? "channel";
    let strategy: CleanStrategy = defaults.defaultStrategy === "history" ? "history" : "smart";
    let maxDeleteInput = "";
    let olderThanInput = "";
    let containsText = "";
    let skipPinned = Boolean(defaults.skipPinnedByDefault);
    let onlyWithAttachments = false;
    let onlyWithLinks = false;
    let formError: string | null = null;
    let closed = false;
    let suppressCloseToast = false;

    const getActiveTarget = (): CleanTarget | null => {
        if (!initialTarget) return null;
        return scope === "guild" && initialTarget.kind === "channel" && initialTarget.guild
            ? resolveGuildTarget(initialTarget.guild)
            : initialTarget;
    };

    const getParsedLimits = () => {
        const maxDelete = Number.parseInt(maxDeleteInput.trim() || "0", 10);
        const olderThanDays = Number.parseInt(olderThanInput.trim() || "0", 10);
        const invalid = Number.isNaN(maxDelete) || maxDelete < 0 || Number.isNaN(olderThanDays) || olderThanDays < 0;
        return { maxDelete, olderThanDays, invalid };
    };

    const renderSetupView = (): Equicord.UiNode => {
        const target = getActiveTarget();
        if (!target) {
            return {
                type: "stack",
                align: "center",
                paddingY: 28,
                children: [{ type: "text", text: "Open a channel or DM to start cleaning.", size: 13, color: "muted" }],
            };
        }

        const rows: Equicord.UiNode[] = [
            {
                type: "row",
                justify: "between",
                align: "center",
                gap: 10,
                paddingX: 12,
                paddingY: 10,
                radius: 8,
                background: "surface",
                children: [
                    {
                        type: "row",
                        gap: 8,
                        align: "center",
                        flexGrow: 1,
                        children: [
                            { type: "icon", icon: target.kind === "guild" ? "icons/Server.svg" : "icons/Trash.svg", size: 16, color: "brand" },
                            { type: "text", text: formatTargetSubtitle(target), size: 14, weight: 600, color: "text" },
                        ],
                    },
                    ...(canChooseGuildScope
                        ? [{
                            type: "row" as const,
                            gap: 4,
                            children: [
                                {
                                    type: "button" as const,
                                    id: "mc-scope-channel",
                                    label: "Channel",
                                    variant: (scope === "channel" ? "primary" : "secondary") as "primary" | "secondary",
                                    size: "small" as const,
                                    action: "scope:channel",
                                },
                                {
                                    type: "button" as const,
                                    id: "mc-scope-guild",
                                    label: "Server",
                                    variant: (scope === "guild" ? "primary" : "secondary") as "primary" | "secondary",
                                    size: "small" as const,
                                    action: "scope:guild",
                                },
                            ],
                        }]
                        : []),
                ],
            },
        ];

        if (formError) {
            rows.push({ type: "notice", color: "danger", text: formError });
        }

        if (target.kind === "channel") {
            rows.push({
                type: "row",
                justify: "between",
                align: "center",
                gap: 8,
                children: [
                    { type: "text", text: "Scan mode", size: 13, weight: 600, color: "text" },
                    {
                        type: "row",
                        gap: 6,
                        children: [
                            {
                                type: "button",
                                id: "mc-mode-smart",
                                label: "Smart Search",
                                variant: strategy === "smart" ? "primary" : "secondary",
                                size: "small",
                                action: "strategy:smart",
                            },
                            {
                                type: "button",
                                id: "mc-mode-history",
                                label: "Full History",
                                variant: strategy === "history" ? "primary" : "secondary",
                                size: "small",
                                action: "strategy:history",
                            },
                        ],
                    },
                ],
            });
        }

        rows.push(
            {
                type: "row",
                gap: 10,
                children: [
                    {
                        type: "stack",
                        gap: 4,
                        flexGrow: 1,
                        children: [
                            { type: "text", text: "Max messages", size: 12, weight: 600, color: "muted" },
                            {
                                type: "input",
                                id: "mc-max-delete",
                                value: maxDeleteInput,
                                placeholder: "All",
                                action: "maxDelete",
                            },
                        ],
                    },
                    {
                        type: "stack",
                        gap: 4,
                        flexGrow: 1,
                        children: [
                            { type: "text", text: "Older than (days)", size: 12, weight: 600, color: "muted" },
                            {
                                type: "input",
                                id: "mc-older-than",
                                value: olderThanInput,
                                placeholder: "Any age",
                                action: "olderThan",
                            },
                        ],
                    },
                ],
            },
            {
                type: "stack",
                gap: 4,
                children: [
                    { type: "text", text: "Keyword filter", size: 12, weight: 600, color: "muted" },
                    {
                        type: "input",
                        id: "mc-contains",
                        value: containsText,
                        placeholder: "Optional — match messages containing text",
                        action: "containsText",
                    },
                ],
            },
            { type: "divider" },
            {
                type: "row",
                gap: 16,
                wrap: true,
                children: [
                    { type: "checkbox", label: "Skip pinned", value: skipPinned, action: "skipPinned" },
                    { type: "checkbox", label: "Attachments only", value: onlyWithAttachments, action: "onlyAttachments" },
                    { type: "checkbox", label: "Links only", value: onlyWithLinks, action: "onlyLinks" },
                ],
            },
            {
                type: "text",
                text: "Only your own messages are deleted. Closing while running continues in the background.",
                size: 11,
                color: "muted",
            },
        );

        return { type: "stack", gap: 12, children: rows };
    };

    const renderJobsView = (): Equicord.UiNode => {
        const list = getAllJobs();
        if (list.length === 0) {
            return {
                type: "stack",
                align: "center",
                paddingY: 28,
                children: [{ type: "text", text: "No active clean jobs.", size: 13, color: "muted" }],
            };
        }

        const focused = (focusedJobId ? getJob(focusedJobId) : undefined) ?? list[0];
        const singleActive = list.length === 1 && focused.active;
        const blocks = list.map(job => buildJobBlock(job, !singleActive));

        if (list.some(j => !j.active)) {
            blocks.push({
                type: "row",
                justify: "end",
                children: [{
                    type: "button",
                    id: "mc-clear-finished",
                    label: "Clear finished",
                    variant: "secondary",
                    size: "small",
                    action: "clear-finished",
                }],
            });
        }

        return list.length <= 2
            ? { type: "stack", gap: 10, children: blocks }
            : { type: "scroll", id: "mc-jobs-scroll", maxHeight: 360, gap: 10, children: blocks };
    };

    const renderBody = (): Equicord.UiNode => {
        const list = getAllJobs();
        const activeCount = getActiveJobs().length;
        const showTabs = Boolean(initialTarget) && list.length > 0;
        const effectiveTab: "setup" | "jobs" = !initialTarget ? "jobs" : showTabs ? tab : "setup";

        const children: Equicord.UiNode[] = [];
        if (showTabs) {
            children.push({
                type: "tabs",
                items: [
                    { id: "setup", label: "New Sweep" },
                    { id: "jobs", label: activeCount > 0 ? `Active (${activeCount})` : `Recent (${list.length})` },
                ],
                active: effectiveTab,
                action: "tab",
            });
        }

        children.push(effectiveTab === "jobs" ? renderJobsView() : renderSetupView());
        return { type: "stack", gap: 12, children };
    };

    const renderFooter = (): Equicord.CustomModalFooterButton[] => {
        const list = getAllJobs();
        const activeList = getActiveJobs();
        const showTabs = Boolean(initialTarget) && list.length > 0;
        const effectiveTab: "setup" | "jobs" = !initialTarget ? "jobs" : showTabs ? tab : "setup";

        if (effectiveTab === "jobs") {
            if (activeList.length === 1) {
                const job = activeList[0];
                return [
                    {
                        id: "mc-bg",
                        label: "Background",
                        icon: "icons/PanelClosed.svg",
                        variant: "secondary",
                        action: "background",
                    },
                    {
                        id: "mc-footer-pause",
                        label: job.isPaused ? "Resume" : "Pause",
                        variant: "secondary",
                        action: `pause:${job.id}`,
                    },
                    {
                        id: "mc-footer-stop",
                        label: "Stop",
                        variant: "critical-primary",
                        action: `stop:${job.id}`,
                    },
                ];
            }
            if (activeList.length > 1) {
                return [{
                    id: "mc-bg",
                    label: "Run in Background",
                    icon: "icons/PanelClosed.svg",
                    variant: "primary",
                    action: "background",
                }];
            }
            return [{ id: "mc-close", label: "Close", variant: "secondary", action: "__eq_close__" }];
        }

        const { invalid } = getParsedLimits();
        return [
            { id: "mc-cancel", label: "Cancel", variant: "secondary", action: "__eq_close__" },
            {
                id: "mc-start-bg",
                label: "Background",
                icon: "icons/PanelClosed.svg",
                variant: "secondary",
                disabled: invalid || !initialTarget,
                action: "start-bg",
            },
            {
                id: "mc-start",
                label: "Delete Messages",
                variant: "critical-primary",
                disabled: invalid || !initialTarget,
                action: "start",
            },
        ];
    };

    const repaint = () => {
        if (closed || !modal) return;
        modal.update({
            title: "Message Cleaner",
            body: renderBody(),
            footer: renderFooter(),
        });
    };

    const launchSweep = (minimize: boolean) => {
        const { maxDelete, olderThanDays, invalid } = getParsedLimits();
        const target = getActiveTarget();
        if (!target || invalid) {
            formError = "Enter a valid number (0 or higher).";
            repaint();
            return;
        }
        const existing = findActiveJobForTarget(target);
        if (existing) {
            focusedJobId = existing.id;
            tab = "jobs";
            showToast?.(`Already cleaning ${formatTargetSubtitle(target)}.`, "info");
            repaint();
            return;
        }
        formError = null;
        const effectiveStrategy: CleanStrategy = target.kind === "guild" ? "smart" : strategy;
        const options: CleanOptions = {
            strategy: effectiveStrategy,
            maxDelete,
            skipPinned,
            containsText,
            onlyWithAttachments,
            onlyWithLinks,
            olderThanDays,
            deleteDelayMs: Number(settings.plain.deleteDelayMs) || 1000,
            searchDelayMs: Number(settings.plain.searchDelayMs) || 750,
            adaptiveSpeed: Boolean(settings.plain.adaptiveSpeed),
        };
        const job = startCleanJob(target, options, isCleanerModalOpen);
        focusedJobId = job.id;
        if (minimize) {
            suppressCloseToast = true;
            closeCleanerModal();
            showToast?.("Cleaning in the background. Click the trash icon to check progress.", "info");
            return;
        }
        tab = "jobs";
        repaint();
    };

    const modal = openModal({
        title: "Message Cleaner",
        size: "md",
        body: renderBody(),
        footer: renderFooter(),
        onAction(action: string, value?: string) {
            if (action.startsWith("tab:")) {
                tab = action.slice(4) === "jobs" ? "jobs" : "setup";
                repaint();
                return;
            }
            if (action === "tab") {
                tab = value === "jobs" ? "jobs" : "setup";
                repaint();
                return;
            }
            if (action === "scope:channel" || action === "scope:guild") {
                scope = action === "scope:guild" ? "guild" : "channel";
                repaint();
                return;
            }
            if (action === "strategy:smart" || action === "strategy:history") {
                strategy = action === "strategy:history" ? "history" : "smart";
                repaint();
                return;
            }
            if (action === "maxDelete") {
                maxDeleteInput = value ?? "";
                formError = null;
                repaint();
                return;
            }
            if (action === "olderThan") {
                olderThanInput = value ?? "";
                formError = null;
                repaint();
                return;
            }
            if (action === "containsText") {
                containsText = value ?? "";
                repaint();
                return;
            }
            if (action === "skipPinned") {
                skipPinned = !skipPinned;
                repaint();
                return;
            }
            if (action === "onlyAttachments") {
                onlyWithAttachments = !onlyWithAttachments;
                repaint();
                return;
            }
            if (action === "onlyLinks") {
                onlyWithLinks = !onlyWithLinks;
                repaint();
                return;
            }
            if (action === "start") {
                launchSweep(false);
                return;
            }
            if (action === "start-bg") {
                launchSweep(true);
                return;
            }
            if (action === "background") {
                suppressCloseToast = true;
                closeCleanerModal();
                showToast?.("Cleaning continues in the background. Click the trash icon to reopen.", "info");
                return;
            }
            if (action === "clear-finished") {
                clearFinishedJobs();
                repaint();
                return;
            }
            if (action.startsWith("pause:")) {
                togglePauseJob(action.slice("pause:".length));
                return;
            }
            if (action.startsWith("stop:")) {
                stopJob(action.slice("stop:".length));
                return;
            }
            if (action.startsWith("dismiss:")) {
                dismissJob(action.slice("dismiss:".length));
                if (getAllJobs().length === 0 && initialTarget) tab = "setup";
                repaint();
            }
        },
        onClose() {
            closed = true;
            unsubJobs?.();
            unsubJobs = null;
            if (activeModal === modal) activeModal = null;
            if (!suppressCloseToast) {
                const running = getActiveJobs();
                if (running.length > 0) {
                    showToast?.(
                        `Cleaning continues in the background (${running.length} active). Click the trash icon to reopen.`,
                        "info",
                    );
                }
            }
        },
    });

    activeModal = modal;
    unsubJobs = subscribeJobs(() => {
        repaint();
    });
}
