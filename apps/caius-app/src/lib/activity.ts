import { type AssistantTurn, parseResult, type StoredMessage, type ToolCall, turnText } from "./chat.js";
import { dayLabel, periodLabel } from "./day.js";

/**
 * What Caius is doing while a turn runs, read from the turn's tool calls and thinking: the steps
 * the transcript lists, and the one line the mini bar and the notification show.
 */

/** What a step does, for its icon. */
export type WorkKind = "read" | "calendar" | "search" | "write" | "move" | "done" | "delete" | "estimate" | "add";

/** One tool call of a turn, in words: `Reading Thu 10 Dec`. */
export interface WorkStep {
    id: string;
    kind: WorkKind;
    label: string;
    /** The tool has answered. */
    finished: boolean;
    failed: boolean;
}

/** The turn's tool calls in order, each in words. */
export function workSteps(turn: AssistantTurn | null): WorkStep[] {
    return (turn?.blocks ?? []).flatMap((block) => {
        if (block.type !== "tool_call") {
            return [];
        }
        const { toolCall } = block;
        const [ kind, label ] = describeTool(toolCall);
        return [ { id: toolCall.id, kind, label, finished: toolCall.result !== undefined, failed: !!toolCall.isError } ];
    });
}

/**
 * The line shown while Caius works and the turn has no text yet: the tool call still running, else
 * the thought being written, else that Caius is thinking over what the steps returned.
 */
export function workingLine(turn: AssistantTurn | null): string {
    const steps = workSteps(turn);
    const running = steps.findLast((step) => !step.finished);
    if (running) {
        return `${running.label}…`;
    }
    const thought = turn?.noting ? latestLine(turn.notes?.[turn.notes.length - 1] ?? "") : "";
    if (thought) {
        return thought;
    }
    return steps.length ? "Thinking it over…" : "Caius is getting started…";
}

/**
 * The mini bar's line for a chat: while Caius works, the streaming text's last line or the working
 * line; once done, the error or the first line of the last reply. Null before the chat has a reply.
 */
export function activityLine(working: boolean, streaming: AssistantTurn | null, messages: StoredMessage[], error: string | null): string | null {
    if (working) {
        return (streaming && latestLine(turnText(streaming.blocks))) || workingLine(streaming);
    }
    if (error) {
        return firstLine(error);
    }
    const reply = messages.findLast((m) => m.role === "assistant" && m.type !== "thinking");
    if (!reply) {
        return null;
    }
    return firstLine(typeof reply.content === "string" ? reply.content : turnText(reply.content));
}

/** The last non-blank line of `text`, as plain words for the mini bar and the notification. */
export function latestLine(text: string): string {
    return plainLine(text.split("\n").reverse());
}

/** The first non-blank line of `text`, as plain words for the mini bar and the notification. */
export function firstLine(text: string): string {
    return plainLine(text.split("\n"));
}

function plainLine(lines: string[]): string {
    for (const line of lines) {
        const plain = line
            .replace(/^\s*(?:#{1,6}\s+|>\s?|[-*•]\s+|\d+[.)]\s+)/, "")
            .replace(/\*\*|[*_]/g, "")
            .trim();
        if (plain) {
            return plain.length > 120 ? `${plain.slice(0, 119)}…` : plain;
        }
    }
    return "";
}

const LANES: Record<string, string> = {
    overdue: "what's overdue",
    today: "today's open tasks",
    week: "the week's open tasks",
    orbit: "the month's open tasks",
    planning_ahead: "what's planned ahead",
    someday: "the Someday list",
    suggested: "what's suggested"
};

const AREAS: Record<string, string> = { foundation: "work", growth: "Growth", recharge: "Recharge" };

/** A tool call's kind and words, from its name and input. A tool it doesn't know reads as its name. */
function describeTool(call: ToolCall): [ WorkKind, string ] {
    const tool = call.toolName.replace(/^mcp__\w+?__/, "");
    const input = (call.input ?? {}) as Record<string, unknown>;
    const items = Array.isArray(input.items) ? input.items as Record<string, unknown>[] : [];
    const day = keyWords(input.date);
    const tasks = (verb: string) => items.length > 1 ? `${verb} ${items.length} tasks` : `${verb} ${quoted(items[0]?.text) ?? "a task"}`;
    switch (tool) {
        case "caius_plan":
            return [ "read", `Reading ${day ?? keyWords(input.week) ?? keyWords(input.month) ?? (input.period === "week" ? "this week" : input.period === "month" ? "this month" : "today")}` ];
        case "caius_open":
            return [ "read", `Looking at ${LANES[String(input.lane)] ?? "the open tasks"}` ];
        case "caius_explain":
            return [ "search", "Tracing where a task came from" ];
        case "caius_context":
            return [ "read", `Reading the Context${day ? ` for ${day}` : ""}` ];
        case "caius_inputs":
            return [ "calendar", `Checking Jira and the calendar${day ? ` for ${day}` : ""}` ];
        case "caius_winddown":
            return input.step === "next" ? [ "calendar", "Looking at the next workday" ]
                : input.step === "context" ? [ "read", "Checking the Context lines" ]
                    : [ "read", `Going through what's left${day ? ` of ${day}` : ""}` ];
        case "caius_planday":
            return input.step === "catchup" ? [ "read", "Checking what earlier days left open" ]
                : input.step === "brief" ? [ "read", "Laying out the brief" ]
                    : [ "calendar", `Gathering tickets, meetings and On deck${day ? ` for ${day}` : ""}` ];
        case "caius_plan_apply":
            return [ "write", `Writing the plan${day ? ` for ${day}` : ""}` ];
        case "caius_winddown_apply":
            return [ "write", `Closing ${day ?? "the day"}` ];
        case "caius_add":
            return [ "add", tasks("Adding") ];
        case "caius_set_state": {
            const state = items.every((item) => item.state === items[0]?.state) ? items[0]?.state : undefined;
            const some = items.length > 1 ? `${items.length} tasks` : "a task";
            return state === "done" ? [ "done", `Marking ${some} done` ]
                : state === "cancelled" ? [ "delete", `Dropping ${some}` ]
                    : state === "doing" ? [ "write", `Starting ${some}` ] : [ "write", `Updating ${some}` ];
        }
        case "caius_forward": {
            const to = items.every((item) => item.to === items[0]?.to) ? keyWords(items[0]?.to) : undefined;
            return [ "move", `Moving ${items.length > 1 ? `${items.length} tasks` : "a task"}${to ? ` to ${to}` : ""}` ];
        }
        case "caius_place":
            return [ "move", "Rearranging the day" ];
        case "caius_set_estimate":
            return [ "estimate", items.length > 1 ? "Setting estimates" : "Setting an estimate" ];
        case "caius_set_area":
            return [ "write", `Filing ${items.length > 1 ? `${items.length} tasks` : "a task"}${AREAS[String(items[0]?.area)] && items.length === 1 ? ` under ${AREAS[String(items[0]?.area)]}` : ""}` ];
        case "caius_reword":
            return [ "write", tasks("Rewording") ];
        case "caius_remove":
            return [ "delete", `Deleting ${items.length > 1 ? `${items.length} tasks` : "a task"}` ];
        case "caius_accept":
            return [ "add", items.length > 1 ? `Taking ${items.length} suggestions` : "Taking a suggestion" ];
        case "caius_dismiss":
            return [ "delete", items.length > 1 ? `Dismissing ${items.length} suggestions` : "Dismissing a suggestion" ];
        case "caius_show":
            return input.view === "slipping" ? [ "search", "Finding what keeps slipping" ]
                : input.view === "item" ? [ "search", "Pulling up a task" ]
                    : input.view === "days" ? [ "calendar", "Drawing the days ahead" ]
                        : [ "calendar", `Drawing ${day ?? "the day"}` ];
        case "caius_meetings":
            return [ "calendar", "Writing the Meetings block" ];
        case "caius_context_add":
            return [ "write", "Adding a Context line" ];
        case "caius_context_keep":
            return [ "write", "Keeping Context lines" ];
        case "caius_brief_write":
            return [ "write", "Writing the Morning Brief" ];
        case "caius_header":
            return [ "write", "Drawing the day" ];
        case "caius_finished":
            return [ "done", "Noting finished tickets" ];
        case "caius_skip_catchup":
            return [ "write", "Skipping the catch-up" ];
        case "caius_start_day":
            return [ "write", input.back ? "Going back a day" : "Starting the day" ];
        case "caius_assign_ids":
            return [ "write", "Giving list items their ids" ];
        case "search_notes":
            return [ "search", `Searching your notes${quoted(input.query) ? ` for ${quoted(input.query)}` : ""}` ];
        case "get_note":
        case "get_note_content":
        case "get_child_notes":
        case "get_subtree":
        case "get_attributes":
        case "get_attribute":
            return [ "read", noteTitle(call) ? `Reading ${quoted(noteTitle(call))}` : "Reading a note" ];
        case "load_skill":
            return [ "read", "Recalling the method" ];
        default:
            return [ "read", tool.replace(/^caius_/, "").replace(/_/g, " ").replace(/^./, (first) => first.toUpperCase()) ];
    }
}

/** A day, week or month key in words (`Thu 10 Dec`), or undefined for anything else. */
function keyWords(key: unknown): string | undefined {
    if (typeof key !== "string") {
        return undefined;
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(key)) {
        return dayLabel(key);
    }
    return /^\d{4}-W\d{2}$/.test(key) || /^\d{4}-\d{2}$/.test(key) ? periodLabel(key).replace(/^Week of/, "the week of") : undefined;
}

/** `“Laundry”`, cut at 40 characters; undefined for anything but words. */
function quoted(text: unknown): string | undefined {
    if (typeof text !== "string" || !text.trim()) {
        return undefined;
    }
    const words = text.trim().replace(/\s+/g, " ");
    return `“${words.length > 40 ? `${words.slice(0, 39).trimEnd()}…` : words}”`;
}

/** The title of the note a note read returned, once it has answered. */
function noteTitle(call: ToolCall): string | undefined {
    const title = call.result ? (parseResult(call.result) as { title?: unknown } | null)?.title : undefined;
    return typeof title === "string" ? title : undefined;
}
