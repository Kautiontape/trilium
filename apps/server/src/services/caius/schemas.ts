/**
 * The input schemas of the Caius operations. The `caius_*` tools take `toolInputs`; the
 * `/api/caius/*` routes take `routeInputs`, which add an optional `expectedBlobId` to each item
 * that acts on a note of its own.
 */

import { AREAS, BLOCKS, isPeriodKey, NAME_LENGTH, parseEstimate, PERIODS } from "@triliumnext/caius";
import { z } from "zod";

export const LANES = ["overdue", "today", "week", "orbit", "planning_ahead", "someday", "suggested"] as const;
export const DEFAULT_OPEN_LIMIT = 50;

/** A string that names a day, ISO week or month that exists, such as `2026-10-27`, `2026-W44` or `2026-10`. */
const periodKey = (kind: "day" | "week" | "month") =>
    z.string().regex(PERIODS[kind].pattern).refine((key) => isPeriodKey(kind, key), `Must be a ${PERIODS[kind].shape} that exists`);

const taskRef = {
    noteId: z.string().describe("The note the task is in, as returned by caius_open or caius_plan"),
    listItemId: z.string().describe("The task's list item id, as returned by caius_open or caius_plan")
};

const version = {
    expectedBlobId: z.string().optional().describe("The note's blobId the client acted on; the item is skipped as stale when the note has changed since")
};

const dryRun = z.boolean().optional().describe("Report what would change without writing anything");
const html = z.boolean().optional().describe("On a dry run, return each note's full before and after HTML instead of a summary of the change");

/** A Suggested line in its one format, `Get QRS-1 Check the export done: because it waits (~30m)`. */
const SUGGESTED_LINE = /^Get \S.* done: because \S.* \(~\d+m\)$/;
const SUGGESTED_SHAPE = "A Suggested item takes key, title, because and minutes, written as \"Get KEY title done: because why (~30m)\"; text is accepted only in that shape";

const addItem = z.object({
    date: periodKey("day").optional().describe("Day note, YYYY-MM-DD"),
    week: periodKey("week").optional().describe("Week note, YYYY-Www"),
    month: periodKey("month").optional().describe("Month note, YYYY-MM"),
    section: z.string().optional().describe("Heading to add the task under"),
    critical: z.boolean().optional().describe("Add the task to the Important block"),
    block: z.enum(BLOCKS as [ "morning", "afternoon", "evening" ]).optional().describe("A day only: the time block to file the task under (the Morning, Afternoon or Evening heading, made when missing), instead of a section"),
    area: z.enum(AREAS as [ "foundation", "growth", "recharge" ]).optional().describe("The task's area, written as its marker (🌱 Growth, 🔋 Recharge; Foundation has none). On a day with no section, critical, onDeck or block given, an area files the task by it: Growth and Recharge under Evening, Foundation under Morning when the note has that heading, else in the main list"),
    under: z.string().min(1).optional().describe("A task of the same note, by list item id or ref (l…): the new task becomes its last sub-item"),
    suggested: z.boolean().optional().describe("Add the task to the Suggested section, from key, title, because and minutes"),
    onDeck: z.boolean().optional().describe("A day only: add the task to the day's On deck section, for something he would like to do that day (\"I'd like to do X Thursday\"). Tracked, but not on his list until Plan my day puts it there. For something he needs to do that day, give a section or critical instead"),
    text: z.string().optional().describe("The task text. Not for a Suggested item, unless already in its \"Get KEY title done: because why (~30m)\" shape."),
    key: z.string().regex(/^[A-Za-z][A-Za-z0-9]+-\d+$/, "Must be a Jira key such as QRS-101").transform((key) => key.toUpperCase()).optional()
        .describe("Suggested: the Jira key, linked in the line"),
    title: z.string().trim().min(1).optional().describe("Suggested: what to get done, such as \"Check the invoice export in QA\""),
    because: z.string().trim().min(1).optional().describe("Suggested: why today, such as \"sitting in QA Testing for 3 days\""),
    minutes: z.number().int().positive().optional().describe("Suggested: the size in minutes"),
    source: z.string().optional().describe("A Jira key or URL, linked in the task and used to spot duplicates"),
    est: z.string().optional().describe("Estimate such as 30m, 2h or 1h30m; not for a Suggested item")
}).refine(
    (item) => [item.date, item.week, item.month].filter((v) => v !== undefined).length === 1,
    "Give exactly one of date, week or month"
).refine(
    (item) => [item.section !== undefined, item.critical, item.suggested, item.onDeck, item.block !== undefined, item.under !== undefined].filter(Boolean).length === 1
        || ([item.section !== undefined, item.critical, item.suggested, item.onDeck, item.block !== undefined, item.under !== undefined].every((given) => !given) && item.area !== undefined && item.date !== undefined),
    "Give exactly one of section, critical, suggested, onDeck, block or under (or, on a day, an area alone to file the task by it)"
).refine(
    (item) => !(item.under !== undefined && item.suggested),
    "A Suggested item can't go under a task"
).refine(
    (item) => item.block === undefined || item.date !== undefined,
    "Only a day note has time blocks: give date with block"
).refine(
    (item) => !item.suggested || item.area === undefined,
    "A Suggested item has no area until it is accepted"
).refine(
    (item) => !item.onDeck || item.date !== undefined,
    "Only a day note has an On deck section: give date with onDeck"
).refine(
    (item) => item.suggested || (!!item.text?.trim() && [item.key, item.title, item.because, item.minutes].every((v) => v === undefined)),
    "Give text; key, title, because and minutes are for a Suggested item"
).refine(
    (item) => !item.suggested || (item.text === undefined
        ? item.title !== undefined && item.because !== undefined && item.minutes !== undefined
        : SUGGESTED_LINE.test(item.text.trim()) && [item.key, item.title, item.because, item.minutes].every((v) => v === undefined)),
    SUGGESTED_SHAPE
).refine(
    (item) => !item.suggested || item.est === undefined,
    "A Suggested item carries its size in minutes; don't give est as well"
).transform(({ key, title, because, minutes, text, ...item }) => ({
    ...item,
    text: text ?? `Get ${key ? `${key} ` : ""}${title} done: because ${because?.replace(/^because\s+/i, "")} (~${minutes}m)`,
    ...(key && item.source === undefined ? { source: key } : {})
}));

const acceptItem = z.object({
    ...taskRef,
    section: z.string().optional().describe("Heading to move the task under, only when the user names one. Without section or critical, the task joins the end of the main list."),
    critical: z.boolean().optional().describe("Move the task into the Important block"),
    position: z.number().int().positive().optional().describe("With section or critical: 1-based place in the destination list; default the end")
}).refine(
    (item) => [item.section !== undefined, item.critical].filter(Boolean).length <= 1,
    "Give at most one of section or critical"
).refine(
    (item) => item.position === undefined || item.section !== undefined || !!item.critical,
    "position needs a section or critical"
);

const dismissItem = z.object(taskRef);

const removeItem = z.object(taskRef);

const stateItem = z.object({
    ...taskRef,
    state: z.enum(["done", "doing", "cancelled"]).describe("The state to put the task in"),
    reason: z.string().optional().describe("Why the task was cancelled; required for cancelled")
}).refine((item) => item.state !== "cancelled" || !!item.reason?.trim(), "A cancelled task needs a reason");

const areaItem = z.object({
    ...taskRef,
    area: z.enum(AREAS as [ "foundation", "growth", "recharge" ]).describe("The area to give the task: foundation (the day job, no marker), growth (🌱) or recharge (🔋)")
});

const placeItem = z.object({
    ...taskRef,
    block: z.enum(["morning", "afternoon", "evening"]).optional().describe("The time block to put the task in, at the end of its list unless before or after says where"),
    onDeck: z.boolean().optional().describe("true: put the task on the day's On deck; false: on its list proper"),
    before: z.string().optional().describe("Put the task before this item of the list, by its list item id"),
    after: z.string().optional().describe("Put the task after this item of the list, by its list item id"),
    under: z.union([
        z.string().min(1),
        z.object({
            text: z.string().trim().min(1),
            est: z.string().optional(),
            area: z.enum(AREAS as [ "foundation", "growth", "recharge" ]).optional()
        })
    ]).optional().describe("A task's list item id or ref (l…): the task, with nothing under it, becomes its last sub-item. Or { text, est?, area? }: a new parent is made where the first item stood and the items go under it, in order"),
    out: z.literal(true).optional().describe("true: lift a sub-item to right after its parent")
});

const estimateItem = z.object({
    ...taskRef,
    minutes: z.number().int().min(5).max(600).describe("The estimate in whole minutes, 5 to 600")
});

const rewordItem = z.object({
    ...taskRef,
    text: z.string().trim().min(1).describe("The task's new words only. Its id, state, area marker, estimate, from and scheduled links stay; a leading HH:MM replaces its clock. A link stays on its text when that text is still in the words")
});

const forwardItem = z.object({
    ...taskRef,
    to: z.string().refine(
        (to) => isPeriodKey("day", to) || isPeriodKey("week", to) || isPeriodKey("month", to),
        "Forwarding takes a day YYYY-MM-DD, an ISO week YYYY-Www or a month YYYY-MM that exists"
    )
        .describe("The note to forward the task to: a day YYYY-MM-DD, an ISO week YYYY-Www or a month YYYY-MM"),
    onDeck: z.boolean().optional().describe("true: the copy goes in the target day's On deck (he would like to do it then); false: on its list proper (he needs to). Left out, it keeps its placement: an On deck task stays On deck when forwarded to a day"),
    critical: z.boolean().optional().describe("true: the copy goes in the target's Important block (it must happen)")
}).refine((item) => !(item.onDeck && item.critical), "Give onDeck or critical, not both")
    .refine((item) => !item.onDeck || isPeriodKey("day", item.to), "Only a day note has an On deck section");

const headerClock = z.string().regex(/^([01]\d|2\d):[0-5]\d$/, "Must be HH:MM, such as 09:30; after midnight it counts on from 24:00, as 25:00");

const headerDay = z.object({
    start: headerClock.describe("Where the day starts, HH:MM: standup, such as 10:00"),
    end: headerClock.describe("Where the day ends, HH:MM: bedtime, such as 23:00; 25:00 is 1:00 AM the next morning"),
    workEnd: headerClock.optional().describe("Where work ends and the evening begins, HH:MM. Defaults to 18:00."),
    events: z.array(z.object({
        start: headerClock,
        end: headerClock,
        title: z.string(),
        overlap: z.boolean().optional().describe("Draw it as a hollow circle: it overlaps another meeting. Meetings that overlap in time are found anyway.")
    })).describe("The day's meetings"),
    groups: z.array(z.object({
        start: headerClock,
        end: headerClock,
        name: z.string().describe(`The group's name, ${NAME_LENGTH} characters at most`),
        count: z.number().int().min(1).describe("How many tasks it holds, which sets the hill's height"),
        important: z.boolean().optional().describe("It holds a task of the Important block: drawn in clay")
    })).default([]).describe("The groups of planned work, each drawn as a hill")
});

/** A group of the day's list an answer names: a short name and the tasks in it. */
const groupAnswer = z.object({
    name: z.string().trim().min(1).max(NAME_LENGTH).describe(`A name of ${NAME_LENGTH} characters at most for the run of work, such as "Board", "Sec. fixes" or "QRS bugs"`),
    items: z.array(z.string().trim().min(1)).min(1).describe("Its tasks, each by its ref in the step data (l… on his list, o… from the catch-up, c… a candidate taken in this answer), ticket key or words")
});
const groupAnswers = z.array(groupAnswer).max(6)
    .describe("The day's list cut into 1 to 6 groups of related work, each drawn as one hill and one cell under the drawing; a task in none joins the group of the task above it. Left out or empty, the groups the brief keeps stay, else one per heading");
const meetingNames = z.array(z.object({
    title: z.string().min(1).describe("The meeting's title as the step data gives it"),
    name: z.string().trim().min(1).max(NAME_LENGTH).describe(`Its name on the drawing, ${NAME_LENGTH} characters at most, such as "Standup"`)
})).optional().describe("A short name for each meeting on the drawing; a meeting without one is drawn with its title cut to fit");
/** The three acts the header used to take: still read, so an older call doesn't fail, and not drawn. */
const oldActs = z.array(z.union([ z.string(), z.object({ range: z.string(), text: z.string() }) ])).optional()
    .describe("No longer used: give groups");

const coordinates = {
    latitude: z.number().min(-90).max(90).optional().describe("With longitude, adds the day's weather to the drawing"),
    longitude: z.number().min(-180).max(180).optional().describe("With latitude, adds the day's weather to the drawing")
};

const bothOrNeither = (input: { latitude?: number; longitude?: number }) => (input.latitude === undefined) === (input.longitude === undefined);

const header = headerDay.extend({
    noteId: z.string().describe("The note to draw the header on, as an image attachment named terrain.svg"),
    ...coordinates
}).refine(bothOrNeither, "Give latitude and longitude together, or neither");

/** The soft gate on a day that hasn't started: without it, a date after today answers error not_today. */
const early = z.boolean().optional().describe("True only once he said yes to writing a day that hasn't started yet; a date after today answers error not_today without it");

const briefWrite = z.object({
    date: periodKey("day").describe("The day the brief is for, YYYY-MM-DD"),
    early,
    headline: z.string().trim().min(1).describe("One sentence of 14 words or fewer that names the work"),
    groups: groupAnswers.optional(),
    meetings: meetingNames,
    acts: oldActs,
    picks: z.array(z.object({
        text: z.string().describe("\"Get X done\""),
        because: z.string().describe("Why today, such as \"sitting in Dev Verify for 6 days\""),
        minutes: z.number().int().positive().describe("The size in minutes")
    })).describe("What to get done today, written as \"Get X done: because Y (~30m)\" lines"),
    sections: z.array(z.object({
        title: z.string().trim().min(1).describe("The section's heading, such as \"Follow up\" or \"Heads-up\""),
        markdown: z.string().describe("The section's body as markdown")
    })).describe("The sections after the picks, in order"),
    header: headerDay.describe("The drawing, as caius_header takes it without noteId"),
    followUps: z.array(z.object({ key: z.string().regex(/^[A-Z][A-Z0-9]+-\d+$/, "Must be a Jira key such as QRS-101"), commentId: z.string() })).optional()
        .describe("The asks the brief step offered, as given. With a Follow up that has text, all are recorded so they aren't raised again for 7 days"),
    ...coordinates,
    dryRun
}).refine(bothOrNeither, "Give latitude and longitude together, or neither");

/** A finished answer: a Jira key, upper-cased, or anything else he called done, read as a done answer. */
const finishedAnswers = z.array(z.string().trim().min(1).transform((value) => /^[A-Za-z][A-Za-z0-9]+-\d+$/.test(value) ? value.toUpperCase() : value)).default([])
    .describe("Tickets the user says are finished, by key; a key that names an open item ticks it too. Anything else he called done is read as a done answer");
/** What an answer may name an item by, as `refs.ts` resolves it. */
const NAMED = "its id or ref from the step data (such as o3fa9c), a ticket key or its number, or a distinctive word of its text";
/** A day, week or month an answer sends a task to. */
const DESTINATION = "A day's ref (d1) or date YYYY-MM-DD, a week YYYY-Www or a month YYYY-MM, from the step's data.days, data.weeks or data.months";
const candidateRef = z.object({ candidateId: z.string().min(1).describe(`A candidate: ${NAMED}`) });
const lineRef = z.object({ lineId: z.string().min(1).describe(`A keep or carry line: ${NAMED}`) });
/** Where an item goes in his main list: first, or before or after an item of `data.list` or a candidate taken in the same call. */
const place = {
    first: z.boolean().optional().describe("true puts it at the top of his list"),
    before: z.string().min(1).optional().describe(`Put it just before this item of his list or a candidate taken in the same call: ${NAMED}`),
    after: z.string().min(1).optional().describe(`Put it just after this item of his list or a candidate taken in the same call: ${NAMED}`)
};
const placed = (item: { first?: boolean; before?: string; after?: string }) => [ item.first || undefined, item.before, item.after ].filter((v) => v !== undefined).length;
const dismissRef = candidateRef.extend({
    answered: z.boolean().optional().describe("true when he says he answered it in Chat: its ask never comes back as a Follow up, until a newer comment. Without it a dismissal holds 14 days")
});
/** Where a taken candidate is filed: a time block of the day and an area for its marker. */
const filing = {
    block: z.enum(BLOCKS as [ "morning", "afternoon", "evening" ]).optional().describe("The time block to file it under, when he names one. Without it a Growth or Recharge pick goes under Evening and a ticket under Morning when the note has that heading, else at the end of his list"),
    area: z.enum(AREAS as [ "foundation", "growth", "recharge" ]).optional().describe("Give it this area's marker instead of the one it came with (a pick's own area; a ticket's Foundation)")
};
const acceptRef = candidateRef.extend({ ...place, ...filing }).refine((item) => placed(item) <= 1, "Give at most one of first, before or after");
/** The area he gave a task of his list: any ref, id, ticket key or words the step data names it by. */
const areaAnswers = z.array(z.object({
    item: z.string().min(1).describe(`A task of his list, such as one of the step's data.unmarked: ${NAMED}`),
    area: z.enum(AREAS as [ "foundation", "growth", "recharge" ]).describe("foundation (the day job, no marker), growth (🌱) or recharge (🔋). Foundation writes nothing, and the task is not asked about again")
})).default([]).describe("The area he gave each task the inputs step listed as unmarked (a chore, a project task), or any task he named; written as its 🌱 or 🔋 marker, or taken off for foundation");
const moveRef = z.object({ listItemId: z.string().min(1).describe(`An item of his main list: ${NAMED}`), ...place })
    .refine((item) => placed(item) === 1, "Give exactly one of first, before or after");
const moves = z.array(moveRef).default([]).describe("Only when the user asks to reorder: items of his main list moved first, before or after another");
/** A grouping he said yes to: its items put under one task of his list or under a new parent. */
const nestAnswers = z.array(z.object({
    items: z.array(z.string().trim().min(1)).min(1)
        .describe(`The tasks to put under it, in order, each by ${NAMED}: an item of his list (l…), a candidate (c…, taken first when the call doesn't accept it) or a catch-up item (o…, the day's copy once the catch-up moves it in the same call)`),
    under: z.union([
        z.string().trim().min(1).describe(`A task of his list: ${NAMED}`),
        z.object({ listItemId: z.string().trim().min(1).optional(), ref: z.string().trim().min(1).optional(), text: z.string().optional() })
            .refine((task) => task.listItemId !== undefined || task.ref !== undefined)
            .transform((task) => task.listItemId ?? task.ref ?? "")
            .describe("A task of his list as the inputs step's data.nests offers it ({ listItemId, ref, text }): the same as its ref"),
        z.strictObject({
            text: z.string().trim().min(1).describe("The new parent's words, such as \"09:30 Standup\" or \"Caius fixes\""),
            est: z.string().trim().refine((est) => parseEstimate(est) !== null, "Must look like 15m, 2h or 1h30m").optional()
                .describe("The new parent's estimate, such as 15m, which covers the tasks under it")
        })
    ], { error: "under is a task of his list (an id or l… ref, or the { listItemId, ref, text } object the step offered) or a new parent { text, est? } with no other keys" }).describe("Where they go: a task of his list, the items becoming its last sub-items, or { text, est? }, a new parent made where the first item stood")
})).default([])
    .describe("Only the nests he said yes to, from the inputs step's data.nests or one Caius proposed: each one's items become sub-items of one task, written after the accepts and moves. Every item must be in the day's note: one still on another day is skipped other_note, and only the catch-up or a forward brings it here");
/** His reply word for word, which the apply reads the fates he named from and checks a dismissal against. */
const said = z.string().describe("His reply this call answers, word for word, such as \"110 is done. 111 later this week\". It never writes anything: when it seems to give an item something the call leaves out, nothing is written and the answer is a `check` to resolve. \"\" only for a call no reply of his asked for, such as a refresh");
const answerTexts = (what: string) => z.array(z.string().trim().min(1)).default([]).describe(what);

/** The evening answer the steps no longer ask: still read, so an older call doesn't fail, and ignored. */
const eveningAnswered = z.boolean().optional().describe("No longer used: ignored. The evening is planned with Growth and Recharge picks, taken through accept");

/** The agent's word that it checked what the last call's `check` asked about. */
const checked = z.boolean().optional().describe("true when the last call answered `check` and he didn't mean what his words seemed to say: the call is applied as given, without the check");

/** His yes to everything offered, which takes the candidates and the keep or carry lines. */
const asOffered = z.boolean().optional().describe("true when his yes or fine (\"fine\", \"ok\", \"sounds good\") takes everything offered: every candidate in the order shown and every keep or carry line, everything else as proposed. It never makes the heavy-day move (a `forward`) or a park (the item's month fate). The tool writes nothing from his words alone: a said that is only such a word, with neither this nor the specific fields, is a `check`");

const overlapAnswers = z.array(z.object({
    overlapId: z.string().min(1).describe("The overlap's overlapId from the step data"),
    take: z.string().trim().min(1).describe("The meeting he takes, by its title as the step gives it")
})).default([]).describe("His answer to each overlap question: the meeting he takes. Written as \"Taking X, not Y, at 11:00\" in the day's Context, and the other meeting leaves the day's Meetings, drawing and capacity");

const onDeckAnswers = z.array(z.object({
    listItemId: z.string().min(1).describe(`An On deck item of the day: ${NAMED}`),
    ...place,
    critical: z.boolean().optional().describe("true puts it in the Important block"),
    to: z.string().min(1).optional().describe(`Send it on instead of onto the list, such as back up to the week. ${DESTINATION}`),
    drop: z.string().trim().min(1).optional().describe("Only when the user says drop, cancel or not doing: the user's reason")
}).refine((item) => [ item.first || undefined, item.before, item.after, item.critical || undefined, item.to, item.drop ].filter((v) => v !== undefined).length <= 1,
    "Give at most one of first, before, after, critical, to or drop")).default([])
    .describe("His fate for each On deck item he named: onto his list (at the end, or first, before or after an item, or critical), to a day, week or month, or dropped. Every On deck item he didn't name takes the fate the inputs step proposed");

const planApply = z.object({
    date: periodKey("day").describe("The day being planned, YYYY-MM-DD"),
    early,
    said,
    checked,
    asOffered,
    catchup: z.enum([ "move_all", "skip", "review" ]).optional().describe("The answer to the catch-up question, when one was asked"),
    onDeck: onDeckAnswers,
    accept: z.array(acceptRef).default([]).describe("The candidates the user took (tickets, week items and the Growth and Recharge picks), in the order the user gave; each goes to the end of the list unless the user names a place (first, before or after). A pick is filed with its marker under Evening, or the block the user names"),
    move: moves,
    nest: nestAnswers,
    keep: z.array(lineRef).default([]).describe("The keep or carry lines the user said yes to"),
    finished: finishedAnswers,
    notToday: z.array(candidateRef).default([]).describe("Candidates the user put off (\"skip\", \"not today\"): a ticket or week item is offered again on the next workday, an ask comes back as a Follow up. Not a dismissal"),
    dismiss: z.array(dismissRef).default([]).describe("Only candidates the user says to dismiss, drop or isn't doing, in his words in said: kept off every list for 14 days. A Follow up he says he answered (\"answered Jordan in chat\") goes here by its key with answered: true. Each must be named in said (its key, number, author or a word of it), or the call answers a check"),
    areas: areaAnswers,
    evening: answerTexts("No longer used: each line is skipped (use_add) and nothing is written. A thing for the evening is added with caius_add (area growth or recharge, block evening) or taken as a pick through accept"),
    eveningAnswered,
    context: answerTexts("What the user said is worth knowing, each written as a Context line"),
    overlaps: overlapAnswers,
    forward: z.array(z.object({
        listItemId: z.string().min(1).describe(`A task: ${NAMED}`),
        to: z.string().min(1).describe(DESTINATION)
    })).optional().describe("Tasks the user moved, such as the heavy day's suggestion, each to one of the inputs step's data.days, data.weeks or data.months"),
    brief: z.object({
        headline: z.string().trim().min(1).describe("One sentence of 14 words or fewer that names the work"),
        groups: groupAnswers.optional(),
        meetings: meetingNames,
        acts: oldActs,
        sections: z.array(z.object({ title: z.string().trim().min(1), markdown: z.string() })).default([])
            .describe("Sections after the picks, such as Heads-up; Follow up is written by the tool")
    }).optional().describe("The brief's prose; the picks, the Follow up, the drawing and the weather come from the notes. Left out only on a call that just moves or nests items of his list or just adds Context lines"),
    groups: groupAnswers.optional().describe("Only with a call that just moves or nests: the groups for the new order, when they change"),
    acts: oldActs,
    headline: z.string().trim().min(1).optional()
        .describe("Only with a call that just moves or nests: the headline for the new order. Without it, a move or nest that changes the picks writes a plain one")
}).refine((input) => input.brief !== undefined || onlyMoves(input) || onlyContext(input), "Give brief, unless the call only moves or nests items of his list or only adds Context lines");

type Answers = { onDeck?: unknown[]; move: unknown[]; nest: unknown[]; catchup?: unknown; accept: unknown[]; keep: unknown[]; finished: unknown[]; notToday: unknown[]; dismiss: unknown[]; areas: unknown[]; context: unknown[]; overlaps: unknown[]; forward?: unknown[] };

/** Whether a Plan my day answer only reorders or nests his list: `move`, `nest` or both, and nothing else. */
export function onlyMoves(input: Answers): boolean {
    return (input.move.length > 0 || input.nest.length > 0) && input.catchup === undefined && !input.forward?.length && !input.onDeck?.length
        && [ input.accept, input.keep, input.finished, input.notToday, input.dismiss, input.areas, input.context, input.overlaps ].every((answers) => answers.length === 0);
}

/** Whether a Plan my day answer only adds Context lines, as the retry of a line skipped as third person does. */
export function onlyContext(input: Answers): boolean {
    return input.context.length > 0 && input.catchup === undefined && !input.forward?.length && !input.onDeck?.length
        && [ input.move, input.nest, input.accept, input.keep, input.finished, input.notToday, input.dismiss, input.areas, input.overlaps ].every((answers) => answers.length === 0);
}

const windDownApply = z.object({
    date: periodKey("day").describe("The day being closed, YYYY-MM-DD; the rest works against the next workday"),
    said,
    checked,
    asOffered,
    done: z.array(z.string().min(1)).default([]).describe(`The open items the user says are done, each by ${NAMED}`),
    fates: z.array(z.object({
        listItemId: z.string().min(1).describe(`An open item: ${NAMED}`),
        to: z.string().min(1).optional().describe(`Where the user sends it. ${DESTINATION}`),
        onDeck: z.boolean().optional().describe("With a day in to: false when he needs to do it that day (\"I need to\", \"must\"), which puts it on that day's list proper. Left out, a day's task goes on its On deck: he would like to do it then"),
        critical: z.boolean().optional().describe("With a day in to: true when he says it is critical, which puts it in that day's Important block"),
        drop: z.string().trim().min(1).optional().describe("Only when the user says drop, cancel or not doing: the user's reason")
    }).refine((fate) => (fate.to === undefined) !== (fate.drop === undefined), "Give exactly one of to or drop")
        .refine((fate) => !(fate.onDeck && fate.critical), "Give onDeck or critical, not both")).default([])
        .describe("Fates the user named. Every open item not named keeps the fate the open step proposed"),
    accept: z.array(acceptRef).default([]).describe("Candidates the user took for the next workday (tickets, week items and the Growth and Recharge picks), in the user's order; each goes to the end of the list unless the user names a place (first, before or after). A pick is filed with its marker under Evening, or the block the user names"),
    move: moves,
    keep: z.array(lineRef).default([]).describe("Keep lines the user said yes to"),
    carry: z.array(lineRef).default([]).describe("Carry lines the user said yes to"),
    finished: finishedAnswers,
    notToday: z.array(candidateRef).default([]).describe("Candidates the user put off for the next workday: a ticket or week item is offered again the workday after, an ask comes back as a Follow up. Not a dismissal"),
    dismiss: z.array(dismissRef).default([]).describe("Only candidates the user says to dismiss, drop or isn't doing, in his words in said: kept off every list for 14 days. A Follow up he says he answered (\"answered Jordan in chat\") goes here by its key with answered: true. Each must be named in said (its key, number, author or a word of it), or the call answers a check"),
    areas: areaAnswers,
    evening: answerTexts("No longer used: each line is skipped (use_add) and nothing is written. A thing for the next workday's evening is added with caius_add (area growth or recharge, block evening) or taken as a pick through accept"),
    eveningAnswered,
    context: answerTexts("What the user said is worth knowing for the next workday, each a Context line"),
    overlaps: overlapAnswers
});

const writes = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item).min(1), dryRun, html });

const reads = {
    plan: z.object({
        period: z.enum(["day", "week", "month"]).describe("The kind of period note"),
        date: z.string().optional().describe("YYYY-MM-DD for a day, YYYY-Www for a week or YYYY-MM for a month. Defaults to the current period.")
    }),
    open: z.object({
        lane: z.enum(LANES).optional().describe("Only tasks in this lane"),
        limit: z.number().int().positive().optional().describe(`Maximum number of tasks to return. Defaults to ${DEFAULT_OPEN_LIMIT}.`)
    }),
    explain: z.object(taskRef),
    context: z.object({
        date: periodKey("day").describe("The day to gather Context for, YYYY-MM-DD")
    }),
    assignIds: z.object({
        noteId: z.string().min(1).optional().describe("Only this Journal note. Without it, every Journal note."),
        dryRun: z.boolean().default(true).describe("Report what would change without writing anything. Defaults to true; pass false to write."),
        html
    })
};

const show = z.object({
    view: z.enum([ "day", "days", "item", "slipping" ]).describe("day: one day; days: 2 to 7 days from from; item: one task or ticket; slipping: what keeps slipping"),
    date: periodKey("day").optional().describe("day: the day to show, YYYY-MM-DD. Defaults to today."),
    from: periodKey("day").optional().describe("days: the first day, YYYY-MM-DD. Defaults to today."),
    count: z.number().int().optional().describe("days: how many days, 2 to 7. Defaults to 5."),
    item: z.object(taskRef).optional().describe("item: the task, by its noteId and listItemId"),
    key: z.string().optional().describe("item: a ticket key such as QRS-101, with or without a task that names it"),
    area: z.enum(AREAS as [ "foundation", "growth", "recharge" ]).optional().describe("day: the area to open the view on. Defaults to the area that is over."),
    period: z.string().optional().describe("slipping: only tasks that moved on from a day in this day, week or month, such as 2026-W45")
});

const inputsClock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/, "Must be HH:MM, from 00:00 to 24:00");

const inputs = z.object({
    date: periodKey("day").describe("The day to read inputs for, YYYY-MM-DD"),
    context: z.array(z.string()).optional().describe("The day's Context lines. A line that names a ticket key and says it is open overrides Jira's Done."),
    keys: z.array(z.string()).optional().describe("More ticket keys to check for Done, such as those named in the week note's items and the Context lines"),
    workStart: inputsClock.optional().describe("Start of the work window, HH:MM. Defaults to 10:00."),
    workEnd: inputsClock.optional().describe("End of the work window, HH:MM. Defaults to 18:00.")
});

const meetings = z.object({
    date: periodKey("day").describe("The day note to write the Meetings block of, YYYY-MM-DD"),
    early,
    items: z.array(z.string()).optional().describe("The clock lines to write, such as \"10:00 Standup (Sam, Riley)\". Without them, the lines come from the day's calendar."),
    dryRun,
    refresh: z.boolean().optional().describe("Without items: read the calendar again instead of reusing what was read for that day in the last 15 minutes")
});

const contextAdd = z.object({
    date: periodKey("day").optional().describe("The day note to add the line to, YYYY-MM-DD: for a fact about that one day. A line that names a ticket, a state, a span of days or one weekday (that day alone) goes to a week note instead (next week's for \"next week\"), unless it has a clock time or a part of today."),
    week: periodKey("week").optional().describe("The ISO week note to add the line to, YYYY-Www: the default for a fact about the state of things"),
    text: z.string().trim().min(1).describe("The line, such as \"QRS-2590 is open\""),
    until: periodKey("day").optional().describe("The last day the line holds, YYYY-MM-DD; written as (until Fri 6 Nov)"),
    dryRun
}).refine((input) => (input.date === undefined) !== (input.week === undefined), "Give exactly one of date or week");

const contextKeep = z.object({
    date: periodKey("day").describe("The day being planned (Plan my day) or wound down to (Wind down's next workday), YYYY-MM-DD: the step's data.keepDate. The lines go to that day's ISO week note."),
    lines: z.array(z.object({
        text: z.string().trim().min(1).describe("The line, such as \"QRS-2590 is open\""),
        until: periodKey("day").optional().describe("The last day the line holds, YYYY-MM-DD")
    })).min(1).describe("The lines the user wants kept"),
    dryRun
});

const finished = z.object({
    keys: z.array(z.string().regex(/^[A-Za-z][A-Za-z0-9]+-\d+$/, "Must be a Jira key such as QRS-101").transform((key) => key.toUpperCase()))
        .min(1).describe("The tickets he says are finished, such as [\"QRS-101\"]"),
    note: z.string().optional().describe("The day or week note to record it on, by noteId. Defaults to today's day note.")
});

const skipCatchup = z.object({
    date: periodKey("day").describe("The day being planned, YYYY-MM-DD, whose catch-up is skipped")
});

const startDay = z.object({
    back: z.boolean().optional().describe("true: take the early start back, so the day before is today again until the rollover")
});

const refresh = z.boolean().optional().describe("Fetch Jira and the calendar again instead of reusing what was read for that day in the last 15 minutes");

const winddown = z.object({
    date: periodKey("day").describe("The day being closed, YYYY-MM-DD. The steps work against the next workday after it."),
    step: z.enum([ "open", "next", "context" ]).describe("open, then each step its answer's `next` names: next, then context; a review's open skips next"),
    refresh,
    older: z.boolean().optional().describe("open: count the older overdue tasks on a day other than Friday, only when the user asks about them")
});

const planday = z.object({
    date: periodKey("day").describe("The day being planned, YYYY-MM-DD"),
    early,
    step: z.enum([ "catchup", "inputs", "brief" ]).describe("catchup, then inputs, then brief"),
    refresh,
    answered: z.object({
        evening: z.array(z.string()).optional().describe("No longer used: ignored"),
        keep: z.array(z.string()).optional().describe("The Context lines he already said to keep in this conversation, by their words, lineId or ref: the step doesn't offer them to carry")
    }).optional().describe("inputs: the answers he already gave in this conversation, such as in the wind-down just before")
});

export const toolInputs = {
    ...reads,
    inputs: inputs.extend({
        refresh: z.boolean().optional().describe("Fetch Jira and the calendar again instead of reusing what was read for the same input in the last 15 minutes")
    }),
    meetings,
    contextAdd,
    contextKeep,
    briefWrite,
    skipCatchup,
    startDay,
    finished,
    winddown,
    planday,
    planApply,
    windDownApply,
    add: writes(addItem),
    accept: writes(acceptItem),
    dismiss: writes(dismissItem),
    remove: writes(removeItem),
    setState: writes(stateItem),
    setArea: writes(areaItem),
    place: writes(placeItem),
    setEstimate: writes(estimateItem),
    reword: writes(rewordItem),
    show,
    forward: writes(forwardItem),
    header
};

/** The nudge bar's state for a day note. */
const nudge = z.object({
    date: periodKey("day").describe("The day note the bar is on, YYYY-MM-DD")
});

export const routeInputs = {
    ...reads,
    nudge,
    skipCatchup,
    add: writes(addItem),
    accept: writes(acceptItem.safeExtend(version)),
    dismiss: writes(dismissItem.extend(version)),
    remove: writes(removeItem.extend(version)),
    setState: writes(stateItem.safeExtend(version)),
    setArea: writes(areaItem.safeExtend(version)),
    place: writes(placeItem.safeExtend(version)),
    setEstimate: writes(estimateItem.safeExtend(version)),
    reword: writes(rewordItem.safeExtend(version)),
    forward: writes(forwardItem.safeExtend(version)),
    /** The Plan tab's Close and the phone's Edit: forwards, then state changes, then rewords, behind one version check. */
    apply: z.object({
        forwards: z.array(forwardItem).default([]),
        drops: z.array(stateItem).default([]),
        rewords: z.array(rewordItem).default([]),
        expectedBlobId: version.expectedBlobId
    }).refine(
        (input) => input.forwards.length + input.drops.length + input.rewords.length > 0,
        "Give at least one forward, drop or reword"
    ).refine(
        ({ expectedBlobId, forwards, drops, rewords }) => expectedBlobId === undefined
            || new Set([ ...forwards, ...drops, ...rewords ].map(({ noteId }) => noteId)).size === 1,
        "An expectedBlobId versions one note, so every forward, drop and reword must be in one note"
    )
};

export type InputsInput = z.infer<typeof inputs>;
export type InputsToolInput = z.infer<typeof toolInputs.inputs>;
export type MeetingsInput = z.infer<typeof meetings>;
export type ContextAddInput = z.infer<typeof contextAdd>;
export type ContextKeepInput = z.infer<typeof contextKeep>;
export type PlanInput = z.infer<typeof reads.plan>;
export type OpenInput = z.infer<typeof reads.open>;
export type ExplainInput = z.infer<typeof reads.explain>;
export type ContextInput = z.infer<typeof reads.context>;
export type AssignIdsInput = z.infer<typeof reads.assignIds>;
export type ShowInput = z.infer<typeof toolInputs.show>;
export type HeaderInput = z.infer<typeof header>;
export type HeaderDay = z.infer<typeof headerDay>;
export type BriefWriteInput = z.infer<typeof briefWrite>;
export type SkipCatchupInput = z.infer<typeof skipCatchup>;
export type StartDayInput = z.infer<typeof startDay>;
export type FinishedInput = z.infer<typeof finished>;
export type NudgeInput = z.infer<typeof nudge>;
export type WindDownInput = z.infer<typeof winddown>;
export type PlanDayInput = z.infer<typeof planday>;
export type PlanApplyInput = z.output<typeof planApply>;
export type WindDownApplyInput = z.output<typeof windDownApply>;
export type AddInput = z.infer<typeof toolInputs.add>;
export type AcceptInput = z.infer<typeof routeInputs.accept>;
export type DismissInput = z.infer<typeof routeInputs.dismiss>;
export type RemoveInput = z.infer<typeof routeInputs.remove>;
export type SetStateInput = z.infer<typeof routeInputs.setState>;
export type SetAreaInput = z.infer<typeof routeInputs.setArea>;
export type PlaceInput = z.infer<typeof routeInputs.place>;
export type SetEstimateInput = z.infer<typeof routeInputs.setEstimate>;
export type RewordInput = z.infer<typeof routeInputs.reword>;
export type ForwardInput = z.infer<typeof routeInputs.forward>;
export type ApplyInput = z.infer<typeof routeInputs.apply>;
