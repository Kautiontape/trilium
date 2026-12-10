import { describe, expect, it } from "vitest";

import { activityLine, firstLine, latestLine, workingLine, workSteps } from "./activity.js";
import type { AssistantTurn, ContentBlock, StoredMessage } from "./chat.js";

const tool = (id: string, toolName: string, input: Record<string, unknown>, result?: string, isError?: boolean): ContentBlock =>
    ({ type: "tool_call", toolCall: { id, toolName, input, ...(result === undefined ? {} : { result, isError }) } });
const turnOf = (blocks: ContentBlock[], rest: Partial<AssistantTurn> = {}): AssistantTurn => ({ id: "t", blocks, done: false, ...rest });

describe("latestLine and firstLine", () => {
    it("pick the last and first non-blank line, stripped of markdown", () => {
        const text = "\n# Plan for **today**\n\n> *quoted* note\n- _first_ bullet\n2. last step\n  \n";
        expect(firstLine(text)).toBe("Plan for today");
        expect(latestLine(text)).toBe("last step");
        expect(latestLine("a\n* b")).toBe("b");
        expect(firstLine("   \n\n")).toBe("");
        expect(latestLine("")).toBe("");
    });

    it("clip to 120 characters with an ellipsis", () => {
        const long = "x".repeat(300);
        expect(firstLine(long)).toBe(`${"x".repeat(119)}…`);
        expect(firstLine("y".repeat(120))).toBe("y".repeat(120));
    });
});

describe("workSteps", () => {
    it("says what each tool call does, with the day, lane or task it names", () => {
        const steps = workSteps(turnOf([
            tool("1", "mcp__trilium__caius_winddown", { date: "2026-12-09", step: "open" }, "{}"),
            tool("2", "caius_plan", { period: "day", date: "2026-12-10" }, "{}"),
            tool("3", "caius_plan", { period: "week" }, "{}"),
            tool("4", "caius_open", { lane: "overdue" }, "{}"),
            tool("5", "caius_inputs", { date: "2026-12-10" }, "{}"),
            tool("6", "caius_forward", { items: [ { to: "2026-12-11" }, { to: "2026-12-11" } ] }, "{}"),
            tool("7", "caius_set_state", { items: [ { state: "done" } ] }, "{\"error\":\"x\"}", true),
            tool("8", "caius_add", { items: [ { text: "  Laundry\n tonight " } ] }, "{}"),
            tool("9", "search_notes", { query: "lights" }, "{}"),
            tool("10", "get_note_content", { noteId: "abc" }, JSON.stringify({ title: "How I work" })),
            tool("11", "caius_winddown_apply", { date: "2026-12-09" }),
            tool("12", "some_new_tool", {})
        ]));
        expect(steps.map((step) => step.label)).toEqual([
            "Going through what's left of Wed 9 Dec",
            "Reading Thu 10 Dec",
            "Reading this week",
            "Looking at what's overdue",
            "Checking Jira and the calendar for Thu 10 Dec",
            "Moving 2 tasks to Fri 11 Dec",
            "Marking a task done",
            "Adding “Laundry tonight”",
            "Searching your notes for “lights”",
            "Reading “How I work”",
            "Closing Wed 9 Dec",
            "Some new tool"
        ]);
        expect(steps.map((step) => step.kind)).toEqual([ "read", "read", "read", "read", "calendar", "move", "done", "add", "search", "read", "write", "read" ]);
        expect(steps[6]).toMatchObject({ finished: true, failed: true });
        expect(steps[10]).toMatchObject({ finished: false, failed: false });
        expect(workSteps(null)).toEqual([]);
    });
});

describe("workingLine", () => {
    it("names the call still running, then the thought being written, then that Caius is thinking", () => {
        expect(workingLine(null)).toBe("Caius is getting started…");
        const running = turnOf([ tool("1", "caius_plan", { date: "2026-12-10" }, "{}"), tool("2", "caius_open", { lane: "week" }) ]);
        expect(workingLine(running)).toBe("Looking at the week's open tasks…");
        const read = turnOf([ tool("1", "caius_plan", { date: "2026-12-10" }, "{}") ]);
        expect(workingLine(read)).toBe("Thinking it over…");
        expect(workingLine({ ...read, notes: [ "First.", "Thursday is tight.\nThe report won't **fit** before standup" ], noting: true })).toBe("The report won't fit before standup");
        // A thought that has ended is not what Caius is doing now.
        expect(workingLine({ ...read, notes: [ "Thursday is tight." ], noting: false })).toBe("Thinking it over…");
    });
});

describe("activityLine", () => {
    const reply = (id: string, content: StoredMessage["content"], type?: StoredMessage["type"]): StoredMessage => ({ id, role: "assistant", content, createdAt: "", ...(type ? { type } : {}) });

    it("shows the streaming text's last line while Caius works, else the working line", () => {
        const turn = turnOf([ { type: "text", content: "Here is the plan.\n\n- **Ship** the fix" } ]);
        expect(activityLine(true, turn, [], null)).toBe("Ship the fix");
        expect(activityLine(true, null, [], null)).toBe("Caius is getting started…");
        expect(activityLine(true, turnOf([ tool("c1", "caius_plan", {}) ]), [], null)).toBe("Reading today…");
    });

    it("shows the last reply's first line once Caius is done, or the error, and nothing before a reply", () => {
        const messages = [
            { id: "u", role: "user" as const, content: "Plan my day", createdAt: "" },
            reply("a", [ { type: "text", content: "\n## Three things today\nThen more." } ]),
            reply("n", "Weighing the calendar", "thinking")
        ];
        expect(activityLine(false, null, messages, null)).toBe("Three things today");
        expect(activityLine(false, null, [ ...messages, reply("e", "The server went away.", "error") ], null)).toBe("The server went away.");
        expect(activityLine(false, null, messages, "Not connected.\nTry again.")).toBe("Not connected.");
        expect(activityLine(false, null, messages.slice(0, 1), null)).toBeNull();
    });
});
