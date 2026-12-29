import { RestAPI } from "@api/RestAPI";
import {
    activityStreamKey,
    backoff,
    isSnowflake,
    ms,
    normalizeUserStatus,
    pacing,
    parseErr,
    progressOf,
    randomUuidV4,
    round,
    runningIds,
    sec,
    sleep,
    smooth,
    streamKey,
    taskApp,
    taskLive,
    videoSafeCeiling,
} from "./helpers";
import { settings } from "./settings";
import type { CancelToken, ErrInfo, Outcome, Quest, QuestUserStatus, Runner } from "./types";

const locks = new Set<string>();
const revokes = new Set<number>();

export function cancelRevokes(): void {
    for (const t of revokes) clearTimeout(t);
    revokes.clear();
}

const fatal = (e: ErrInfo) => e.suspended || e.forbidden || e.status === 400 || e.status === 401 || e.status === 404;
const isCode = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(v);
const isJwt = (v: unknown): v is string => typeof v === "string" && v.length <= 4096 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(v);
const isTicket = (v: unknown): v is string => typeof v === "string" && v.length <= 4096 && /^[A-Za-z0-9+/=_-]+\.[A-Za-z0-9+/=_-]+(?:\.[A-Za-z0-9+/=_-]+)?$/.test(v);

export interface QuestAccess {
    get(id: string): Quest | undefined;
    mergeStatus(id: string, status: QuestUserStatus | undefined): void;
}

export async function beatOnce(
    q: Quest,
    r: Runner,
    appId: string | undefined,
    sk: string | undefined,
    terminal: boolean,
    access: QuestAccess,
): Promise<{ prog: number | null; done: boolean; err?: ErrInfo; }> {
    const max = terminal ? 1 : 3;
    let last: ErrInfo | undefined;

    for (let k = 1; k <= max; k++) {
        if (r.token.aborted && !terminal) break;
        try {
            const body: Record<string, Equicord.Json> = { terminal };
            if (appId) body.application_id = appId;
            if (sk) body.stream_key = sk;

            const res = await RestAPI.post({
                url: `/quests/${encodeURIComponent(q.id)}/heartbeat`,
                body,
            });
            const status = normalizeUserStatus(res.body);
            access.mergeStatus(q.id, status);
            const live = access.get(q.id) ?? q;
            const v = status?.progress?.[r.task.type]?.value;
            const prog = typeof v === "number" && Number.isFinite(v) ? v : progressOf(live, r.task);
            if (!terminal) r.progress = Math.max(r.progress, prog);
            return { prog, done: Boolean(status?.completedAt || live.userStatus?.completedAt), err: undefined };
        } catch (e) {
            last = parseErr(e);
            if (fatal(last)) return { prog: null, done: false, err: last };
            if (last.rateLimited) {
                const wait = Math.ceil((last.retry ?? 30) * 1000) + 1500;
                if (k < max && wait <= 65e3 && !r.token.aborted) {
                    await sleep(wait, r.token);
                    continue;
                }
                return { prog: null, done: false, err: last };
            }
        }
        if (k < max && !r.token.aborted) await sleep(backoff(k), r.token);
    }
    return { prog: null, done: false, err: last };
}

async function videoTick(
    id: string,
    ts: number,
    token: CancelToken,
    access: QuestAccess,
    max = 2,
): Promise<{ ok: boolean; err?: ErrInfo; }> {
    let last: ErrInfo | undefined;
    for (let k = 1; k <= max; k++) {
        if (token.aborted) break;
        try {
            const res = await RestAPI.post({
                url: `/quests/${encodeURIComponent(id)}/video-progress`,
                body: { timestamp: ts },
            });
            const status = normalizeUserStatus(res.body);
            access.mergeStatus(id, status);
            return { ok: true, err: undefined };
        } catch (e) {
            last = parseErr(e);
            if (fatal(last)) return { ok: false, err: last };
            if (last.rateLimited) {
                const wait = Math.ceil((last.retry ?? 25) * 1000) + 1500;
                if (k < max && wait <= 65e3 && !token.aborted) {
                    await sleep(wait, token);
                    continue;
                }
                return { ok: false, err: last };
            }
            if (k < max) await sleep(backoff(k), token);
        }
    }
    return { ok: false, err: last };
}

export async function runVideo(q: Quest, r: Runner, paint: () => void, access: QuestAccess): Promise<Outcome> {
    const live = access.get(q.id) ?? q;
    if (!live.userStatus?.enrolledAt) return { ok: false, why: "not enrolled" };

    const p = pacing();
    const quick = Boolean(settings.plain.completeVideoQuestsQuicker);
    const saved = progressOf(live, r.task);
    const eMs = Date.parse(live.userStatus.enrolledAt);

    if (quick) {
        let cur = round(Math.max(0, saved));
        r.progress = cur;
        r.phase = "watching";
        paint();

        while (cur < r.target && !r.token.aborted) {
            if ((access.get(live.id) ?? live).userStatus?.completedAt) {
                r.progress = r.target;
                return { ok: true };
            }
            const ceil = videoSafeCeiling(eMs, r.target);
            if (ceil > cur + 0.5) {
                const step = Math.min(r.target, Math.min(ceil, cur + sec([7.0, 0.14, 5.4, 8.8])));
                const res = await videoTick(live.id, round(step), r.token, access, 2);
                if (!res.ok) return { ok: false, err: res.err, why: "video tick rejected" };
                cur = round(step);
                r.progress = Math.min(r.target, cur);
                paint();
                if (cur >= r.target || (access.get(live.id) ?? live).userStatus?.completedAt) break;
                await sleep(ms([1400, 0.25, 900, 2400]), r.token);
            } else {
                await sleep(1000, r.token);
            }
        }
        if (r.token.aborted) return { ok: false };
        r.progress = r.target;
        return { ok: true };
    }

    let shown = round(Math.min(r.target, Math.max(0, saved)));
    let sent = shown;
    r.progress = shown;
    r.phase = "loading video";
    paint();

    if (saved <= 0) await sleep(ms(p.vidWarm), r.token);
    if (r.target - shown <= 0) {
        r.phase = "finishing";
        paint();
        const res = await videoTick(live.id, round(r.target), r.token, access, 3);
        if (res.ok) r.progress = r.target;
        return res.ok ? { ok: true } : { ok: false, err: res.err, why: "video tick failed" };
    }

    r.phase = "watching";
    paint();
    let next = round(sent + sec(p.vidTick));
    let t0 = Date.now();
    // On longer videos (> 60s), allow at most one brief realistic pause (e.g. buffering/checking chat).
    const pauseAt = r.target > 60 && Math.random() < 0.45
        ? round(r.target * (0.28 + Math.random() * 0.44), 2)
        : null;
    let pausedOnce = false;

    while (shown < r.target && !r.token.aborted) {
        await sleep(250, r.token);
        if ((access.get(live.id) ?? live).userStatus?.completedAt) {
            r.progress = r.target;
            return { ok: true };
        }
        const t1 = Date.now();
        const dt = round(Math.max(0, t1 - t0) / 1000);
        t0 = t1;
        shown = round(Math.min(r.target, shown + dt));
        sent = round(Math.min(r.target, sent + dt));
        r.progress = shown;

        if (!pausedOnce && pauseAt !== null && shown >= pauseAt && shown < r.target - 8) {
            pausedOnce = true;
            await sleep(ms(p.microPause), r.token);
            t0 = Date.now();
        }

        if (sent >= next && shown < r.target) {
            const ts = round(Math.min(r.target, next + Math.random() * Math.max(0, sent - next)));
            const res = await videoTick(live.id, ts, r.token, access, 2);
            if (!res.ok) return { ok: false, err: res.err, why: "video tick rejected" };
            next = round(ts + sec(p.vidTick));
        }
    }
    if (r.token.aborted) return { ok: false };

    r.phase = "finishing";
    paint();
    const res = await videoTick(live.id, round(r.target), r.token, access, 3);
    if (res.ok) r.progress = r.target;
    return res.ok ? { ok: true } : { ok: false, err: res.err, why: "final tick failed" };
}

export async function runPlay(q: Quest, r: Runner, paint: () => void, access: QuestAccess): Promise<Outcome> {
    const live = access.get(q.id) ?? q;
    const appId = r.appId ?? taskApp(live, r.task);
    const isConsole = r.task.type === "PLAY_ON_PLAYSTATION" || r.task.type === "PLAY_ON_XBOX";
    if (!appId && !isConsole) return { ok: false, why: "missing app id" };

    const desk = r.task.type === "PLAY_ON_DESKTOP" || r.task.type === "PLAY_ON_DESKTOP_V2";
    if (desk && taskLive(live, r.task, runningIds())) return { ok: false, why: "real game running" };

    const p = pacing();
    r.progress = progressOf(live, r.task);
    r.phase = "launching session";
    paint();

    await sleep(ms(p.vidWarm), r.token);
    if (r.token.aborted) return { ok: false };

    r.phase = "playing";
    paint();

    const tick = setInterval(() => {
        if (!r.token.aborted) r.progress = Math.min(r.target, r.progress + 1);
    }, 1000);

    try {
        let actFallbackKey: string | undefined;
        const skOf = () => (r.task.type === "STREAM_ON_DESKTOP" ? streamKey() : actFallbackKey ?? r.streamKey);

        let sk = skOf();
        if (r.task.type === "STREAM_ON_DESKTOP" && !sk) return { ok: false, why: "no live stream" };

        let b = await beatOnce(live, r, appId, sk, false, access);
        if (b.prog === null && (r.task.type === "PLAY_ACTIVITY" || isConsole) && !sk && !b.err?.suspended) {
            actFallbackKey = activityStreamKey();
            if (actFallbackKey) {
                r.streamKey = actFallbackKey;
                sk = actFallbackKey;
                b = await beatOnce(live, r, appId, sk, false, access);
            }
        }
        if (b.prog === null) {
            const reason = isConsole && (b.err?.forbidden || b.err?.status === 400)
                ? "console presence required by Discord"
                : "heartbeat failed";
            return { ok: false, err: b.err, why: reason };
        }

        let prev = b.prog;
        let stalls = 0;
        while (!r.token.aborted) {
            if (b.done || b.prog >= r.target) {
                r.phase = "finishing";
                paint();
                await beatOnce(access.get(live.id) ?? live, r, appId, skOf(), true, access);
                r.progress = r.target;
                return { ok: true };
            }

            const remMs = Math.max(0, (r.target - b.prog) * 1000);
            await sleep(remMs <= 59e3 ? remMs + ms([2400, 0.25, 1400, 3800]) : ms(p.beat), r.token);

            const cur = access.get(live.id) ?? live;
            if (cur.userStatus?.completedAt) {
                r.progress = r.target;
                return { ok: true };
            }
            if (desk && taskLive(cur, r.task, runningIds())) return { ok: false, why: "yielded to real game" };

            sk = skOf();
            if (r.task.type === "STREAM_ON_DESKTOP" && !sk) return { ok: false, why: "stream ended" };

            b = await beatOnce(cur, r, appId, sk, false, access);
            if (b.prog === null) return { ok: false, err: b.err, why: "heartbeat failed" };

            if (!b.done && b.prog <= prev) {
                if (r.task.type === "PLAY_ACTIVITY" && !actFallbackKey) {
                    actFallbackKey = activityStreamKey();
                    if (actFallbackKey) {
                        r.streamKey = actFallbackKey;
                        continue;
                    }
                }
                if (++stalls >= 2) {
                    await beatOnce(access.get(live.id) ?? live, r, appId, sk, true, access);
                    return { ok: false, stalled: true, why: "stalled, needs real game or fingerprint" };
                }
            } else {
                stalls = 0;
                prev = b.prog;
            }
        }
        return { ok: false };
    } finally {
        clearInterval(tick);
    }
}

async function grantId(appId: string): Promise<string | null> {
    const res = await RestAPI.get({ url: "/oauth2/tokens" });
    if (!Array.isArray(res.body)) return null;
    const hit = (res.body as Array<{ id?: unknown; application?: { id?: unknown; }; }>)
        .find(x => typeof x?.id === "string" && x.application?.id === appId);
    return typeof hit?.id === "string" ? hit.id : null;
}

function deferRevoke(appId: string, delay: number, ok: () => boolean): void {
    const t = setTimeout(async () => {
        revokes.delete(t);
        if (!ok()) return;
        try {
            const id = await grantId(appId);
            if (id && ok()) await RestAPI.del({ url: `/oauth2/tokens/${encodeURIComponent(id)}` });
        } catch {
            // best-effort OAuth cleanup
        }
    }, Math.max(1000, delay));
    revokes.add(t);
}

async function fetchProxyTicket(appId: string): Promise<string | undefined> {
    try {
        const res = await RestAPI.post({
            url: `/applications/${encodeURIComponent(appId)}/proxy-ticket`,
            body: {},
        });
        const ticket = (res.body as { ticket?: unknown; } | undefined)?.ticket;
        return isTicket(ticket) ? ticket : undefined;
    } catch {
        return undefined;
    }
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
    if (!raw || raw.length > 65_536) return null;
    try {
        const v: unknown = JSON.parse(raw);
        return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
        return null;
    }
}

async function submitActivityProgress(
    appId: string,
    authCode: string,
    target: number,
    questId: string,
    ticket: string | undefined,
    instanceId: string,
): Promise<{ ok: boolean; status: number | null; error: string | null; }> {
    if (!isSnowflake(appId) || !isSnowflake(questId) || !isCode(authCode) || !Number.isFinite(target) || target < 0 || target > 86_400) {
        return { ok: false, status: null, error: "invalid params" };
    }

    const origin = new URL(`https://${appId}.discordsays.com/`);
    let referer: string | undefined;
    if (ticket && isTicket(ticket)) {
        const ref = new URL(origin.toString());
        ref.searchParams.set("instance_id", instanceId);
        ref.searchParams.set("platform", "desktop");
        ref.searchParams.set("discord_proxy_ticket", ticket);
        referer = ref.toString();
    }

    const headers = (tok: string): Record<string, string> => ({
        Accept: "application/json, */*",
        "Content-Type": "application/json",
        Origin: origin.origin,
        "X-Auth-Token": tok,
        "X-Discord-Quest-ID": questId,
        ...(referer ? { Referer: referer } : {}),
    });

    let tok: string;
    try {
        const authRes = await fetch(new URL("/.proxy/acf/authorize", origin), {
            method: "POST",
            headers: headers(""),
            body: JSON.stringify({ code: authCode }),
        });
        const raw = await authRes.text();
        if (!authRes.ok) return { ok: false, status: authRes.status, error: `auth http ${authRes.status}` };
        const t = parseJsonObject(raw)?.token;
        if (!isJwt(t)) return { ok: false, status: authRes.status, error: "bad token" };
        tok = t;
    } catch {
        return { ok: false, status: null, error: "auth failed" };
    }

    try {
        const progRes = await fetch(new URL("/.proxy/acf/quest/progress", origin), {
            method: "POST",
            headers: headers(tok),
            body: JSON.stringify({ progress: target, quest_id: questId }),
        });
        const raw = await progRes.text();
        if (progRes.ok && parseJsonObject(raw)?.status === "ok") {
            return { ok: true, status: progRes.status, error: null };
        }
        const safe = [tok, referer, ticket]
            .reduce<string>((acc, secret) => (secret ? acc.replaceAll(secret, "redacted").replaceAll(encodeURIComponent(secret), "redacted") : acc), raw)
            .slice(0, 200);
        return { ok: false, status: progRes.status, error: `progress http ${progRes.status}${safe ? ` ${safe}` : ""}` };
    } catch {
        return { ok: false, status: null, error: "progress failed" };
    }
}

export async function runActivity(
    q: Quest,
    r: Runner,
    uid: string,
    valid: () => boolean,
    paint: () => void,
    access: QuestAccess,
): Promise<Outcome> {
    const appId = r.appId ?? taskApp(q, r.task);
    if (!appId || !isSnowflake(appId)) return { ok: false, why: "missing app id" };

    const lockKey = `${uid}:${appId}`;
    while (locks.has(lockKey) && valid() && !r.token.aborted) {
        await sleep(350, r.token);
    }
    if (!valid() || r.token.aborted) return { ok: false };

    const live = access.get(q.id) ?? q;
    if (live.userStatus?.completedAt) {
        r.progress = r.target;
        return { ok: true };
    }

    const p = pacing();
    locks.add(lockKey);
    let had = true;
    let made = false;
    let queued = false;

    try {
        const dwell = ms(p.dwell);
        const t0 = Date.now();
        r.phase = "in activity";
        paint();

        while (Date.now() - t0 < dwell && !r.token.aborted && valid()) {
            const dt = Date.now() - t0;
            r.progress = round(r.target * smooth(dt / dwell) * 0.85, 3);
            await sleep(Math.min(500, Math.max(60, dwell - dt)), r.token);
            if ((access.get(live.id) ?? live).userStatus?.completedAt) {
                r.progress = r.target;
                return { ok: true };
            }
        }
        if (!valid() || r.token.aborted) return { ok: false };

        r.phase = "authorizing";
        paint();
        had = (await grantId(appId)) !== null;
        if (!valid() || r.token.aborted) return { ok: false };

        const qs = new URLSearchParams({
            client_id: appId,
            response_type: "code",
            scope: "identify applications.entitlements",
            state: "",
        });
        const auth = await RestAPI.post({ url: `/oauth2/authorize?${qs}`, body: { authorize: true } });
        const loc = (auth?.body as { location?: unknown; } | undefined)?.location;
        const code = typeof loc === "string" ? new URL(loc).searchParams.get("code") : null;
        made = Boolean(code);
        if (!code || !valid() || r.token.aborted) return { ok: false, why: "no oauth code" };

        const ticket = await fetchProxyTicket(appId);
        if (!valid() || r.token.aborted) return { ok: false };

        await sleep(ms(p.preSubmit), r.token);
        if (!valid() || r.token.aborted) return { ok: false };

        r.phase = "submitting";
        paint();
        const res = await submitActivityProgress(appId, code, r.target, live.id, ticket, randomUuidV4());
        if (res.ok) {
            r.progress = r.target;
            if (made && !had && settings.plain.revokeActivityOAuth && valid()) {
                queued = true;
                deferRevoke(appId, ms(p.revoke), valid);
            }
            return { ok: true };
        }
        return {
            ok: false,
            err: parseErr({ statusCode: res.status, message: res.error }),
            why: res.error ?? "submit failed",
        };
    } catch (e) {
        const err = parseErr(e);
        return { ok: false, err, why: err.msg ?? "activity error" };
    } finally {
        if (made && !had && !queued && settings.plain.revokeActivityOAuth && valid()) {
            deferRevoke(appId, ms([5500, 0.25, 3000, 9000]), valid);
        }
        locks.delete(lockKey);
    }
}
