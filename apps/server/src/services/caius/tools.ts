/**
 * The Caius planning tools for the AI assistant and the MCP server. Each tool takes its input
 * schema from `schemas.ts` and runs the matching operation of `service.ts`, which holds the logic
 * and the lock; the routes under `/api/caius/*` call the same operations.
 */

import type { NoteStore } from "@triliumnext/caius";
import { defineTools } from "@triliumnext/core/src/services/llm/tools/tool_registry.js";
import type { z } from "zod";

import { toolInputs } from "./schemas.js";
import { createCaiusService, type InputsReader } from "./service.js";
import type { DayWeather } from "./weather.js";

export function createCaiusTools(
    store?: NoteStore,
    weatherOf?: (latitude: number, longitude: number, date: string) => Promise<DayWeather | undefined>,
    inputsOf?: InputsReader
) {
    const service = createCaiusService(store, weatherOf, inputsOf);

    return defineTools({
        caius_plan: {
            description: "Read the plan of one day, week or month note: its sections, tasks (each with its area, time block and pinned clock), estimates and capacity (a day's total is Foundation's; capacity.areas has Growth and Recharge apart; a day's capacity.load is the one over figure, the list's Foundation against the focus figure, with On deck apart as what it would add), plus its Meetings bullets and the Context lines in force (expired ones apart), and for a day with a brief the groups and meeting names its drawing uses (drawn). Use it to see what is planned for a period.",
            inputSchema: toolInputs.plan,
            async: true,
            execute: parsed(toolInputs.plan, service.plan)
        },

        caius_open: {
            description: "List open tasks across the Journal by lane (overdue, today, week, orbit, planning_ahead, someday, suggested), with each task's noteId and listItemId and, for overdue tasks, how many days late. Use it to find what needs attention.",
            inputSchema: toolInputs.open,
            async: true,
            execute: parsed(toolInputs.open, service.open)
        },

        caius_explain: {
            description: "Explain why a task is in its lane: the rule and the source that placed it, and its origin: the note it was copied from (or its own note), the headings above it, the item it sits under, the items beside it and the paragraph before its list. Use it when asked why a task is overdue, due today or suggested, or when a task's words don't say what it is for.",
            inputSchema: toolInputs.explain,
            async: true,
            execute: parsed(toolInputs.explain, service.explain)
        },

        caius_context: {
            description: "Read the Context in force for a day: the Context lines of that day's note, the last three workday notes, the current week note and, on a Monday, last week's. Expired lines are left out, and a line in several notes is returned once. Use it to see what is known about the state of things before planning a day.",
            inputSchema: toolInputs.context,
            async: true,
            execute: parsed(toolInputs.context, service.context)
        },

        caius_inputs: {
            description: "Read the day's outside inputs: Jira tickets handed off to the user (Dev Verify, QA, Code Review) with their age, recent comments that mention or ask the user, which tickets Jira calls done, the day's calendar events from the iCal feeds, and the capacity the meetings leave. Pass the day's Context lines so a line such as \"QRS-2590 is open\" beats Jira's Done. A source that fails is named in errors and the rest still return. An answer is reused for 15 minutes; pass refresh to read again.",
            inputSchema: toolInputs.inputs,
            async: true,
            execute: parsed(toolInputs.inputs, service.inputs)
        },

        caius_add: {
            description: "Add tasks to a day, week or month note, in a section or the Important block (text), under a day's time block (block: morning, afternoon or evening), in a day's On deck (onDeck: true, text: something he would like to do that day, tracked but not on his list until Plan my day puts it there), or the Suggested section (key, title, because and minutes, written as \"Get KEY title done: because why (~30m)\"; free text is rejected unless already in that shape). Give an area (foundation, growth or recharge) to write its marker (Growth 🌱, Recharge 🔋); a day's task with an area and no other place is filed by it: Growth and Recharge under Evening, Foundation under Morning when the note has that heading. `under` (a task's id or ref in the same note) makes the new task its last sub-item. Takes a list of items.",
            inputSchema: toolInputs.add,
            async: true,
            mutates: true,
            execute: parsed(toolInputs.add, service.add)
        },

        caius_accept: {
            description: "Accept suggested tasks: move them from a Suggested section to the end of the user's main list, in the order given, or into a section the user names or the Important block. Takes a list of items.",
            inputSchema: toolInputs.accept,
            async: true,
            mutates: true,
            execute: parsed(toolInputs.accept, service.accept)
        },

        caius_dismiss: {
            description: "Dismiss suggested tasks so they are not suggested again. Takes a list of items.",
            inputSchema: toolInputs.dismiss,
            async: true,
            mutates: true,
            execute: parsed(toolInputs.dismiss, service.dismiss)
        },

        caius_remove: {
            description: "Delete tasks from their notes for good, each with its sub-items, in any state: a line written by mistake, or one that is there twice. Nothing is left behind and nothing records it, so it can't be undone; a task the user decided against is dropped with caius_set_state (cancelled, with the reason) instead, which keeps the line. Only on the user's word delete or remove. A Suggested item is refused (suggested): dismiss it. Takes a list of items.",
            inputSchema: toolInputs.remove,
            async: true,
            mutates: true,
            execute: parsed(toolInputs.remove, service.remove)
        },

        caius_set_state: {
            description: "Mark tasks done, doing or cancelled. A cancelled task needs a reason. A tick that closes a parent's last open sub-item answers parentComplete: ask the user before ticking the parent. Takes a list of items.",
            inputSchema: toolInputs.setState,
            async: true,
            mutates: true,
            execute: parsed(toolInputs.setState, service.setState)
        },

        caius_set_area: {
            description: "Give tasks an area: foundation (the day job, no marker), growth (🌱 at the start of the task) or recharge (🔋). Writes, replaces or removes the marker and nothing else of the task; a task that already has that area is unchanged. Takes a list of items.",
            inputSchema: toolInputs.setArea,
            async: true,
            mutates: true,
            execute: parsed(toolInputs.setArea, service.setArea)
        },

        caius_place: {
            description: "Move tasks within their own day note: into a time block (morning, afternoon, evening), onto On deck (onDeck: true) or onto the list (onDeck: false), and before or after another item there. The task keeps its words, state, sub-items and id; to move it to another day use caius_forward. An Important task stays in the Important block. `under` an id or ref makes the task (with nothing under it) that task's last sub-item; `under` { text, est?, area? } makes a new parent where the first item stood, the items under it in order; `out: true` lifts a sub-item to right after its parent. One level only (too_deep); both in one note (other_note). Takes a list of items.",
            inputSchema: toolInputs.place,
            async: true,
            mutates: true,
            execute: parsed(toolInputs.place, service.place)
        },

        caius_set_estimate: {
            description: "Set tasks' estimates in minutes (5 to 600), written as the ~30m token on the task, replacing one already there. A parent's estimate covers its sub-items. Takes a list of items.",
            inputSchema: toolInputs.setEstimate,
            async: true,
            mutates: true,
            execute: parsed(toolInputs.setEstimate, service.setEstimate)
        },

        caius_reword: {
            description: "Replace tasks' words, keeping each task's id, state, area marker, estimate, from and scheduled links, and its clock unless the new words start with one. A link stays when its text is still in the words; otherwise it is listed in dropped, and droppedKeys names a ticket key the words lost (its ask is offered again). A moved copy is refused (moved): reword the copy it moved to. Change words this way, never by cancelling a task and adding it again. Takes a list of items.",
            inputSchema: toolInputs.reword,
            async: true,
            mutates: true,
            execute: parsed(toolInputs.reword, service.reword)
        },

        caius_show: {
            description: "Show a view on the phone, drawn from this result: day (date, and optionally area to open on; it opens on the area that is over), days (from and count, 2 to 7, with the week row), item (item: { noteId, listItemId }, or a ticket key: the task, its trail, origin, the ticket and what was said about it) or slipping (the tasks that keep moving, and the overdue count; period narrows it). Every row carries its noteId, listItemId and ref. A row with hidden: true is a closed sub-item sent for counting; never list it. Reads only. Show one when the user asks to see something, or when the answer is a load or a day's shape that runs over; never two in one reply, and never about something the user isn't talking about. Keep the line around it to the gist: the figures are on the view, and sentence has them in words for a client that draws none.",
            inputSchema: toolInputs.show,
            async: true,
            execute: parsed(toolInputs.show, service.show)
        },

        caius_forward: {
            description: "Forward tasks to another day, week or month note: marks each as rescheduled and copies it to the target. The source can be a day, week or month note too. Takes a list of items; `to` is YYYY-MM-DD, YYYY-Www or YYYY-MM. To a day, onDeck: true puts the copy on its On deck (he would like to do it then), onDeck: false on its list proper (he needs to), critical: true in its Important block; left out, an On deck task stays On deck and any other keeps its heading.",
            inputSchema: toolInputs.forward,
            async: true,
            mutates: true,
            execute: parsed(toolInputs.forward, service.forward)
        },

        caius_assign_ids: {
            description: "Give every list item in the Journal (or only in noteId) that has no list item id a stable one, so the caius_* tools and Trilium's task actions can target it. Reports, per note, how many items get an id and, on a dry run, their text. It is a dry run unless dryRun is false; show that first.",
            inputSchema: toolInputs.assignIds,
            async: true,
            mutates: true,
            execute: parsed(toolInputs.assignIds, service.assignIds)
        },

        caius_meetings: {
            description: "Write the Meetings block of a day note, today or an earlier day (a later date answers error not_today unless early): plain clock lines such as \"10:00 Standup (Sam, Riley)\", never tasks. Without items, the lines come from the day's calendar: declined and all-day events left out, up to four first names, and (overlaps) on meetings that overlap. Replaces only that block; creates the day note if missing. dryRun shows the change without writing. In Plan my day, caius_plan_apply writes it.",
            inputSchema: toolInputs.meetings,
            async: true,
            mutates: true,
            execute: parsed(toolInputs.meetings, service.meetings)
        },

        caius_context_add: {
            description: "Add one Context line to a day note (date) or an ISO week note (week): a plain bullet under ### Context, never a task. A line about the state of things goes in the week note; only a line about one day goes in that day's note. Given date, a line with a clock time or today, tonight, this morning, afternoon or evening stays on the day; otherwise these move to a week note, with detail \"moved to the week note\": next week, to next week's note; a weekday range (Thu-Fri), until its last day; a single weekday (Tue) or next Tue, on that day alone; this week, all week, until a weekday or date, or a ticket key, with no end; a state (is open, out, off or down, away, on leave, covering, freeze, on PTO, vacation or holiday), ending that day. Anything else stays on the day. until is written as (until Fri 6 Nov). Text already in force is skipped as duplicate. Creates the heading and the note if missing. dryRun shows the change without writing.",
            inputSchema: toolInputs.contextAdd,
            async: true,
            mutates: true,
            execute: parsed(toolInputs.contextAdd, service.contextAdd)
        },

        caius_context_keep: {
            description: "Keep Context lines the user agreed to keep or carry: writes each to the ISO week note of date, the day being planned or wound down to (the step's data.keepDate), never to a day note. A line already in force there is skipped as duplicate. The user's yes to the keep or carry question is the yes; no second dry run is needed.",
            inputSchema: toolInputs.contextKeep,
            async: true,
            mutates: true,
            execute: parsed(toolInputs.contextKeep, service.contextKeep)
        },

        caius_brief_write: {
            description: "Write the day's Morning Brief, today's or an earlier day's (a later date answers error not_today unless early): a \"🌅 Morning Brief\" child of the day note holding the header's include-note, the picks as \"Get X done: because Y (~30m)\" lines (only those that name a task of the day's main list, in its order; the rest come back in droppedPicks) and each section rendered from markdown, plus its \"Header\" child with the date line, the headline, the drawing (as caius_header draws it, with the groups laid out again from the main list) and a row of each group's time and name. groups cuts the day's list into 1 to 6 runs of related work, each a name of 10 characters or fewer and its tasks by ref, key or words; without it, the groups the brief keeps, else one per heading; a task in none joins the group of the task above it, and items that name no task come back in ungrouped. meetings gives each meeting on the drawing a short name of 10 characters or fewer. Adds one include-note of the header at the top of the day note if it isn't there, and records each ask in followUps that a section names (#caiusRaised), so it isn't raised again for 7 days. A re-run updates the same notes, and the weather's coordinates come from the standing note. dryRun shows the change without writing. In Plan my day, caius_plan_apply writes the brief.",
            inputSchema: toolInputs.briefWrite,
            async: true,
            mutates: true,
            execute: parsed(toolInputs.briefWrite, service.briefWrite)
        },

        caius_skip_catchup: {
            description: "Skip Plan my day's catch-up for a day: labels that day's note #caiusSkipCatchup=<date>, so the last workday's open tasks are left where they are and the catchup step no longer asks. Creates the day note if missing.",
            inputSchema: toolInputs.skipCatchup,
            async: true,
            mutates: true,
            execute: parsed(toolInputs.skipCatchup, service.skipCatchup)
        },

        caius_start_day: {
            description: "Between midnight and the rollover, make today's calendar date the day Caius plans (\"It's Monday now\"): labels its day note #caiusStarted with the time, so that night's rollover is 00:00. back: true takes it back. Outside those hours it writes nothing (not_small_hours). One call, nothing to ask.",
            inputSchema: toolInputs.startDay,
            async: true,
            mutates: true,
            execute: parsed(toolInputs.startDay, service.startDay)
        },

        caius_finished: {
            description: "Record that the user says tickets are finished when they are not tasks to tick: labels today's day note #caiusFinished=<key>, so Wind down and Plan my day leave them out of the candidates for 30 days, and caius_add won't suggest them. Also dismisses their Suggested items on day notes from today on. Use it whenever the user says a ticket is done that isn't on the list. No dry run: the user's word is the yes.",
            inputSchema: toolInputs.finished,
            async: true,
            mutates: true,
            execute: parsed(toolInputs.finished, service.finished)
        },

        caius_winddown: {
            description: "Run one step of the Wind down conversation for the day being closed (date); every step works against the next workday. Steps in order: open (the live tasks of the day, its On deck included, the last three workdays and the week, each with a proposed fate, the next workday's On deck for a day's leftover, and jiraDone when Jira calls its ticket done, and older overdue tasks as a count), next (candidates for the next workday's Suggested (Foundation tickets and week items, and Growth and Recharge picks from active projects), its list and On deck, its meetings with titles and times, its capacity, its load with over: true when the Foundation list, On deck and the leftovers pass the focus target, its Growth load, and overlaps), context (the Context in force and the lines to keep or carry, which caius_winddown_apply writes from the user's answer; its question always ends with the one line asking what to add). Returns { step, title, data, question, next, standing }: question is what the step needs answered; cover it in your own words in the one message the conversation sends, in the rundown or its last line, never word for word and never repeating the cards' lists; a null question means nothing to ask. title heads the step's answer card. Call the step named by next, send the one message, then call caius_winddown_apply once with the user's answers. Reads only; every date comes with a display string (the …Label fields) to use as given.",
            inputSchema: toolInputs.winddown,
            async: true,
            execute: parsed(toolInputs.winddown, service.winddown)
        },

        caius_planday: {
            description: "Run one step of the Plan my day conversation for date, today or a missed earlier day; a later date answers error not_today, a question for the user: plan it now? Only after the user's yes, run it with early: true on every call. Steps in order: catchup (the open tasks of every workday since the last closed one, unless the catch-up was skipped for date), inputs (how the last workday closed as yesterday, the day's On deck items first, each with a proposed fate, candidates new since the last brief, the Meetings block to write, overlaps, the day's one capacity block (Foundation's), its Growth load, the Growth and Recharge picks beside the Foundation candidates, the unmarked tasks to give an area, the nests it offers (an ask under the meeting its asker is in, three or more tasks of one project under one item; each a yes or skip from the user, a yes written with caius_plan_apply's nest), and on a day at least half booked a task to move to the next workday when the work is over the focus target, or a summary that it fits; the lines to carry, which caius_plan_apply writes from the user's answer; there is no evening question), brief (the day's span from the standing note's Rhythm, the main list the picks come from with each task's ref, the groups the drawing lays out, the meeting titles to name, the standing note's Brief rules and the input caius_brief_write takes). Returns { step, title, data, question, next, standing }: question is what the step needs answered; cover it in your own words in the one message the conversation sends, in the rundown or its last line, never word for word and never repeating the cards' lists; a null question means nothing to ask. title heads the step's answer card. Call catchup, then inputs, send the one message, then call caius_plan_apply once with the user's answers; the brief step is for caius_brief_write outside that flow. Reads only; every date comes with a display string (the …Label fields) to use as given.",
            inputSchema: toolInputs.planday,
            async: true,
            execute: parsed(toolInputs.planday, service.planday)
        },

        caius_plan_apply: {
            description: "Make every write of a Plan my day conversation in one call, after the user has answered what the steps asked: the catch-up, a fate for every On deck item (the one he named in onDeck, else the one the inputs step proposed), the candidates the user took in the user's order (each to the end of the list, or first, before or after an item the user names; a Growth or Recharge pick is written with its marker under Evening or the block named), items of the list the user asked to reorder, the nests the user said yes to (nest: items under an item of the list or a new { text, est? } parent, written after the accepts and moves; a candidate it names is taken, and a call with only nest needs no brief, as one with only move), the keep or carry lines, finished tickets, candidates put off for today (not a dismissal), areas he gave tasks, Context lines, forwards, the Meetings block, and the brief with its picks, Follow up, drawing and weather. Every id comes from caius_planday's step data. Write only the brief's headline, groups (always: his whole list as this call leaves it cut into 1 to 6 runs of related work, each named in 10 characters or fewer, with its tasks by ref: l… on the list, o… from the catch-up, c… a candidate taken in this call, or ticket key), meetings (a short name for each of the inputs step's meetingTitles) and extra sections. No dry run: the user has answered. Answers what was written and what was skipped, with a reason; a re-run with the same input changes nothing. A call with said and only move, no brief, at any point in the conversation, just reorders the list, and redraws the header when that changes the picks. A correction after the plan is one more call with said, only the corrected answers and the brief again.",
            inputSchema: toolInputs.planApply,
            async: true,
            mutates: true,
            execute: parsed(toolInputs.planApply, service.planApply)
        },

        caius_winddown_apply: {
            description: "Make every write of a Wind down conversation in one call, after the user has answered what the steps asked: what is done, the fates the user named (a forward, to a day's On deck unless onDeck: false or critical: true, or a drop only on the user's word drop, cancel or not doing, with the reason), the proposed fate for every open item not named, the next workday's candidates the user took in order (each to the end of the list, or first, before or after an item the user names; a Growth or Recharge pick is written with its marker under Evening or the block named), items of its list the user asked to reorder, the keep and carry lines, finished tickets, candidates put off (not a dismissal), areas he gave tasks and Context lines for the next workday, and last, the header of a day that has a brief, drawn again from the note as it ends. Every id comes from caius_winddown's step data. No dry run: the user has answered. Answers what was written and what was skipped, with a reason, and next: \"planday\" with nextCall { tool: \"caius_planday\", date } and planday { catchup, inputs }, those two steps of Plan my day already run, when the next workday is today (a morning Review of an older day), so Plan my day goes on for it in the same reply; a re-run changes nothing. A correction after the apply is one more call with only what he corrected, such as one fate; it changes only that.",
            inputSchema: toolInputs.windDownApply,
            async: true,
            mutates: true,
            execute: parsed(toolInputs.windDownApply, service.windDownApply)
        },

        caius_header: {
            description: "Draw the day as terrain, from standup to bedtime, and attach it to a note as terrain.svg: meetings raise the line in a bump with a dot, and each group of planned work in a hill, higher the more tasks it holds, a group holding an Important task in clay. Give latitude and longitude to add today's weather. A second call updates the same attachment. Returns the attachment id and the <img> snippet to put in the note; it does not change the note's text.",
            inputSchema: toolInputs.header,
            async: true,
            mutates: true,
            execute: parsed(toolInputs.header, service.header)
        }
    });
}

export const caiusTools = createCaiusTools();

/** Parses the arguments against `schema`, then runs `operation` on the result. */
function parsed<S extends z.ZodType, R>(schema: S, operation: (input: z.output<S>) => Promise<R>) {
    return (args: unknown) => operation(schema.parse(args));
}
