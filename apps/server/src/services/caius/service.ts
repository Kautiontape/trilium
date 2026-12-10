/**
 * The Caius operations, shared by the `caius_*` tools and the `/api/caius/*` routes. Each one
 * composes the `@triliumnext/caius` library the way the Caius CLI does for its Trilium commands,
 * takes input its caller has validated against `schemas.ts`, and runs under `withCaiusLock`. The
 * entry points never call one another, since the lock is not re-entrant. Each store write commits
 * in its own transaction behind a compare-and-swap, and gives any list item without an id one.
 *
 * Items of accept, dismiss, set state, set area, reword and forward can carry the `expectedBlobId` of their note,
 * which the routes accept and the tools don't: an item whose note has changed since is skipped as
 * `stale` with the note's current `blobId`, and the library never sees it.
 */

import {
    acceptTasks,
    addTasks,
    BLOCK_NAMES,
    caiusClock,
    clockOverride,
    closedKeys,
    dayCapacity,
    daysLate,
    DEFAULT_WORK_END,
    diffSummary,
    dismissTasks,
    duplicateWarnings,
    effectiveRollover,
    ensureListItemIds,
    findPeriodNote,
    forwardTasks,
    gatherContext,
    isoWeekKey,
    isPeriodKey,
    keysOf,
    label,
    listItemsWithoutIds,
    liveKeys,
    loadJournal,
    loadStateSymbols,
    meetingLines,
    readJiraProjects,
    readRhythm,
    removeTasks,
    type NoteStore,
    openTasks,
    type OpenTask,
    originIn,
    parseSource,
    periodLabel,
    type PeriodKind,
    presentResult,
    readDuplicatePlans,
    readPlan,
    scanDocs,
    placeTasks,
    rewordTasks,
    setAreas,
    setEstimates,
    setKeyConfig,
    setMeetings,
    setStates,
    type StateAction,
    type StoreNote,
    suggestedTasks,
    taskKeys,
    type TaskOrigin,
    taskRef,
    TRILIUM_CONFIG,
    withArea,
    withListItemIds,
    workdayNow
} from "@triliumnext/caius";
import { becca, date_utils as dateUtils, markdownExportService, markdownImportService } from "@triliumnext/core";
import { t } from "i18next";

import {
    type AcceptInput,
    type AddInput,
    type ApplyInput,
    type AssignIdsInput,
    type BriefWriteInput,
    type ContextAddInput,
    type ContextInput,
    type ContextKeepInput,
    DEFAULT_OPEN_LIMIT,
    type DismissInput,
    type ExplainInput,
    type FinishedInput,
    type ForwardInput,
    type HeaderInput,
    type InputsInput,
    type InputsToolInput,
    type MeetingsInput,
    type NudgeInput,
    type OpenInput,
    type PlanApplyInput,
    type PlanDayInput,
    type PlanInput,
    type PlaceInput,
    type RemoveInput,
    type RewordInput,
    type SetAreaInput,
    type SetEstimateInput,
    type SetStateInput,
    type ShowInput,
    type SkipCatchupInput,
    type StartDayInput,
    type WindDownApplyInput,
    type WindDownInput
} from "./schemas.js";
import { type ApplyDeps, planApply, windDownApply } from "./apply.js";
import { blockFor } from "./filing.js";
import { DECLINED_LABEL, type DrawnNames, drawnNamesOf, findBrief, PLANNED_AT_LABEL, STARTED_LABEL, WOUND_DOWN_LABEL, writeBrief } from "./brief.js";
import { catchupOf, type DayFrame, type DayRead, dayLabels, dayPeriods, drawnTitle, failedCalendar, groupCells, groupsFrom, listPicks, mainTasks, notToday, planDay, rolloverOf, type Standing, type StepDeps, windDown, withTaken, workBlocks } from "./daily.js";
import { dayCapacityOf, statedFocus } from "./day-read.js";
import { createFeedCache, readCalendar } from "./inputs/calendar.js";
import { type CaiusInputs, isInputWarning, readInputs } from "./inputs/index.js";
import { readTicket, type TicketCard, type TicketError } from "./inputs/jira.js";
import type { CalendarEvent, InputError } from "./inputs/types.js";
import { refOf } from "./refs.js";
import { createBeccaStore, withCaiusLock as lockAlone } from "./store.js";
import { showView } from "./views.js";
import { type DayWeather, fetchDayWeather } from "./weather.js";
import { clockText, contextAddOn, contextKeepOn, drawHeader, finishedOn, localIso, skipCatchupOn, startDayOn, TERRAIN_TITLE } from "./writes.js";

export { routeInputs } from "./schemas.js";

/** How long a `caius_inputs` answer is reused for the same day and Context. */
export const INPUTS_TTL_MS = 15 * 60_000;

/** How long a failed calendar read for a day is reused before the feeds are read again. */
export const CALENDAR_RETRY_MS = 60_000;

export type InputsReader = (input: InputsInput) => Promise<CaiusInputs>;

export type TicketReader = (key: string) => Promise<TicketCard | TicketError>;

/** The calendar half of `caius_inputs` alone, for one day. */
export type CalendarReader = (date: string) => Promise<{ events: CalendarEvent[]; errors: InputError[] }>;

/** The label of the standing note, "How I work". */
const STANDING_LABEL = "assistantContext";

const STATE_ACTION: Record<"done" | "doing" | "cancelled", StateAction> = {
    done: "done",
    doing: "start",
    cancelled: "drop"
};

export function createCaiusService(
    baseStore: NoteStore = createBeccaStore(),
    weatherOf: (latitude: number, longitude: number, date: string) => Promise<DayWeather | undefined> = fetchDayWeather,
    inputsOf: InputsReader = (input) => readInputs(input),
    clockMs: () => number = Date.now,
    ticketOf: TicketReader = (key) => readTicket({ fetch: globalThis.fetch, env: process.env, now: () => new Date() }, key),
    calendarOf?: CalendarReader
) {
    const store = withListItemIds(baseStore);
    const inputsCache = new Map<string, { at: number; inputs: CaiusInputs }>();
    const ticketCache = new Map<string, { at: number; card: TicketCard }>();
    const calendarCache = new Map<string, { at: number; ttl: number; calendar: Awaited<ReturnType<CalendarReader>> }>();
    const feeds = createFeedCache(clockMs, INPUTS_TTL_MS);
    const readDayCalendar: CalendarReader = calendarOf ?? ((date) => readCalendar({ fetch: globalThis.fetch, env: process.env, feeds }, date));

    let jiraLine: { html: string; projects: string[] } | undefined;

    /**
     * `store.ts`'s `withCaiusLock`, then `syncKeys()` as the first step under the lock, so every
     * entry point derives task keys from the same `setKeyConfig()` and no call site sets it.
     */
    function withCaiusLock<T>(name: string, run: () => Promise<T>): Promise<T> {
        return lockAlone(name, async () => {
            await syncKeys();
            return run();
        });
    }

    /**
     * Sets the key config from the standing note's `Jira:` line and `JIRA_BASE_URL`. The site comes
     * from the environment on every call; a failed read keeps the last projects, and the line is
     * parsed again only when the note's HTML changed.
     */
    async function syncKeys(): Promise<void> {
        const found = await standingHtml().catch(() => undefined);
        if (found && "html" in found) {
            if (jiraLine?.html !== found.html) {
                jiraLine = { html: found.html, projects: readJiraProjects(markdownExportService.toMarkdown(found.html)) };
            }
        } else if (found) {
            jiraLine = undefined;
        }
        const site = process.env.JIRA_BASE_URL?.replace(/\/+$/, "");
        setKeyConfig({ projects: jiraLine?.projects ?? [], browseBase: site ? `${site}/browse/` : null });
    }

    /** The standing note (`#assistantContext`) as markdown. */
    async function readStanding(): Promise<Standing> {
        const found = await standingHtml();
        return "html" in found ? { markdown: markdownExportService.toMarkdown(found.html) } : { markdown: null, missing: found.missing };
    }

    /** The standing note's HTML, or why there is none to read. */
    async function standingHtml(): Promise<{ html: string } | { missing: string }> {
        const [ note ] = (await store.search(`#${STANDING_LABEL}`)).filter((n) => n.attributes.some((a) => a.type === "label" && a.name === STANDING_LABEL));
        if (!note) {
            return { missing: t("caius.daily.standing_missing") };
        }
        if (note.type !== "text" || note.isProtected) {
            return { missing: t("caius.daily.standing_unreadable") };
        }
        return { html: await store.content(note.noteId) };
    }

    /**
     * `caius_inputs` through `inputsOf`. An answer for the same input is reused for `INPUTS_TTL_MS`,
     * timed on the real clock since `CAIUS_NOW` stands still, unless a source failed; `refresh`
     * fetches again.
     */
    async function cachedInputs(input: InputsInput, refresh = false): Promise<CaiusInputs> {
        const key = JSON.stringify(input);
        const hit = inputsCache.get(key);
        if (!refresh && hit && clockMs() - hit.at < INPUTS_TTL_MS) {
            return hit.inputs;
        }
        const inputs = await inputsOf(input);
        for (const [ old, entry ] of inputsCache) {
            if (clockMs() - entry.at >= INPUTS_TTL_MS) inputsCache.delete(old);
        }
        // An answer missing a source is fetched again next time, so the source can come back, and
        // an older answer is not served after it.
        if (inputs.errors.every((e) => isInputWarning(e.error))) {
            inputsCache.set(key, { at: clockMs(), inputs });
        } else {
            inputsCache.delete(key);
        }
        return inputs;
    }

    /**
     * The standing note with its Rhythm and the Caius clock as its workday sees them. Before the
     * real rollover, a `#caiusStarted` label on today's day note makes the rollover 00:00
     * (`effectiveRollover`), and the Rhythm carries that figure so every `rolloverOf(rhythm)`
     * follows. The clock is read once. The note reads are reads, so the caller needs no lock to
     * read, but holds it where it goes on to write.
     */
    async function clockRead(): Promise<{ standing: Standing; rhythm: ReturnType<typeof readRhythm>; started: string | null; now: Date }> {
        const standing = await readStanding();
        const at = caiusNow();
        const read = readRhythm(standing.markdown);
        const real = rolloverOf(read);
        const started = at.getHours() * 60 + at.getMinutes() < real
            ? (await dayLabels(store, localIso(at).slice(0, 10), STARTED_LABEL))[0] ?? null
            : null;
        const rollover = effectiveRollover(real, started, at);
        const rhythm = { ...read, rollover: clockText(rollover) };
        return { standing, rhythm, started, now: workdayNow(at, rollover) };
    }

    /**
     * `caius_inputs` for a day, cached, with the Context in force passed along, the ticket keys its
     * week items and Context lines name and `extraKeys`, and the work window from the standing note's Rhythm. The
     * notes are read under the lock, the sources outside it.
     */
    async function dayRead(date: string, refresh = false, extraKeys: string[] = []): Promise<DayRead> {
        const { context, standing, rhythm, week, closed, declined } = await withCaiusLock("caius_day_read", async () => {
            const { standing, rhythm, now } = await clockRead();
            return {
                context: (await gatherContext(store, date)).context,
                standing,
                rhythm,
                week: await weekTasks(isoWeekKey(new Date(`${date}T00:00:00Z`)), now),
                closed: await closedNow(now),
                declined: await dayLabels(store, date, DECLINED_LABEL)
            };
        });
        const lines = context.map((line) => line.text);
        const keys = [ ...new Set([ ...week.flatMap((task) => keysOf(task.text)), ...lines.flatMap((line) => keysOf(line)), ...extraKeys ]) ]
            .filter((key) => /^[A-Z][A-Z0-9]+-\d+$/.test(key))
            .sort();
        const input: InputsInput = { date, context: lines, keys, workStart: rhythm.start, workEnd: rhythm.workEnd };
        return { inputs: withTaken(withoutClosed(await cachedInputs(input, refresh), closed), declined, rhythm), context, standing, rhythm };
    }

    /**
     * The frame of a day (`DayFrame`): the Rhythm, the Context in force and the calendar less the
     * meetings they declined, with its capacity. Jira is never read for it. The notes are read under
     * the lock, the calendar outside it.
     */
    async function dayFrame(date: string): Promise<DayFrame> {
        const { context, rhythm, declined } = await withCaiusLock("caius_day_frame", async () => ({
            context: (await gatherContext(store, date)).context,
            rhythm: (await clockRead()).rhythm,
            declined: await dayLabels(store, date, DECLINED_LABEL)
        }));
        const { events, errors } = await cachedCalendar(date);
        const capacity = dayCapacity(events, { workStart: rhythm.start, workEnd: rhythm.workEnd });
        return { inputs: withTaken({ calendar: events, capacity, errors }, declined, rhythm), context, rhythm };
    }

    /**
     * The calendar of `date`: a fresh `caius_inputs` answer's for that day, else `calendarOf`'s,
     * reused for `INPUTS_TTL_MS`, or for `CALENDAR_RETRY_MS` when a feed failed, so a day whose feed
     * is down waits on it at most once a minute. A reader that throws reads as `unexpected`.
     */
    async function cachedCalendar(date: string): Promise<Awaited<ReturnType<CalendarReader>>> {
        const fresh = (at: number, ttl = INPUTS_TTL_MS) => clockMs() - at < ttl;
        const answered = [ ...inputsCache.values() ].filter((entry) => entry.inputs.date === date && fresh(entry.at)).sort((a, b) => b.at - a.at)[0];
        if (answered) {
            return { events: answered.inputs.calendar, errors: answered.inputs.errors.filter((e) => e.source === "calendar") };
        }
        const hit = calendarCache.get(date);
        if (hit && fresh(hit.at, hit.ttl)) return hit.calendar;
        const calendar = await readDayCalendar(date).catch((): Awaited<ReturnType<CalendarReader>> => ({ events: [], errors: [ { source: "calendar", error: "unexpected" } ] }));
        for (const [ old, entry ] of calendarCache) {
            if (!fresh(entry.at, entry.ttl)) calendarCache.delete(old);
        }
        const failed = !calendar.errors.every((e) => isInputWarning(e.error));
        calendarCache.set(date, { at: clockMs(), ttl: failed ? CALENDAR_RETRY_MS : INPUTS_TTL_MS, calendar });
        return calendar;
    }

    /**
     * Where the weather is read for: the standing note's Rhythm coordinates, else `given`, else
     * none. Reads the standing note under its own lock, so the forecast is fetched outside it.
     */
    async function placeOf(given: { latitude?: number; longitude?: number } = {}): Promise<{ latitude: number; longitude: number } | null> {
        const rhythm = readRhythm((await withCaiusLock("caius_standing", readStanding)).markdown);
        if (rhythm.latitude !== undefined && rhythm.longitude !== undefined) return { latitude: rhythm.latitude, longitude: rhythm.longitude };
        return given.latitude !== undefined && given.longitude !== undefined ? { latitude: given.latitude, longitude: given.longitude } : null;
    }

    /**
     * The Caius clock as its workday sees it (`workdayNow`): before the rollover in the standing
     * note's Rhythm, still the day before. Every "today" of a call comes from it. This reads the
     * note under its own lock, so a call that holds the lock reads `todayHeld` instead.
     */
    async function today(): Promise<Date> {
        return withCaiusLock("caius_standing", todayHeld);
    }

    /** `today()` for a call that already holds the lock. */
    async function todayHeld(): Promise<Date> {
        return (await clockRead()).now;
    }

    /** The keys he closed lately (`closedKeys`); none without a Journal. The caller holds the lock. */
    async function closedNow(now: Date): Promise<Set<string>> {
        const docs = await journalDocs(store);
        return docs ? closedKeys(store, docs, now) : new Set();
    }

    /**
     * `result` with `warnings` when a period in `periods` has more than one note: the oldest is the
     * one used, and the others are named (`duplicateWarnings`). Nothing is merged or deleted. Takes
     * the lock, so the caller doesn't hold it.
     */
    async function withDuplicates<R extends object>(result: R, periods: { period: PeriodKind; key: string }[]): Promise<R | (R & { warnings: string[] })> {
        const warnings = await withCaiusLock("caius_duplicates", () => duplicateWarnings(store, periods));
        return warnings.length ? { ...result, warnings } : result;
    }

    /** The live tasks of a week note; none when it is protected or not a text note, which `gatherContext` skips too. The caller holds the lock. */
    async function weekTasks(week: string, now: Date) {
        const note = await findPeriodNote(store, "week", week);
        if (note && (note.type !== "text" || note.isProtected)) return [];
        return mainTasks(await readPlan(store, "week", week, now));
    }

    /**
     * The plan of `period` `key` as `caius_plan` answers it. A day's capacity is `dayCapacityOf` its
     * `frame`: the focus the meetings leave, or with a failed calendar the stated one. The caller holds the lock.
     */
    async function planOf(period: PeriodKind, key: string, now: Date, frame: DayFrame | null) {
        const plan = await readPlan(store, period, key, now);
        // A second, newer note for the period is named, and its live tasks listed with their own
        // noteId, so a task on it can still be found and moved.
        const warnings = await duplicateWarnings(store, [ { period, key } ]);
        const duplicates = warnings.length
            ? (await readDuplicatePlans(store, period, key, now)).map((other) => ({ noteId: other.noteId, tasks: mainTasks(other) }))
            : [];
        const warned = warnings.length ? { ...plan, warnings, duplicates } : plan;
        if (!frame) return warned;
        // A day's brief keeps the groups and meeting names its drawing uses, which the phone draws with too.
        const drawn = await drawnNamesOf(store, key);
        const capacity = dayCapacityOf(frame, plan, failedCalendar(frame) ? await statedFocus(store, key) : null);
        return { ...warned, capacity, ...(drawn ? { drawn } : {}) };
    }

    /** One Jira ticket by key, reused for `INPUTS_TTL_MS`. It reads no notes, so it takes no lock; an error is not kept. */
    async function ticket(rawKey: string): Promise<TicketCard | TicketError> {
        const key = rawKey.trim().toUpperCase();
        if (!/^[A-Z][A-Z0-9]+-\d+$/.test(key)) return { error: "bad_request" };
        const hit = ticketCache.get(key);
        if (hit && clockMs() - hit.at < INPUTS_TTL_MS) return hit.card;
        const card = await ticketOf(key);
        if ("error" in card) {
            ticketCache.delete(key);
            return card;
        }
        ticketCache.set(key, { at: clockMs(), card });
        return card;
    }

    const stepDeps = async (): Promise<StepDeps> => ({ store, now: await today(), locked: withCaiusLock, dayRead, standing: readStanding });
    const applyDeps = async (): Promise<ApplyDeps> => ({
        ...await stepDeps(), place: () => placeOf(), weatherOf,
        render: (markdown, title) => markdownImportService.renderToHtml(markdown, title),
        plannedAt: localIso(caiusNow())
    });

    return {
        dayFrame,

        ticket,

        /**
         * When the day rolls over now, `HH:MM`. While `#caiusStarted` moves the rollover to 00:00
         * the answer also carries that label's value and `rhythmRollover`, the standing note's own
         * rollover, so a client that caches the status can work out the rollover on a later night.
         * A read, so it takes no lock and the status never waits on a write.
         */
        clock: async () => {
            const { standing, rhythm, started } = await clockRead();
            const rhythmRollover = readRhythm(standing.markdown).rollover;
            const moved = !!started && rhythm.rollover !== rhythmRollover;
            return { rollover: rhythm.rollover, ...(moved ? { started, rhythmRollover } : {}) };
        },

        /**
         * A period's plan. A day's capacity carries the one over figure (`dayCapacityOf`), from its
         * frame, which reads its own notes and so is read before the lock.
         */
        plan: async ({ period, date }: PlanInput) => {
            const now = await today();
            const key = date ?? currentKey(period, now);
            if (!isPeriodKey(period, key)) {
                return { error: "bad_request", detail: `"${key}" is not a ${period} that exists` };
            }
            const frame = period === "day" ? await dayFrame(key) : null;
            return withCaiusLock("caius_plan", () => planOf(period, key, now, frame));
        },

        /**
         * A view for the phone to draw (`showView`). Today and the frames are read before the lock,
         * the notes under it, and a ticket after it.
         */
        show: async (input: ShowInput) => showView({ store, dayFrame, locked: withCaiusLock, ticket, origin: originOf }, input, await today()),

        open: ({ lane, limit = DEFAULT_OPEN_LIMIT }: OpenInput) => withCaiusLock("caius_open", async () => {
            const now = await todayHeld();
            const docs = await journalDocs(store);
            if (!docs) {
                return { total: 0, tasks: [], ...NO_JOURNAL };
            }
            const result = scanDocs(docs, TRILIUM_CONFIG, now);
            const tasks = [
                ...openTasks(docs, result).map((t) => toLaneTask(t, t.horizon, now)),
                ...suggestedTasks(docs, now).map((t) => toLaneTask(t, "suggested", now))
            ].filter((t) => !lane || t.lane === lane);
            return { total: tasks.length, tasks: tasks.slice(0, limit) };
        }),

        explain: ({ noteId, listItemId }: ExplainInput) => withCaiusLock("caius_explain", async () => {
            const now = await todayHeld();
            const docs = await journalDocs(store);
            if (!docs) {
                return { error: "not_found", detail: "There is no Journal: no note carries #calendarRoot", ...NO_JOURNAL };
            }
            const doc = docs.find((d) => d.noteId === noteId);
            const line = doc && [...doc.itemIds].find(([, id]) => id === listItemId)?.[0];
            if (!doc || line === undefined) {
                return { error: "not_found", detail: `No task ${listItemId} in note ${noteId}` };
            }

            const period = doc.path.match(/^Journal\/\w+\/([^/]+?)(?:\.md|\/)/)?.[1] ?? "";
            if (doc.suggested.has(line)) {
                return {
                    noteId, listItemId, lane: "suggested", period,
                    rule: "Suggested section",
                    source: "The task is under the note's Suggested heading, so it is not part of any lane until accepted",
                    summary: t("caius.explain.suggested"),
                    origin: await originOf(store, noteId, listItemId)
                };
            }

            const task = scanDocs(docs, TRILIUM_CONFIG, now).tasks.find((t) => t.file === doc.path && t.line === line);
            const horizon = task?.derivations.find((d) => d.axis === "horizon");
            if (!task || !horizon) {
                return { error: "not_found", detail: `Task ${listItemId} was not found in the scan of note ${noteId}` };
            }
            const lateBy = horizon.value === "overdue" ? daysLate(period, now) : null;
            return {
                noteId, listItemId, text: task.text, state: task.state, period,
                lane: horizon.value, rule: horizon.rule, source: horizon.source,
                ...(lateBy === null ? {} : { daysLate: lateBy }),
                summary: explainSummary(horizon.value, horizon.rule, horizon.source, lateBy),
                origin: await originOf(store, noteId, listItemId)
            };
        }),

        context: ({ date }: ContextInput) => withCaiusLock("caius_context", () => gatherContext(store, date)),

        /**
         * `caius_inputs`, cached like the steps' reads, without the tickets he closed. The sources
         * are read outside the lock; only the closed keys are read under it.
         */
        inputs: async ({ refresh, ...input }: InputsToolInput) => {
            const inputs = await cachedInputs(input, refresh);
            const now = await today();
            return withoutClosed(inputs, await withCaiusLock("caius_inputs", () => closedNow(now)));
        },

        /**
         * Adds the items, except a Suggested item naming a key Shawn closed lately (`closedKeys`),
         * skipped as `finished`, and one without a key whose "Get X done" names a live task, skipped
         * as `duplicate`: the library compares a keyless item's whole line, wrapper and all.
         */
        add: ({ items, dryRun, html }: AddInput) => withCaiusLock("caius_add", async () => {
            const now = await todayHeld();
            const docs = items.some((item) => item.suggested) ? await journalDocs(store) : null;
            const closed = docs ? await closedKeys(store, docs, now) : new Set<string>();
            const live = docs ? liveKeys(docs, now) : new Map<string, string[]>();
            const skipOf = (item: AddInput["items"][number]) => {
                if (!item.suggested) return undefined;
                const key = addKeys(item).find((k) => closed.has(k));
                if (key) return { ...item, status: "skipped" as const, reason: "finished", detail: `${key} was closed lately: done, dismissed or called finished` };
                const subject = item.source === undefined ? /^Get (.+?) done: because /.exec(item.text.trim())?.[1] : undefined;
                if (subject && taskKeys(subject, []).some((k) => live.has(k))) {
                    return { ...item, status: "skipped" as const, reason: "duplicate", detail: `already open in the Journal: ${subject}` };
                }
                return undefined;
            };
            const skips = items.map(skipOf);
            const filed: Awaited<ReturnType<typeof filedItem>>[] = [];
            for (const [ i, item ] of items.entries()) if (!skips[i]) filed.push(await filedItem(store, item));
            const added = await addTasks(store, filed, { dryRun, now });
            let next = 0;
            return withBlobIds(skips.map((skipped) => {
                const result = skipped ?? added[next++];
                if (!result) throw new Error("The library returned fewer results than it was given items");
                return presentResult(result, html);
            }));
        }),

        accept: ({ items, dryRun, html }: AcceptInput) => withCaiusLock("caius_accept", async () => withBlobIds(
            (await unlessStale(items, (fresh) => acceptTasks(store, fresh, { dryRun }))).map((r) => presentResult(r, html))
        )),

        dismiss: ({ items, dryRun, html }: DismissInput) => withCaiusLock("caius_dismiss", async () => withBlobIds(
            (await unlessStale(items, (fresh) => dismissTasks(store, fresh, { dryRun }))).map((r) => presentResult(r, html))
        )),

        /** Deletes tasks from their notes with their sub-items, leaving no cancelled line behind. */
        remove: ({ items, dryRun, html }: RemoveInput) => withCaiusLock("caius_remove", async () => withBlobIds(
            (await unlessStale(items, (fresh) => removeTasks(store, fresh, { dryRun }))).map((r) => presentResult(r, html))
        )),

        setState: ({ items, dryRun, html }: SetStateInput) => withCaiusLock("caius_set_state", async () => withBlobIds(
            (await unlessStale(items, (fresh) => setStatesOf(store, fresh, dryRun))).map((r) => presentResult(r, html))
        )),

        setArea: ({ items, dryRun, html }: SetAreaInput) => withCaiusLock("caius_set_area", async () => withBlobIds(
            (await unlessStale(items, (fresh) => setAreas(store, fresh, { dryRun }))).map((r) => presentResult(r, html))
        )),

        place: ({ items, dryRun, html }: PlaceInput) => withCaiusLock("caius_place", async () => withBlobIds(
            (await unlessStale(items, async (fresh) => placeTasks(store, await Promise.all(fresh.map(async (item) => typeof item.under === "string"
                ? { ...item, under: await underIdOf(store, item.noteId, item.under) }
                : item)), { dryRun }))).map((r) => presentResult(r, html))
        )),

        reword: ({ items, dryRun, html }: RewordInput) => withCaiusLock("caius_reword", async () => withBlobIds(
            (await unlessStale(items, (fresh) => rewordTasks(store, fresh, { dryRun }))).map((r) => presentResult(r, html))
        )),

        setEstimate: ({ items, dryRun, html }: SetEstimateInput) => withCaiusLock("caius_set_estimate", async () => withBlobIds(
            (await unlessStale(items, (fresh) => setEstimates(store, fresh, { dryRun }))).map((r) => presentResult(r, html))
        )),

        forward: ({ items, dryRun, html }: ForwardInput) => withCaiusLock("caius_forward", async () => withBlobIds(
            (await unlessStale(items, (fresh) => forwardTasks(store, fresh, { dryRun }))).map((r) => presentResult(r, html))
        )),

        /** Runs forwards, then state changes, then rewords behind one version check; the results follow that order. */
        apply: ({ forwards, drops, rewords, expectedBlobId }: ApplyInput) => withCaiusLock("caius_apply", async () => {
            // One version check before the first write: every item is compared with the same token.
            const items = [
                ...forwards.map((item) => ({ ...item, expectedBlobId })),
                ...drops.map((item) => ({ ...item, expectedBlobId })),
                ...rewords.map((item) => ({ ...item, expectedBlobId }))
            ];
            return withBlobIds((await unlessStale(items, async (fresh) => {
                const forwarding = fresh.filter((item): item is typeof forwards[number] => "to" in item);
                const dropping = fresh.filter((item): item is typeof drops[number] => "state" in item);
                const rewording = fresh.filter((item): item is typeof rewords[number] => "text" in item);
                const forwarded = forwarding.length ? await forwardTasks(store, forwarding, {}) : [];
                const dropped = dropping.length ? await setStatesOf(store, dropping) : [];
                const reworded = rewording.length ? await rewordTasks(store, rewording, {}) : [];
                return [ ...forwarded, ...dropped, ...reworded ];
            })).map((r) => presentResult(r)));
        }),

        /**
         * Writes the Meetings block of a day note: `items` when given, else the day's calendar as
         * clock lines. A calendar that could not be read writes nothing, so a feed that fails never
         * empties the block.
         */
        meetings: async ({ date, items, dryRun, refresh, early }: MeetingsInput) => {
            const later = notToday(date, currentKey("day", await today()), early);
            if (later) return later;
            let lines = items;
            if (!lines) {
                const { inputs } = await dayRead(date, refresh);
                const errors = inputs.errors.filter((e) => e.source === "calendar" && !isInputWarning(e.error));
                if (errors.length) {
                    return { date, status: "skipped", reason: "calendar_unavailable", errors };
                }
                lines = meetingLines(inputs.calendar);
            }
            const written = lines;
            return withCaiusLock("caius_meetings", async () => {
                const result = await setMeetings(store, { date, lines: written }, { dryRun });
                return { date, source: items ? "items" : "calendar", lines: written, ...withBlobIds([ withDiff(result) ]) };
            });
        },

        /** Adds a Context line; one given a date that `weekPlace` sends to a week goes to that week's note. */
        contextAdd: (input: ContextAddInput) => withCaiusLock("caius_context_add", async () => {
            const { result, moved } = await contextAddOn(store, input, await todayHeld());
            return withBlobIds([ moved ? { ...withDiff(result), detail: "moved to the week note" } : withDiff(result) ]);
        }),

        /** Writes each line he kept to the week note of `date`, the day planned or wound down to. */
        contextKeep: ({ date, lines, dryRun }: ContextKeepInput) => withCaiusLock("caius_context_keep", async () =>
            withBlobIds((await contextKeepOn(store, date, lines, { dryRun, now: await todayHeld() })).map((result) => withDiff(result)))),

        /** Starts today's calendar date early (or takes it back), at the standing note's own rollover. */
        startDay: ({ back }: StartDayInput) => withCaiusLock("caius_start_day", async () => startDayOn(store, caiusNow(), rolloverOf(readRhythm((await readStanding()).markdown)), back)),

        /** Labels the day note `#caiusSkipCatchup=<date>`, so Plan my day treats its catch-up as done. */
        skipCatchup: ({ date }: SkipCatchupInput) => withCaiusLock("caius_skip_catchup", () => skipCatchupOn(store, date)),

        /**
         * Labels a day or week note `#caiusFinished=<key>` for each key not on it yet: `note`, else
         * today's day note, created if missing. Dismisses the Suggested items naming a key on day
         * notes from today on.
         */
        finished: ({ keys, note: noteId }: FinishedInput) => withCaiusLock("caius_finished", async () => {
            const now = await todayHeld();
            const day = currentKey("day", now);
            const note = noteId
                ? await store.note(noteId).catch(() => undefined)
                : await findPeriodNote(store, "day", day) ?? await store.calendarDay(day);
            if (!note) {
                return { error: "not_found", detail: `Note '${noteId}' not found` };
            }
            return finishedOn(store, keys, note, day, now);
        }),

        // Each step and apply names a second note for any day or week it reads (`dayPeriods`).
        winddown: async (input: WindDownInput) => {
            const deps = await stepDeps();
            return withDuplicates(await windDown(deps, input), dayPeriods(input.date, deps.now));
        },

        planday: async (input: PlanDayInput) => {
            const deps = await stepDeps();
            return withDuplicates(await planDay(deps, input), dayPeriods(input.date, deps.now));
        },

        planApply: async (input: PlanApplyInput) => {
            const deps = await applyDeps();
            return withDuplicates(await planApply(deps, input), dayPeriods(input.date, deps.now));
        },

        windDownApply: async (input: WindDownApplyInput) => {
            const deps = await applyDeps();
            return withDuplicates(await windDownApply(deps, input), dayPeriods(input.date, deps.now));
        },

        /**
         * The state of the nudge bar on the day note of `date`, by the rules of the `catchup` step and
         * the brief lookup of `caius_brief_write`: `wound_down` once the day was wound down, with the
         * time, then `catchup` while the last workday has live tasks, then `planned` once the day has a
         * brief, with the date and time it was planned, else `unplanned`. Reads only.
         */
        nudge: ({ date }: NudgeInput) => withCaiusLock("caius_nudge", async () => {
            const { lastWorkday, days, note, tasks, held, heldOn } = await catchupOf(store, date, await todayHeld());
            const woundDown = note ? label(note, WOUND_DOWN_LABEL) : undefined;
            if (woundDown !== undefined) {
                const woundDownAt = woundDown.length > 10 ? woundDown : null;
                return { date, state: "wound_down", lastWorkday, woundDownAt, woundDownTime: woundDownAt?.slice(11, 16) ?? null };
            }
            // A day whose open tasks are held is not closed either: the bar offers its Review, and Move all leaves them.
            if (tasks.length || held.length) {
                const brief = ({ noteId, listItemId, text }: (typeof tasks)[number]) => ({ noteId, listItemId, text });
                return { date, state: "catchup", lastWorkday, days, tasks: tasks.map(brief), ...(held.length ? { held: held.map(brief), ...(heldOn ? { heldOn } : {}) } : {}) };
            }
            const brief = note ? await findBrief(store, note.noteId, date) : null;
            const plannedAt = brief ? label(brief, PLANNED_AT_LABEL) ?? null : null;
            return brief
                ? { date, state: "planned", lastWorkday, plannedAt, plannedDate: plannedAt?.slice(0, 10) ?? null, plannedTime: plannedAt?.slice(11, 16) ?? null }
                : { date, state: "unplanned", lastWorkday };
        }),

        header: async ({ noteId, latitude, longitude, ...day }: HeaderInput) => {
            // The forecast can take 3 s, so it is fetched before the lock is taken. The drawing is today's.
            const weather = latitude === undefined || longitude === undefined ? undefined : await weatherOf(latitude, longitude, currentKey("day", await today()));
            return withCaiusLock("caius_header", async () => {
                const note = await store.note(noteId).catch(() => undefined);
                if (!note) {
                    return { error: "not_found", detail: `Note '${noteId}' not found` };
                }
                if (note.isProtected) {
                    return { error: "bad_request", detail: `Note '${noteId}' is protected and cannot be modified` };
                }
                const { attachmentId, created } = drawHeader(noteId, day, weather);
                return { attachmentId, created, snippet: `<img src="api/attachments/${attachmentId}/image/${TERRAIN_TITLE}">` };
            });
        },

        /**
         * Writes the day's Morning Brief, its `Header` child with the drawing, and the header's
         * include-note at the top of the day note. The picks are those that name a task of the
         * day's main list, in its order (`droppedPicks` names the rest), and the drawing's work
         * bars are that list laid out again. The weather is fetched before the lock.
         */
        briefWrite: async ({ latitude, longitude, early, ...input }: BriefWriteInput) => {
            const { rhythm, now } = await withCaiusLock("caius_standing", clockRead);
            const rollover = rolloverOf(rhythm);
            const later = notToday(input.date, currentKey("day", now), early);
            if (later) return later;
            const place = await placeOf({ latitude, longitude });
            const weather = input.dryRun || !place ? undefined : await weatherOf(place.latitude, place.longitude, input.date);
            return withCaiusLock("caius_brief_write", async () => {
                // The picks and the groups follow the main list as it stands, whatever the input says.
                const day = await findPeriodNote(store, "day", input.date);
                const plan = day && (day.type !== "text" || day.isProtected) ? null : await readPlan(store, "day", input.date, now);
                const { kept, dropped } = plan ? listPicks(plan, input.picks) : { kept: input.picks, dropped: [] };
                // The groups he gave, kept by the ids of his list; without them, the ones the brief keeps.
                const prior = await drawnNamesOf(store, input.date);
                const given = plan && input.groups ? groupsFrom(plan, input.groups) : null;
                const names: DrawnNames | null = given?.groups.length || input.meetings?.length
                    ? { groups: given?.groups.length ? given.groups : prior?.groups ?? [], meetings: input.meetings?.length ? input.meetings : prior?.meetings ?? [] }
                    : prior;
                const events = input.header.events.map((event) => ({ ...event, title: drawnTitle(event.title, names) }));
                // Work is laid out from standup, however early the drawing starts.
                const span = { start: rhythm.start > input.header.start ? rhythm.start : input.header.start, end: input.header.end, workEnd: input.header.workEnd ?? DEFAULT_WORK_END, noon: rhythm.noon };
                const groups = plan ? workBlocks(plan, span, events, input.date, now, rollover, names).groups : input.header.groups;
                const header = { ...input.header, events, groups };
                const result = await writeBrief({
                    store,
                    draw: (noteId) => drawHeader(noteId, header, weather).attachmentId,
                    render: (markdown, title) => markdownImportService.renderToHtml(markdown, title),
                    plannedAt: localIso(caiusNow())
                }, { ...input, picks: kept, header, acts: groupCells(header), names });
                return { ...result, droppedPicks: dropped.map((pick) => pick.text), groups, ...(given?.unmatched.length ? { ungrouped: given.unmatched } : {}) };
            });
        },

        assignIds: ({ noteId, dryRun, html }: AssignIdsInput) => withCaiusLock("caius_assign_ids", async () => {
            const docs = await journalDocs(store);
            if (noteId && docs && !docs.some((d) => d.noteId === noteId)) {
                return { error: "not_found", detail: `Note '${noteId}' is not a Journal note Caius can read` };
            }
            const results: AssignIdsResult[] = [];
            // `noteId` keeps it to one note, as a wind-down does for a task he named that has no id.
            for (const doc of (docs ?? []).filter((d) => !noteId || d.noteId === noteId)) {
                const result = await assignIdsInNote(store, doc.noteId, doc.path, { dryRun, html });
                if (result) {
                    results.push(result);
                }
            }
            return {
                ...(dryRun ? { dryRun: true } : {}),
                notes: results.length,
                added: results.reduce((sum, r) => sum + (r.added ?? 0), 0),
                ...withBlobIds(results),
                ...(docs ? {} : NO_JOURNAL)
            };
        })
    };
}

export type CaiusService = ReturnType<typeof createCaiusService>;

export const caiusService = createCaiusService();

/**
 * The moment the planning operations treat as "now": Trilium's local date and time, which follows
 * the `trilium-local-now-datetime` header when the request carries one and the server clock
 * otherwise. With `TRILIUM_ENV=dev`, `CAIUS_NOW` replaces it (see `caiusClock()` in the library).
 */
export function caiusNow(env: Record<string, string | undefined> = process.env): Date {
    return caiusClock(env, triliumNow);
}

/** `CAIUS_NOW` as the local `YYYY-MM-DDTHH:mm:ss` the client reads, or `undefined` outside dev. */
export function caiusDevNow(env: Record<string, string | undefined> = process.env): string | undefined {
    const at = clockOverride(env);
    return at ? localIso(at) : undefined;
}

/**
 * `inputs` with the hand-offs and asks of a ticket that is closed taken out: one he closed lately
 * (`closed`) or one Jira calls done. `jira.done` itself is kept.
 */
function withoutClosed(inputs: CaiusInputs, closed: Set<string>): CaiusInputs {
    const out = (key: string) => closed.has(key) || inputs.jira.done.includes(key);
    return {
        ...inputs,
        jira: { ...inputs.jira, handoff: inputs.jira.handoff.filter((t) => !out(t.key)), asks: inputs.jira.asks.filter((a) => !out(a.ticket.key)) }
    };
}

function triliumNow(): Date {
    const match = dateUtils.localNowDateTime().match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
    if (!match) {
        return new Date();
    }
    const [year, month, day, hour, minute, second] = match.slice(1).map(Number) as [number, number, number, number, number, number];
    return new Date(year, month - 1, day, hour, minute, second);
}

function currentKey(period: "day" | "week" | "month", now: Date): string {
    const pad = (n: number) => String(n).padStart(2, "0");
    if (period === "day") {
        return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    }
    if (period === "month") {
        return `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;
    }
    // ISO week: the year and number of the week's Thursday.
    const thursday = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
    thursday.setUTCDate(thursday.getUTCDate() + 3 - ((thursday.getUTCDay() + 6) % 7));
    const week = Math.ceil(((thursday.getTime() - Date.UTC(thursday.getUTCFullYear(), 0, 1)) / 86_400_000 + 1) / 7);
    return `${thursday.getUTCFullYear()}-W${pad(week)}`;
}

/**
 * Where a task came from: the note its "from …" link points at, with the original line found by
 * its words, or, without a link, its own note. Read when asked and never stored, since notes change
 * under it. Anything that goes wrong (the source note gone, protected or not text) gives null, so
 * `explain` answers as before.
 */
export async function originOf(store: NoteStore, noteId: string, listItemId: string): Promise<TaskOrigin | null> {
    try {
        const ownHtml = await store.content(noteId);
        const ref = taskRef(ownHtml, listItemId);
        if (!ref) {
            return null;
        }
        const sourceId = ref.from ?? noteId;
        const note = await store.note(sourceId);
        if (note.isProtected || note.type !== "text") {
            return null;
        }
        const html = ref.from ? await store.content(sourceId) : ownHtml;
        const fields = originIn(html, ref.from ? { text: ref.text } : { id: listItemId }, await loadStateSymbols(store));
        return { noteId: sourceId, title: note.title, date: noteDate(note), ...fields };
    } catch {
        return null;
    }
}

/** A Journal note's period label ("Fri 30 Oct", "week 44"), else the day the note was made. */
function noteDate(note: StoreNote): string | null {
    const key = [ "dateNote", "weekNote", "monthNote" ].map((name) => label(note, name)).find(Boolean);
    return key ? periodLabel(key) : note.utcDateCreated?.slice(0, 10) ?? null;
}

/**
 * One sentence on why a task sits in its lane, such as "Overdue by 3 days: it's in the day note for
 * Monday 26 October, which is past." It reads the period and how it relates to now from `source`
 * (`past day 2026-10-26 vs now`), and falls back to `rule` and `source` for any other horizon rule.
 */
export function explainSummary(lane: string | null, rule: string, source: string, lateBy: number | null): string {
    const laneLabel = lane === "overdue" && lateBy
        ? t("caius.explain.overdue_by", { count: lateBy })
        : t(`caius.explain.lane.${lane ?? "none"}`, { defaultValue: (lane ?? "none").replaceAll("_", " ") });
    const { relation, unit, key } = source.match(
        /^(?<relation>past|current|future) (?<unit>day|week|month) (?<key>\S+) vs now$/
    )?.groups ?? {};
    if (!relation || !unit || !key) {
        return t("caius.explain.other", { lane: laneLabel, rule, source });
    }

    return t(`caius.explain.${relation}.${unit}`, { lane: laneLabel, period: periodName(unit, key) });
}

/** "Monday 26 October", "week 43 of 2026" or "October 2026", with names from the server catalogue. */
function periodName(unit: string, key: string): string {
    const day = key.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (unit === "day" && day) {
        const [year, month, date] = day.slice(1).map(Number) as [number, number, number];
        const weekday = WEEKDAYS[new Date(Date.UTC(year, month - 1, date)).getUTCDay()] ?? "";
        return t("caius.explain.day_name", {
            weekday: t(`weekdays.${weekday}`), day: date, month: t(`months.${MONTHS[month - 1] ?? ""}`)
        });
    }

    const week = key.match(/^(\d{4})-W(\d{2})$/);
    if (unit === "week" && week) {
        return t("caius.explain.week_name", { week: Number(week[2]), year: week[1] });
    }

    const month = key.match(/^(\d{4})-(\d{2})$/);
    if (unit === "month" && month) {
        return t("caius.explain.month_name", { month: t(`months.${MONTHS[Number(month[2]) - 1] ?? ""}`), year: month[1] });
    }

    return key;
}

const WEEKDAYS = [ "sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday" ];
const MONTHS = [
    "january", "february", "march", "april", "may", "june",
    "july", "august", "september", "october", "november", "december"
];

/**
 * `item` as `addTasks` takes it: the area as its marker on the text, and the time block (or the one
 * its area files it under) as its section. A Foundation task filed by area alone goes under Morning
 * when the day note has that heading, else under Tasks, the main list.
 */
async function filedItem(store: NoteStore, { block, area, ...given }: AddInput["items"][number]) {
    const text = area === undefined ? given.text : withArea(given.text, area);
    const periodNote = given.under === undefined ? null
        : given.date !== undefined ? await findPeriodNote(store, "day", given.date)
            : given.week !== undefined ? await findPeriodNote(store, "week", given.week)
                : given.month === undefined ? null : await findPeriodNote(store, "month", given.month);
    const item = given.under !== undefined && periodNote ? { ...given, under: await underIdOf(store, periodNote.noteId, given.under) } : given;
    const byArea = block === undefined && item.section === undefined && !item.critical && !item.suggested && !item.onDeck && item.under === undefined;
    if (item.date === undefined || (block === undefined && !byArea)) return { ...item, text };
    const filed = await blockFor(store, item.date, area ?? "foundation", block);
    return { ...item, text, section: filed ? BLOCK_NAMES[filed] : MAIN_LIST };
}

/**
 * The list item id that `under` names in note `noteId`: `under` itself when it is an id there, else the id whose
 * `l…` ref it is, else the id of that ref in another Journal note, which the library then names as `other_note`.
 * An unmatched value goes to the library as given, which answers `not_found`.
 */
async function underIdOf(store: NoteStore, noteId: string, under: string): Promise<string> {
    const ids = [ ...(await store.content(noteId)).matchAll(/data-list-item-id="([^"]+)"/g) ].map((m) => m[1]);
    if (ids.includes(under)) return under;
    const ref = under.trim().toLowerCase();
    const here = ids.find((id) => refOf("l", id) === ref);
    if (here !== undefined) return here;
    const docs = (await loadJournal(store)).docs;
    const elsewhere = docs.flatMap((doc) => [ ...doc.itemIds.values() ]).find((id) => refOf("l", id) === ref);
    return elsewhere ?? under;
}

/** The heading of a day note's main task list, which a task filed by area alone falls under when the note has no Morning. */
const MAIN_LIST = "Tasks";

/** The keys `addTasks` gives an item: its source's, else those of its text. */
function addKeys(item: AddInput["items"][number]): string[] {
    const source = item.source === undefined ? null : parseSource(item.source);
    return source ? source.keys : taskKeys(item.text.trim(), []);
}

/** Runs set state over `items` one at a time, each with its own action. */
async function setStatesOf(
    store: NoteStore,
    items: Omit<SetStateInput["items"][number], "expectedBlobId">[],
    dryRun?: boolean
) {
    const states = await loadStateSymbols(store);
    const results: object[] = [];
    for (const { state, ...item } of items) {
        results.push(...await setStates(store, STATE_ACTION[state], [item], { dryRun, states }));
    }
    return results;
}

/**
 * `results` with the current `blobId` of every note they name (an item's `noteId`, and the
 * `writtenNoteId` or `writtenNoteIds` it wrote). Read inside the Caius lock, right after the
 * writes, so a client knows which version of each note is the final one.
 */
function withBlobIds<R extends object>(results: R[]) {
    const blobIds: Record<string, string> = {};
    for (const result of results) {
        const named = result as { noteId?: unknown; writtenNoteId?: unknown; writtenNoteIds?: unknown };
        const noteIds = [
            named.noteId, named.writtenNoteId, ...(Array.isArray(named.writtenNoteIds) ? named.writtenNoteIds : [])
        ];
        for (const noteId of noteIds) {
            const blobId = typeof noteId === "string" ? becca.notes[noteId]?.blobId : undefined;
            if (typeof noteId === "string" && blobId) {
                blobIds[noteId] = blobId;
            }
        }
    }
    return { results, blobIds };
}

/** A dry run's result with its full `before` and `after` HTML reduced to the diff summary. */
function withDiff<R extends object>(result: R): R | Omit<R, "before" | "after"> {
    if (!("before" in result) || !("after" in result) || typeof result.before !== "string" || typeof result.after !== "string") {
        return result;
    }
    const { before, after, ...rest } = result;
    return { ...rest, ...diffSummary(before, after) };
}

/**
 * The Journal's notes, or null when no note carries `#calendarRoot`: a document that doesn't use the
 * Journal, whose reads answer with {@link NO_JOURNAL} rather than an error.
 */
async function journalDocs(store: NoteStore) {
    if (!(await store.search("#calendarRoot")).length) {
        return null;
    }
    return (await loadJournal(store)).docs;
}

/** Added to an answer from a document with no Journal, so that it reads apart from "nothing to do". */
const NO_JOURNAL = { journal: false } as const;

/** One note's part in `assignIds`. */
interface AssignIdsResult {
    noteId: string;
    title?: string;
    path: string;
    /** How many list items get an id. */
    added?: number;
    status: "updated" | "skipped" | "failed";
    reason?: "edited";
    error?: string;
    /** Dry run: the text of each list item that gets an id. */
    items?: string[];
    /** Dry run without `html`: what differs between the note's HTML before and after. */
    changes?: { noteId: string; role: "target"; removed: string; added: string }[];
    /** Dry run with `html`: the note's HTML before and after. */
    before?: string;
    after?: string;
}

/**
 * Gives the note's list items without an id one, through the compare-and-swap, and reports how
 * many. Returns null when every item already has an id. A dry run lists the text of each item
 * instead of writing, with the diff summary of the change, or with `html` the note's HTML before
 * and after.
 */
async function assignIdsInNote(store: NoteStore, noteId: string, path: string, { dryRun, html }: AssignIdsInput): Promise<AssignIdsResult | null> {
    try {
        const before = await store.content(noteId);
        const items = listItemsWithoutIds(before);
        if (!items.length) {
            return null;
        }

        const after = ensureListItemIds(before);
        const base = { noteId, title: (await store.note(noteId)).title, path, added: items.length };
        if (dryRun) {
            return {
                ...base, status: "updated", items,
                ...(html ? { before, after } : { changes: [{ noteId, role: "target", ...diffSummary(before, after) }] })
            };
        }
        return await store.putContent(noteId, after, before)
            ? { ...base, status: "updated" }
            : { ...base, status: "skipped", reason: "edited" };
    } catch (e) {
        return { noteId, path, status: "failed", error: e instanceof Error ? e.message : String(e) };
    }
}

/** An item skipped because its note changed since the client read the `blobId` it sent. */
type StaleSkip = Record<string, unknown> & { noteId: string; status: "skipped"; reason: "stale"; blobId: string };

/**
 * Runs `operation` on the items whose `expectedBlobId`, when given, still matches their note's
 * `blobId`, and skips the rest as stale, keeping the items' order. Every `blobId` is read before
 * `operation` writes anything, so items of one batch that act on the same note all compare against
 * the version the client sent. An item whose note does not exist goes on to the library, which
 * reports it as `not_found`.
 */
async function unlessStale<I extends { noteId: string; expectedBlobId?: string }, R>(
    items: I[],
    operation: (fresh: Omit<I, "expectedBlobId">[]) => Promise<R[]>
): Promise<(R | StaleSkip)[]> {
    const stale = new Map<number, StaleSkip>();
    const fresh: Omit<I, "expectedBlobId">[] = [];
    for (const [index, { expectedBlobId, ...item }] of items.entries()) {
        const blobId = becca.notes[item.noteId]?.blobId;
        if (expectedBlobId !== undefined && blobId !== undefined && blobId !== expectedBlobId) {
            stale.set(index, { ...item, status: "skipped", reason: "stale", blobId });
        } else {
            fresh.push(item);
        }
    }

    const done = fresh.length ? await operation(fresh) : [];
    const results: (R | StaleSkip)[] = [];
    let next = 0;
    for (const index of items.keys()) {
        const result = stale.get(index) ?? done[next++];
        if (result === undefined) {
            throw new Error("The library returned fewer results than it was given items");
        }
        results.push(result);
    }
    return results;
}

/** An open task as the library reports it, plus the lane it sits in and, when overdue, how late it is. */
type LaneTask = OpenTask & { lane: string | null; daysLate?: number };

function toLaneTask(task: OpenTask, lane: string | null, now: Date): LaneTask {
    const lateBy = lane === "overdue" ? daysLate(task.period, now) : null;
    return { ...task, lane, ...(lateBy === null ? {} : { daysLate: lateBy }) };
}
