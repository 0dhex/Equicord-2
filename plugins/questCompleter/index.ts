import { addContextMenuItem } from "@api/ContextMenu";
import { EquicordDevs } from "@utils/constants";
import definePlugin from "@utils/types";
import {
    armWarmup,
    claimAllRewards,
    claimReward,
    clearSuspension,
    fetchLinkedConnections,
    fetchQuests,
    handleSetting,
    manualStart,
    mergeQuestStatus,
    notifyDone,
    panelState,
    resetSession,
    scanNow,
    startAllSmart,
    startFetchLoop,
    stopAll,
    sync,
    yieldGames,
} from "./completion";
import { normalizeUserStatus, setObservedRunningApps } from "./helpers";
import { onSettingChange, settings } from "./settings";

const SNOWFLAKE_RE = /^\d{17,20}$/;

let syncT: number | null = null;
let live = false;
const cleanups: Array<() => void> = [];

function kick(delay = 1500): void {
    if (!live) return;
    if (syncT !== null) clearTimeout(syncT);
    syncT = setTimeout(() => {
        syncT = null;
        sync();
    }, delay);
}

function extractQuestId(event: Equicord.UiClickEvent): string | null {
    const candidate = [event.value, event.target].find(v => typeof v === "string" && SNOWFLAKE_RE.test(v.trim()));
    return candidate ? candidate.trim() : null;
}

function collectActivityIds(activities: unknown): string[] {
    if (!Array.isArray(activities)) return [];
    const ids: string[] = [];
    for (const act of activities as Array<{ application_id?: unknown; applicationId?: unknown; }>) {
        const id = act?.application_id ?? act?.applicationId;
        if (typeof id === "string" && id) ids.push(id);
    }
    return ids;
}

function buildSettingsStatusNode(): Equicord.UiNode {
    const st = panelState();
    const buttons: Equicord.UiNode[] = [
        {
            type: "button",
            id: "qc-set-start-all",
            label: st.eligibleCount > 0 ? `Start All (${st.eligibleCount})` : "Start All",
            icon: "icons/Play.svg",
            variant: "primary",
            size: "small",
            disabled: !st.canStartAll,
            action: "start-all",
        },
        {
            type: "button",
            id: "qc-set-scan",
            label: "Refresh",
            icon: "icons/Refresh.svg",
            variant: "secondary",
            size: "small",
            action: "scan",
        },
    ];

    if (st.completedCount > 0) {
        buttons.push({
            type: "button",
            id: "qc-set-claim-all",
            label: st.claimingAll ? "Claiming..." : `Claim All (${st.completedCount})`,
            icon: "icons/CheckmarkSmall.svg",
            variant: "positive",
            size: "small",
            disabled: st.claimingAll,
            action: "claim-all",
        });
    }

    if (st.suspText) {
        buttons.push({
            type: "button",
            id: "qc-set-resume-susp",
            label: "Reset Pause",
            variant: "secondary",
            size: "small",
            action: "clear-susp",
        });
    }

    if (st.canStop) {
        buttons.push({
            type: "button",
            id: "qc-set-stop-all",
            label: "Stop",
            variant: "danger_secondary",
            size: "small",
            action: "stop-all",
        });
    }

    return {
        type: "card",
        padding: 10,
        gap: 6,
        bordered: true,
        children: [
            {
                type: "row",
                justify: "between",
                gap: 8,
                wrap: true,
                children: [
                    {
                        type: "stack",
                        gap: 2,
                        children: [
                            { type: "text", text: `${st.profile} · ${st.modeLabel}`, size: 13, weight: 600 },
                            { type: "text", text: st.summary, size: 12, color: "muted" },
                        ],
                    },
                    { type: "row", gap: 6, wrap: true, children: buttons },
                ],
            },
        ],
    };
}

function handleSettingsAction(action: string): void {
    if (action === "start-all") {
        void startAllSmart().finally(() => equicord.refreshSettingsTab());
        return;
    }
    if (action === "scan") {
        void scanNow().finally(() => equicord.refreshSettingsTab());
        return;
    }
    if (action === "claim-all") {
        void claimAllRewards().finally(() => equicord.refreshSettingsTab());
        return;
    }
    if (action === "clear-susp") {
        clearSuspension();
        void scanNow().finally(() => equicord.refreshSettingsTab());
        return;
    }
    if (action === "stop-all") {
        stopAll(true, false);
        equicord.refreshSettingsTab();
    }
}

definePlugin({
    name: "QuestCompleter",
    description: "Automatically enrolls in, completes, and claims Discord quests quietly in smart human-paced order.",
    authors: [EquicordDevs["0dhex"]],
    tags: ["Activity", "Utility", "Customisation"],

    settings,

    settingsAboutComponent() {
        return buildSettingsStatusNode();
    },

    onAboutAction(action: string) {
        handleSettingsAction(action);
    },

    toolboxActions() {
        const st = panelState();
        const actions: Record<string, () => void> = {
            [st.eligibleCount > 0 ? `Start All Quests (${st.eligibleCount})` : "Start All Quests"]: () => {
                void startAllSmart();
            },
            "Scan Quests Now": () => {
                void scanNow().then(() => kick(350));
            },
        };
        if (st.completedCount > 0) {
            actions[`Claim Rewards (${st.completedCount})`] = () => {
                void claimAllRewards();
            };
        }
        if (st.canStop) {
            actions["Stop All Quests"] = () => stopAll(true, false);
        }
        return actions;
    },

    onBeforeRestRequest(request) {
        if (
            request.method === "POST"
            && /\/quests\/[^/]+\/(?:video-progress|heartbeat)(?:$|\?)/.test(request.url)
            && request.body
            && typeof request.body === "object"
            && "stack_trace" in request.body
        ) {
            request.body.stack_trace = "";
        }
    },

    gateway: {
        READY() {
            resetSession();
            startFetchLoop();
            void fetchLinkedConnections();
            void fetchQuests();
            armWarmup();
        },
        QUESTS_USER_STATUS_UPDATE(data: any) {
            const raw = data?.user_status ?? data?.userStatus;
            const id = String(raw?.quest_id ?? raw?.questId ?? "");
            if (id) {
                const status = normalizeUserStatus(raw);
                mergeQuestStatus(id, status);
                notifyDone(id, status?.completedAt, status?.claimedAt);
            }
            kick(1500);
        },
        VOICE_STATE_UPDATE() {
            kick(1200);
        },
    },

    gatewaySend: {
        PRESENCE_UPDATE(data: any) {
            const ids = collectActivityIds(data?.activities);
            setObservedRunningApps(ids);
            if (ids.length > 0) yieldGames(ids);
        },
    },

    start() {
        live = true;
        onSettingChange(key => {
            handleSetting(key);
        });

        cleanups.push(
            addContextMenuItem("quests-entry", {
                id: "qc-complete-quest",
                label: "Complete & Claim Quest",
                icon: "icons/Play.svg",
                onClick(event) {
                    const qid = extractQuestId(event);
                    if (qid) {
                        void manualStart(qid, true);
                    } else {
                        void startAllSmart();
                    }
                },
            }),
            addContextMenuItem("quests-entry", {
                id: "qc-claim-reward",
                label: "Claim Reward",
                icon: "icons/CheckmarkSmall.svg",
                onClick(event) {
                    const qid = extractQuestId(event);
                    if (qid) {
                        void claimReward(qid);
                    } else {
                        void claimAllRewards();
                    }
                },
            }),
            addContextMenuItem("quests-entry", {
                id: "qc-start-all",
                label: "Start All Quests",
                icon: "icons/Quests.svg",
                onClick() {
                    void startAllSmart();
                },
            }),
            addContextMenuItem("quests-entry", {
                id: "qc-stop-all",
                label: "Stop All Quests",
                icon: "icons/CircleXIcon.svg",
                danger: true,
                render() {
                    return panelState().canStop ? {} : null;
                },
                onClick() {
                    stopAll(true, false);
                },
            }),
        );

        startFetchLoop();
        void fetchLinkedConnections();
        void fetchQuests().then(() => {
            if (!live) return;
            armWarmup();
            kick(2000);
        });
    },

    stop() {
        live = false;
        onSettingChange(null);
        if (syncT !== null) {
            clearTimeout(syncT);
            syncT = null;
        }
        while (cleanups.length) cleanups.pop()?.();
        stopAll(true, true);
    },
});
