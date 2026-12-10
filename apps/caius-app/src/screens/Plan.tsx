import "./plan.css";

import { topLevelOf } from "@triliumnext/caius/src/daily/load.js";
import { useEffect, useState } from "preact/hooks";

import { openRitual, openSettings } from "../app-state.js";
import { groupedRows } from "../components/ParentRow.js";
import { acceptFromSwipe, deleteTask, dismissSuggestion, DropSheet, ExplainSheet, ForwardSheet, markDone, OriginBlock, TaskSheet } from "../components/sheets.js";
import { displayText, TaskRow } from "../components/TaskRow.js";
import { Button, Card, closeSheet, haptic, Icon, openSheet, SheetAction, SheetTitle } from "../components/ui.js";
import type { Lane, OpenResult, OpenTask, PeriodKind, PlanTask, PlanView } from "../lib/caius.js";
import { addDays, addMonths, addWeeks, dayLabel, duration, monthLabel, nextWorkdayKey, periodLabel, relativePeriod, weekLabel, weekOf } from "../lib/day.js";
import { readLocal, writeLocal } from "../lib/local.js";
import { api, holdWrite, messageOf, planDayKey, refOf, revision, taskKey, today } from "../lib/store.js";

const LANES: { lane: Lane; title: string }[] = [
    { lane: "overdue", title: "Overdue" },
    { lane: "week", title: "This week" },
    { lane: "orbit", title: "This month" }
];

const PAGE = 20;

const PERIODS: readonly PeriodKind[] = [ "day", "week", "month" ];

/** Day, week or month: the one he last looked at, week the first time. */
function lastPeriod(): PeriodKind {
    const { period } = readLocal<{ period?: unknown }>("plan", {});
    return PERIODS.includes(period as PeriodKind) ? period as PeriodKind : "week";
}

/**
 * The desktop Plan tab, reshaped for a thumb: a day, week or month with ‹ › and Today, its list,
 * and the Pull in lanes (Overdue, This week, This month), each row naming where it comes from. The
 * overdue tail is worked off here a few rows at a time, never pushed onto Today. A day offers Plan
 * my day for it; a day that hasn't started yet gets planned early, which he chose by tapping. Once
 * today is wound down the day view opens on the next workday, and a wound-down day shows its list
 * alone: no Plan my day, no Pull in lanes.
 */
export function Plan() {
    const base = today.value?.key;
    const [ period, setPeriod ] = useState<PeriodKind>(lastPeriod);
    const [ key, setKey ] = useState<string | null>(null);
    const [ view, setView ] = useState<PlanView | null>(null);
    const [ error, setError ] = useState<string | null>(null);
    const planBase = today.value ? planDayKey(today.value) : undefined;
    const current = key ?? (base && planBase ? keyFor(period, period === "day" ? planBase : base) : null);
    const [ closedDays, setClosedDays ] = useState<Record<string, boolean>>({});
    const closed = period === "day" && !!current && (current === base ? today.value?.nudge?.state === "wound_down" : closedDays[current] === true);

    useEffect(() => {
        if (period !== "day" || !current || current === base) {
            return;
        }
        let stale = false;
        api().nudge(current).then((nudge) => !stale && setClosedDays((days) => ({ ...days, [current]: nudge?.state === "wound_down" })), () => undefined);
        return () => {
            stale = true;
        };
    }, [ period, current, base, revision.value ]);

    useEffect(() => {
        if (!current) {
            return;
        }
        let stale = false;
        setError(null);
        api().plan(period, current).then((v) => !stale && setView(v), (e) => !stale && setError(messageOf(e)));
        return () => {
            stale = true;
        };
    }, [ period, current, revision.value ]);

    if (!base || !current) {
        return <div class="screen plan"><p class="ink-2">Asking Caius what today is…</p></div>;
    }

    const step = (n: number) => setKey(period === "day" ? addDays(current, n) : period === "week" ? addWeeks(current, n) : addMonths(current, n));
    const title = period === "day" ? dayLabel(current) : period === "week" ? weekLabel(current) : monthLabel(current);

    return (
        <div class="screen plan">
            <header class="today-head">
                <div>
                    <h1>Plan</h1>
                    <p class="ink-2">{title}</p>
                </div>
                <button type="button" class="icon-btn" aria-label="Settings" onClick={openSettings}><Icon name="settings" /></button>
            </header>
            <div class="plan-controls">
                <div class="segmented" role="tablist">
                    {PERIODS.map((p) => (
                        <button key={p} type="button" role="tab" aria-selected={period === p} class={period === p ? "active" : ""}
                            onClick={() => { setPeriod(p); writeLocal("plan", { period: p }); setKey(null); setView(null); }}>
                            {p === "day" ? "Day" : p === "week" ? "Week" : "Month"}
                        </button>
                    ))}
                </div>
                <div class="stepper">
                    <button type="button" class="icon-btn" aria-label="Earlier" onClick={() => step(-1)}>‹</button>
                    <Button kind="quiet" onClick={() => setKey(null)}>{period === "day" && planBase !== base ? "Next day" : "Today"}</Button>
                    <button type="button" class="icon-btn" aria-label="Later" onClick={() => step(1)}>›</button>
                </div>
            </div>
            {closed && <p class="plan-closed ink-2">Wound down.</p>}
            {period === "day" && !closed && (
                <div class="plan-ritual">
                    <Button kind={current === planBase ? "primary" : "secondary"} disabled={today.value?.offline} onClick={() => openRitual("plan", current)}>
                        {current === base ? "Plan my day" : `Plan ${dayLabel(current)}`}
                    </Button>
                </div>
            )}
            {error && <p class="banner">{error}</p>}
            {view && view.key === current && <PeriodView view={view} />}
            {!closed && LANES.map((l) => <LaneView key={l.lane} lane={l.lane} title={l.title} into={current} />)}
        </div>
    );
}

function keyFor(period: PeriodKind, day: string) {
    return period === "day" ? day : period === "week" ? weekOf(day) : day.slice(0, 7);
}

function PeriodView({ view }: { view: PlanView }) {
    const cap = view.capacity;
    const open = (task: PlanTask, suggested = false) => openSheet(<TaskSheet task={task} periodKey={view.key} suggested={suggested} />);
    const tasks = [ ...view.critical, ...view.sections.flatMap((s) => s.tasks) ];
    return (
        <>
            {view.noteId === null && <p class="ink-2 plan-empty">No note for {periodLabel(view.key)} yet. Pull something in to start one.</p>}
            {(cap.totalMinutes > 0 || cap.target) && (
                <Card class="capacity">
                    <div class="label-caps">Capacity</div>
                    <p class="plan-cap">
                        <strong>{duration(cap.totalMinutes)}</strong> planned{cap.target ? ` of ${duration(cap.target.min).replace(/ h$/, "")}–${duration(cap.target.max)}` : ""}
                        {cap.unestimatedCount > 0 && <span class="ink-2"> · {cap.unestimatedCount} ~?</span>}
                    </p>
                </Card>
            )}
            {tasks.length > 0 && (
                <section class="list-group">
                    <h2 class="label-caps">On the list</h2>
                    <div class="rows">
                        {groupedRows(tasks, (t, trailing) => (
                            <TaskRow key={taskKey(t)} task={t} variant={t.critical ? "critical" : "list"} detail={t.section} trailing={trailing}
                                onOpen={() => open(t)} right={{ label: "✓ Done", tone: "moss", run: () => markDone(t) }} />
                        ))}
                    </div>
                </section>
            )}
            {view.onDeck.length > 0 && (
                <section class="list-group">
                    <h2 class="label-caps">On deck</h2>
                    <div class="rows">{groupedRows(view.onDeck, (t, trailing) => <TaskRow key={taskKey(t)} task={t} variant="onDeck" trailing={trailing} onOpen={() => open(t)} />)}</div>
                </section>
            )}
            {view.suggested.length > 0 && (
                <section class="list-group">
                    <h2 class="label-caps">Suggested</h2>
                    <div class="rows">
                        {view.suggested.map((t) => (
                            <TaskRow key={taskKey(t)} task={t} variant="suggested" onOpen={() => open(t, true)}
                                right={{ label: "+ Accept", tone: "clay", run: () => acceptFromSwipe(t) }}
                                left={{ label: "Dismiss", tone: "berry", run: () => dismissSuggestion(t) }} />
                        ))}
                    </div>
                </section>
            )}
        </>
    );
}

/** One Pull in lane, 20 rows at a time. */
function LaneView({ lane, title, into }: { lane: Lane; title: string; into: string }) {
    const [ limit, setLimit ] = useState(PAGE);
    const [ result, setResult ] = useState<OpenResult | null>(null);
    useEffect(() => {
        let stale = false;
        api().open(lane, limit).then((r) => !stale && setResult(r), () => !stale && setResult({ total: 0, tasks: [] }));
        return () => {
            stale = true;
        };
    }, [ lane, limit, revision.value ]);

    const base = today.value?.key;
    const tasks = topLevelOf(result?.tasks ?? []).filter((t) => t.period !== into);
    if (!result || !tasks.length) {
        return null;
    }
    // Rows already on the period being viewed (and sub-items) are left out of the count too.
    const total = result.total - ((result.tasks.length) - tasks.length);
    return (
        <section class="list-group">
            <h2 class="label-caps">{title} <span class="mono">{tasks.length < total ? `${tasks.length} of ${total}` : total}</span></h2>
            <div class="rows">
                {tasks.map((t) => (
                    <TaskRow key={taskKey(t)} task={t} variant={t.critical ? "critical" : "list"}
                        detail={`${base ? relativePeriod(t.period, base).name : periodLabel(t.period)}${t.daysLate ? ` · ${t.daysLate} d late` : ""}${t.state === "in_progress" ? " · Doing" : ""}`}
                        onOpen={() => openSheet(<LaneSheet task={t} into={into} />)}
                        trailing={<span class="lane-more" aria-hidden="true">⋯</span>} />
                ))}
            </div>
            {tasks.length < total && (
                <Button kind="quiet" onClick={() => setLimit(limit + PAGE)}>Show {Math.min(PAGE, total - tasks.length)} more</Button>
            )}
        </section>
    );
}

/**
 * ⋯ on a lane row: Pull in to the period being viewed, today, tomorrow (and the next workday when
 * tomorrow isn't one), this week or next week, each named from today; Somewhere else… opens Forward.
 * Then Done, Drop…, Why.
 */
function LaneSheet({ task, into }: { task: OpenTask; into: string }) {
    const ref = refOf(task);
    const base = today.value?.key;
    const targets = base
        ? [ ...new Set([ into, base, addDays(base, 1), nextWorkdayKey(base), weekOf(base), addWeeks(weekOf(base), 1) ]) ].filter((k) => k !== task.period)
        : into !== task.period ? [ into ] : [];
    const pull = (to: string) => {
        const where = base ? relativePeriod(to, base) : { name: periodLabel(to), detail: null };
        haptic("tick");
        closeSheet();
        holdWrite(ref!, "forwarded", `Pulled in to ${where.detail ? `${where.name.toLowerCase()}, ${where.detail}` : where.name}`, () => api().forward([ { ...ref!, to } ]));
    };
    return (
        <>
            <SheetTitle title={displayText(task.text).text} sub={`${base ? relativePeriod(task.period, base).name : periodLabel(task.period)} · ${task.section ?? ""}`} />
            <OriginBlock task={task} />
            {ref && targets.map((to) => {
                const where = base ? relativePeriod(to, base) : { name: periodLabel(to), detail: null };
                return <SheetAction key={to} glyph="↓" tone={to === into ? "clay" : undefined} label={`Pull in to ${where.name}`}
                    detail={[ where.detail, base && to === nextWorkdayKey(base) && to !== addDays(base, 1) ? "next workday" : null, to === into ? "viewing" : null ].filter(Boolean).join(" · ") || undefined} onClick={() => pull(to)} />;
            })}
            {ref && <SheetAction glyph="arrow_forward" label="Somewhere else…" detail="▸" onClick={() => openSheet(<ForwardSheet task={task} />)} />}
            {ref && <SheetAction glyph="check" tone="moss" label="Done" onClick={() => markDone(task)} />}
            {ref && <SheetAction glyph="close" tone="berry" label="Drop…" onClick={() => openSheet(<DropSheet task={task} />)} />}
            {ref && <SheetAction glyph="delete" tone="berry" label="Delete" onClick={() => deleteTask(task)} />}
            <SheetAction glyph="help" label="Why is this here?" onClick={() => openSheet(<ExplainSheet task={task} />)} />
        </>
    );
}
