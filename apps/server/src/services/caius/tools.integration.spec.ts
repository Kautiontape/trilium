import type { NoteStore } from "@triliumnext/caius";
import { becca, cls, sql_init } from "@triliumnext/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { refOf } from "./refs.js";
import { caiusService, routeInputs } from "./service.js";
import { createBeccaStore } from "./store.js";
import { caiusTools, createCaiusTools } from "./tools.js";

const store = createBeccaStore();

const li = (id: string, text: string) =>
    `<li data-list-item-id="${id}"><label class="todo-list__label"><input type="checkbox" disabled="disabled">`
    + `<span class="todo-list__label__description">${text}</span></label></li>`;
const ul = (...items: string[]) => `<ul class="todo-list">${items.join("")}</ul>`;

const PAST_DAY = "2031-05-04";
const TODAY = "2031-05-06";
const WEEK = "2031-W19";

const noteIds: Record<string, string> = {};

function toolNamed(name: string) {
    for (const [n, def] of caiusTools) {
        if (n === name) return def;
    }
    throw new Error(`Tool ${name} not registered`);
}

function call(name: string, args: object): Promise<any> {
    return cls.init(() => toolNamed(name).execute(args)) as Promise<any>;
}

beforeAll(async () => {
    await sql_init.dbReady;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2031, 4, 6, 10, 0, 0));

    await cls.init(async () => {
        const [root] = await store.search("#calendarRoot");
        const calendarRoot = root ?? (await store.calendarDay(TODAY), (await store.search("#calendarRoot"))[0]);
        await store.addLabel(calendarRoot!.noteId, "enableWeekNote", "");

        const past = await store.calendarDay(PAST_DAY);
        await store.putContent(past.noteId, `<h3>Work</h3>${ul(li("o1", "Overdue thing"))}`);
        const today = await store.calendarDay(TODAY);
        await store.putContent(today.noteId, `<h3>Work</h3>${ul(li("t1", "Today thing"), li("t2", "Move me"), li("t3", "Drop me"))}<h2>Suggested</h2>${ul(li("s1", "Maybe thing"), li("s2", "Skip thing"))}`);
        const week = await store.calendarWeek(WEEK);
        await store.putContent(week.noteId, `<h3>Work</h3>${ul(li("w1", "Week thing"))}`);
        Object.assign(noteIds, { past: past.noteId, today: today.noteId, week: week.noteId });
    });
});

afterAll(() => vi.useRealTimers());

describe("caius tools", () => {
    it("lists the tools, with reads non-mutating and writes async and mutating", () => {
        const defs = new Map([...caiusTools]);
        expect([...defs.keys()]).toEqual([
            "caius_plan", "caius_open", "caius_explain", "caius_context", "caius_inputs", "caius_add",
            "caius_accept", "caius_dismiss", "caius_remove", "caius_set_state", "caius_set_area", "caius_place", "caius_set_estimate", "caius_reword", "caius_show", "caius_forward", "caius_assign_ids", "caius_meetings", "caius_context_add", "caius_context_keep", "caius_brief_write", "caius_skip_catchup", "caius_start_day", "caius_finished", "caius_winddown", "caius_planday", "caius_plan_apply", "caius_winddown_apply", "caius_header"
        ]);
        for (const [name, def] of defs) {
            expect(def.async).toBe(true);
            expect(!!def.mutates).toBe(!["caius_plan", "caius_open", "caius_explain", "caius_context", "caius_inputs", "caius_show", "caius_winddown", "caius_planday"].includes(name));
        }
    });

    it("sends the agent from the steps to one apply call, and never names Shawn", () => {
        expect(toolNamed("caius_planday").description).toContain("then call caius_plan_apply once with the user's answers");
        expect(toolNamed("caius_winddown").description).toContain("then call caius_winddown_apply once with the user's answers");
        for (const name of [ "caius_winddown", "caius_planday" ]) {
            for (const old of [ "caius_context_keep", "caius_skip_catchup" ]) expect(toolNamed(name).description, `${name}: ${old}`).not.toContain(old);
        }
        for (const [ name, def ] of caiusTools) {
            expect(def.description, name).not.toContain("Shawn");
            expect(def.description, name).not.toContain("still do the step's writes");
        }
    });

    it("tells the agent a view's hidden rows are for counting, not listing", () => {
        expect(toolNamed("caius_show").description).toContain("A row with hidden: true is a closed sub-item sent for counting; never list it.");
    });

    it("caius_plan reads a day, and defaults to the current period", async () => {
        const view = await call("caius_plan", { period: "day", date: TODAY });
        expect(view.noteId).toBe(noteIds.today);
        expect(view.sections[0].tasks.map((t: any) => t.text)).toContain("Today thing");

        const current = await call("caius_plan", { period: "week" });
        expect(current.noteId).toBe(noteIds.week);

        expect(await call("caius_plan", { period: "day", date: "2031-W19" })).toHaveProperty("error");
    });

    it("caius_remove deletes a line for good, and refuses a Suggested item", async () => {
        const added = await call("caius_add", { items: [{ date: TODAY, section: "Work", text: "Typed twice" }] });
        const listItemId = added.results[0].listItemId as string;
        expect(becca.getNoteOrThrow(noteIds.today).getContent()).toContain("Typed twice");

        const dry = await call("caius_remove", { items: [{ noteId: noteIds.today, listItemId }], dryRun: true });
        expect(dry.results[0]).toMatchObject({ status: "removed", dryRun: true });
        expect(becca.getNoteOrThrow(noteIds.today).getContent()).toContain("Typed twice");

        const removed = await call("caius_remove", { items: [{ noteId: noteIds.today, listItemId }] });
        expect(removed.results[0]).toMatchObject({ status: "removed", detail: "Typed twice" });
        expect(removed.blobIds[noteIds.today]).toBe(becca.getNoteOrThrow(noteIds.today).blobId);
        const content = becca.getNoteOrThrow(noteIds.today).getContent();
        expect(content).not.toContain("Typed twice");
        expect(content).toContain("Today thing");

        expect((await call("caius_remove", { items: [{ noteId: noteIds.today, listItemId }] })).results[0]).toMatchObject({ status: "skipped", reason: "not_found" });
        expect((await call("caius_remove", { items: [{ noteId: noteIds.today, listItemId: "s1" }] })).results[0]).toMatchObject({ status: "skipped", reason: "suggested" });
    });

    it("caius_open lists lanes with ids and days late, and filters", async () => {
        const all = await call("caius_open", {});
        const byText = new Map<string, any>(all.tasks.map((t: any) => [t.text, t]));
        expect(byText.get("Overdue thing")).toMatchObject({ lane: "overdue", daysLate: 2, noteId: noteIds.past, listItemId: "o1" });
        expect(byText.get("Today thing")).toMatchObject({ lane: "today", listItemId: "t1" });
        expect(byText.get("Week thing")).toMatchObject({ lane: "week" });
        expect(byText.get("Maybe thing")).toMatchObject({ lane: "suggested", listItemId: "s1" });
        expect(byText.get("Today thing")).not.toHaveProperty("daysLate");
        expect(byText.get("Maybe thing")).toMatchObject({ horizon: null, state: "open", rank: expect.any(Number), path: expect.any(String), sectionKind: expect.any(String) });
        expect(byText.get("Today thing")).toMatchObject({ horizon: "today", line: expect.any(Number), parent: null });

        const overdue = await call("caius_open", { lane: "overdue" });
        expect(overdue.tasks.map((t: any) => t.text)).toEqual(["Overdue thing"]);
        expect((await call("caius_open", { limit: 1 })).tasks).toHaveLength(1);
    });

    it("caius_explain gives the rule and source for a lane, and not_found otherwise", async () => {
        const overdue = await call("caius_explain", { noteId: noteIds.past, listItemId: "o1" });
        expect(overdue).toMatchObject({ lane: "overdue", daysLate: 2 });
        expect(overdue.rule).toContain("past");
        expect(overdue.source).toContain(PAST_DAY);

        const suggested = await call("caius_explain", { noteId: noteIds.today, listItemId: "s1" });
        expect(suggested).toMatchObject({ lane: "suggested", rule: "Suggested section" });
        expect(suggested.summary).toMatch(/^Suggested: /);

        expect(await call("caius_explain", { noteId: noteIds.today, listItemId: "nope" })).toMatchObject({ error: "not_found" });
    });

    it("caius_explain gives a copied task's origin, and null when its source note is gone", async () => {
        const source = await cls.init(async () => {
            const day = await store.calendarDay("2031-04-28");
            await store.putContent(day.noteId, "<h3>Follow-ups</h3><p>Before the next call.</p><ul class=\"todo-list\">"
                + "<li data-list-item-id=\"f1\"><label class=\"todo-list__label\"><input type=\"checkbox\" checked=\"checked\" disabled=\"disabled\">"
                + `<span class="todo-list__label__description">Count the seats <em>scheduled <a href="#root/${noteIds.week}">week 19</a></em></span></label></li>`
                + `${li("f2", "Book the follow-up").replace("<li", "<li data-trilium-task-state=\"cancelled\"")}</ul>`);
            await store.putContent(noteIds.week, `${await store.content(noteIds.week)}${ul(
                li("w2", `Count the seats <a href="#root/${day.noteId}">from Tue 28 Apr</a>`),
                li("w3", "Ask about the gone note <a href=\"#root/gone0000note\">from Mon 1 Jan</a>")
            )}`);
            return day;
        });

        const copied = await call("caius_explain", { noteId: noteIds.week, listItemId: "w2" });
        expect(copied.origin).toEqual({
            noteId: source.noteId, title: expect.any(String), date: "Mon 28 Apr",
            headings: [ "Follow-ups" ], parent: null, neighbours: [ "Book the follow-up" ], lead: "Before the next call.", matched: true
        });
        expect((await call("caius_explain", { noteId: noteIds.week, listItemId: "w3" })).origin).toBeNull();
        expect((await call("caius_explain", { noteId: noteIds.past, listItemId: "o1" })).origin)
            .toMatchObject({ noteId: noteIds.past, headings: [ "Work" ], matched: true });
    });

    it("caius_add adds a task, with a dry run that writes nothing", async () => {
        const item = { date: TODAY, section: "Work", text: "Added by the model" };
        const dry = await call("caius_add", { items: [item], dryRun: true });
        expect(dry.results[0]).toMatchObject({ status: "added", dryRun: true });
        for (const change of dry.results[0].changes) {
            expect(change).not.toHaveProperty("before");
            expect(change).toHaveProperty("added");
        }
        const full = await call("caius_add", { items: [item], dryRun: true, html: true });
        expect(full.results[0].changes[0]).toHaveProperty("before");
        expect(full.results[0].changes[0]).toHaveProperty("after");
        expect((await call("caius_open", {})).tasks.map((t: any) => t.text)).not.toContain("Added by the model");

        const real = await call("caius_add", { items: [item] });
        expect(real.results[0]).toMatchObject({ status: "added" });
        expect((await call("caius_open", {})).tasks.map((t: any) => t.text)).toContain("Added by the model");
    });

    it("caius_accept and caius_dismiss act on Suggested items", async () => {
        const accepted = await call("caius_accept", { items: [{ noteId: noteIds.today, listItemId: "s1", section: "Work" }] });
        expect(accepted.results[0]).toMatchObject({ status: "accepted" });
        expect((await call("caius_open", { lane: "today" })).tasks.map((t: any) => t.text)).toContain("Maybe thing");

        const dismissed = await call("caius_dismiss", { items: [{ noteId: noteIds.today, listItemId: "s2" }] });
        expect(dismissed.results[0]).toMatchObject({ status: "dismissed" });
        expect((await call("caius_open", { lane: "suggested" })).tasks.map((t: any) => t.text)).not.toContain("Skip thing");
    });

    it("caius_set_state maps states to the library's actions, with a dry run first", async () => {
        const dry = await call("caius_set_state", { items: [{ noteId: noteIds.today, listItemId: "t1", state: "done" }], dryRun: true });
        expect(dry.results[0]).toMatchObject({ status: "updated", dryRun: true });
        expect((await call("caius_open", { lane: "today" })).tasks.map((t: any) => t.text)).toContain("Today thing");

        const real = await call("caius_set_state", {
            items: [
                { noteId: noteIds.today, listItemId: "t1", state: "done" },
                { noteId: noteIds.today, listItemId: "t3", state: "cancelled", reason: "no longer needed" }
            ]
        });
        expect(real.results.map((r: any) => [r.status, r.state])).toEqual([["updated", "done"], ["updated", "cancelled"]]);
        const open = (await call("caius_open", { lane: "today" })).tasks.map((t: any) => t.text);
        expect(open).not.toContain("Today thing");
        expect(open).not.toContain("Drop me");
    });

    it("caius_set_state rejects a cancelled task without a reason", () => {
        const schema = toolNamed("caius_set_state").inputSchema;
        const base = { noteId: "n", listItemId: "i" };
        expect(schema.safeParse({ items: [{ ...base, state: "cancelled" }] }).success).toBe(false);
        expect(schema.safeParse({ items: [{ ...base, state: "cancelled", reason: " " }] }).success).toBe(false);
        expect(schema.safeParse({ items: [{ ...base, state: "cancelled", reason: "moot" }] }).success).toBe(true);
        expect(schema.safeParse({ items: [{ ...base, state: "done" }] }).success).toBe(true);
    });

    describe("a day note in time blocks", () => {
        const BLOCK_DAY = "2031-05-08";
        const block = (name: string, ...items: string[]) => `<h3>${name}</h3>${ul(...items)}`;
        let blockNote = "";
        const place = (item: object) => call("caius_place", { items: [{ noteId: blockNote, listItemId: "p1", ...item }] });
        const names = async (section: string) => {
            const plan = await call("caius_plan", { period: "day", date: BLOCK_DAY });
            if (section === "On deck") return plan.onDeck.map((t: any) => t.text);
            return (plan.sections as any[]).find((s) => s.name === section)?.tasks.map((t: any) => t.text) ?? [];
        };

        beforeAll(async () => {
            await cls.init(async () => {
                blockNote = (await store.calendarDay(BLOCK_DAY)).noteId;
            });
        });

        const reset = () => cls.init(() => store.putContent(blockNote,
            block("Morning", li("p1", "Plan the demo ~30m").replace("</li>", ul(li("p1a", "Sub step ~10m")) + "</li>"), li("p2", "Second thing ~1h"))
            + block("Afternoon", li("p3", "Afternoon thing"))
            + block("On deck", li("p4", "Maybe later"))));

        it("caius_place moves a task between blocks, On deck and the list, keeping its sub-items and id", async () => {
            await reset();
            const toAfternoon = await place({ block: "afternoon" });
            expect(toAfternoon.results[0]).toMatchObject({ status: "moved", listItemId: "p1" });
            expect(toAfternoon.blobIds[blockNote]).toBe(becca.getNoteOrThrow(blockNote).blobId);
            expect(await names("Morning")).toEqual(["Second thing"]);
            expect(await names("Afternoon")).toEqual(["Afternoon thing", "Plan the demo", "Sub step"]);

            expect((await place({ onDeck: true })).results[0]).toMatchObject({ status: "moved" });
            expect(await names("On deck")).toContain("Plan the demo");
            expect((await place({ onDeck: false })).results[0]).toMatchObject({ status: "moved" });
            expect(await names("On deck")).not.toContain("Plan the demo");

            expect((await place({ block: "morning", before: "p2" })).results[0]).toMatchObject({ status: "moved" });
            expect(await names("Morning")).toEqual(["Plan the demo", "Sub step", "Second thing"]);
            expect((await place({ block: "morning", after: "p2" })).results[0]).toMatchObject({ status: "moved" });
            expect(await names("Morning")).toEqual(["Second thing", "Plan the demo", "Sub step"]);
            expect((await place({ block: "morning", after: "p2" })).results[0]).toMatchObject({ status: "unchanged" });
        });

        it("caius_place and caius_set_estimate skip as stale when the note changed since expectedBlobId", async () => {
            await reset();
            const stale = await caiusService.place(routeInputs.place.parse({
                items: [{ noteId: blockNote, listItemId: "p1", block: "afternoon", expectedBlobId: "oldBlob" }]
            }));
            expect(stale.results[0]).toMatchObject({ status: "skipped", reason: "stale" });
            expect(await names("Morning")).toContain("Plan the demo");

            const est = await caiusService.setEstimate(routeInputs.setEstimate.parse({
                items: [{ noteId: blockNote, listItemId: "p2", minutes: 45, expectedBlobId: "oldBlob" }]
            }));
            expect(est.results[0]).toMatchObject({ status: "skipped", reason: "stale" });
        });

        it("caius_set_estimate writes the ~ token and the day's foundation load follows", async () => {
            await reset();
            const load = async () => (await call("caius_plan", { period: "day", date: BLOCK_DAY })).capacity.load.foundation.minutes;
            const before = await load();
            const set = await call("caius_set_estimate", { items: [{ noteId: blockNote, listItemId: "p2", minutes: 90 }] });
            expect(set.results[0]).toMatchObject({ status: "updated", minutes: 90 });
            expect(set.blobIds[blockNote]).toBe(becca.getNoteOrThrow(blockNote).blobId);
            expect(await load()).toBe(before + 30);
            const again = await call("caius_set_estimate", { items: [{ noteId: blockNote, listItemId: "p2", minutes: 90 }] });
            expect(again.results[0]).toMatchObject({ status: "unchanged" });
            const parent = await call("caius_set_estimate", { items: [{ noteId: blockNote, listItemId: "p1", minutes: 45 }] });
            expect(parent.results[0]).toMatchObject({ status: "updated", minutes: 45 });
            expect(toolNamed("caius_set_estimate").description).not.toContain("has_subitems");
            expect(toolNamed("caius_set_estimate").inputSchema.safeParse({ items: [{ noteId: "n", listItemId: "i", minutes: 4 }] }).success).toBe(false);
        });

        /** The list item ids nested inside the item `id` of the block note, in order. */
        const childrenOf = async (id: string) => {
            const html = await cls.init(() => store.content(blockNote));
            const start = html.indexOf(`<li data-list-item-id="${id}"`);
            let depth = 0;
            let end = start;
            for (const m of html.slice(start).matchAll(/<li[ >]|<\/li>/g)) {
                depth += m[0] === "</li>" ? -1 : 1;
                if (depth === 0) { end = start + m.index; break; }
            }
            return [ ...html.slice(start, end).matchAll(/data-list-item-id="([^"]+)"/g) ].map((m) => m[1]).slice(1);
        };

        it("caius_add nests a task under another by id or l-ref, and caius_place nests, groups and lifts out", async () => {
            await reset();
            const add = (item: object) => call("caius_add", { items: [{ date: BLOCK_DAY, text: "Answer Ana", ...item }] });
            const ana = await add({ under: "p2" });
            expect(ana.results[0]).toMatchObject({ status: "added" });
            expect(await childrenOf("p2")).toEqual([ana.results[0].listItemId]);
            const ben = await add({ text: "Answer Ben", under: refOf("l", "p2") });
            expect(ben.results[0]).toMatchObject({ status: "added" });
            expect(await childrenOf("p2")).toEqual([ana.results[0].listItemId, ben.results[0].listItemId]);
            expect(await names("Morning")).toEqual(["Plan the demo", "Sub step", "Second thing", "Answer Ana", "Answer Ben"]);
            expect(toolNamed("caius_add").inputSchema.safeParse({ items: [{ date: BLOCK_DAY, text: "x", under: "p2", critical: true }] }).success).toBe(false);

            await reset();
            const nested = await call("caius_place", { items: [{ noteId: blockNote, listItemId: "p3", under: "p2" }] });
            expect(nested.results[0]).toMatchObject({ status: "moved", parentListItemId: "p2" });
            expect(await childrenOf("p2")).toEqual(["p3"]);
            expect((await call("caius_place", { items: [{ noteId: blockNote, listItemId: "p3", out: true }] })).results[0]).toMatchObject({ status: "moved" });
            expect((await call("caius_place", { items: [{ noteId: blockNote, listItemId: "p2", under: refOf("l", "p1") }] })).results[0]).toMatchObject({ status: "moved", parentListItemId: "p1" });
            expect((await call("caius_place", { items: [{ noteId: blockNote, listItemId: "p4", under: "p2" }] })).results[0]).toMatchObject({ status: "skipped", reason: "too_deep" });
            expect((await call("caius_place", { items: [{ noteId: blockNote, listItemId: "p4", under: "p1a" }] })).results[0]).toMatchObject({ status: "skipped", reason: "too_deep" });

            await reset();
            const group = await call("caius_place", { items: [
                { noteId: blockNote, listItemId: "p2", under: { text: "09:30 Standup", est: "15m" } },
                { noteId: blockNote, listItemId: "p3", under: { text: "Never made" }, out: true }
            ] });
            expect(group.results[0]).toMatchObject({ status: "moved" });
            expect(group.results[1]).toMatchObject({ status: "skipped", reason: "bad_request" });
            const html = await cls.init(() => store.content(blockNote));
            expect(html).toContain("09:30 Standup ~15m");
            const parentId = group.results[0].parentListItemId;
            expect(await childrenOf(parentId)).toEqual(["p2"]);

            await reset();
            const standup = { text: "09:30 Standup", est: "15m" };
            const pair = { items: [
                { noteId: blockNote, listItemId: "p2", under: standup },
                { noteId: blockNote, listItemId: "p3", under: standup }
            ] };
            const two = await call("caius_place", pair);
            expect(two.results.map((r: any) => r.status)).toEqual(["moved", "moved"]);
            const parent = two.results[0].parentListItemId;
            expect(parent).toBeTruthy();
            expect(two.results[1].parentListItemId).toBe(parent);
            expect(await childrenOf(parent)).toEqual(["p2", "p3"]);
            const grouped = await cls.init(() => store.content(blockNote));
            expect(grouped.match(/09:30 Standup/g)).toHaveLength(1);
            expect((await call("caius_place", pair)).results.map((r: any) => r.status)).toEqual(["unchanged", "unchanged"]);
            expect((await call("caius_place", { items: [{ noteId: blockNote, listItemId: "p4", under: "nowhere99" }] })).results[0]).toMatchObject({ status: "skipped", reason: "not_found" });

            await reset();
            expect((await call("caius_place", { items: [{ noteId: blockNote, listItemId: "p3", under: "t1" }] })).results[0]).toMatchObject({ status: "skipped", reason: "other_note" });
            expect((await call("caius_place", { items: [{ noteId: blockNote, listItemId: "p3", under: refOf("l", "t1") }] })).results[0]).toMatchObject({ status: "skipped", reason: "other_note" });
            expect((await call("caius_add", { items: [{ date: BLOCK_DAY, text: "Answer Cy", under: refOf("l", "t1") }] })).results[0]).toMatchObject({ status: "skipped", reason: "other_note" });
        });

        it("caius_set_state answers parentComplete when a tick closes a parent's last open sub-item", async () => {
            await cls.init(() => store.putContent(blockNote, block("Morning",
                li("q1", "Parent").replace("</li>", ul(li("q1a", "Step A"), li("q1b", "Step B")) + "</li>"))));
            const first = await call("caius_set_state", { items: [{ noteId: blockNote, listItemId: "q1a", state: "done" }] });
            expect(first.results[0].parentComplete).toBeUndefined();
            const last = await call("caius_set_state", { items: [{ noteId: blockNote, listItemId: "q1b", state: "done" }] });
            expect(last.results[0].parentComplete).toEqual({ noteId: blockNote, listItemId: "q1", text: "Parent" });
            expect(toolNamed("caius_set_state").description).toContain("parentComplete");
        });
    });

    describe("caius_reword", () => {
        const REWORD_DAY = "2031-05-12";
        const OTHER_DAY = "2031-05-13";
        const JIRA = "<a href=\"https://jira.example.com/browse/ABC-12\">ABC-12</a>";
        let noteId = "";
        const reword = (listItemId: string, text: string, id = noteId) => call("caius_reword", { items: [{ noteId: id, listItemId, text }] });
        const reset = () => cls.init(async () => {
            noteId = (await store.calendarDay(REWORD_DAY)).noteId;
            await store.putContent(noteId, `<h3>Work</h3>${ul(li("w1", `🌱 Write the draft ${JIRA} ~30m`), li("w2", "Call Ana"))}`);
            await store.putContent((await store.calendarDay(OTHER_DAY)).noteId, "<h3>Work</h3>");
        });
        const taskIn = async (date: string, id: string) =>
            (await call("caius_plan", { period: "day", date })).sections.flatMap((s: any) => s.tasks).find((t: any) => t.listItemId === id);

        it("keeps the id, area and estimate, and reports the link and ticket key the words lost", async () => {
            await reset();
            const out = await reword("w1", "Draft the summary for Ana");
            expect(out.results[0]).toMatchObject({
                status: "updated",
                dropped: [{ text: "ABC-12", href: "https://jira.example.com/browse/ABC-12" }],
                droppedKeys: ["ABC-12"]
            });
            const content = await cls.init(() => store.content(noteId));
            expect(content).toContain("🌱 Draft the summary for Ana");
            expect(content).toContain("~30m");
            expect(await taskIn(REWORD_DAY, "w1")).toMatchObject({ text: expect.stringContaining("Draft the summary for Ana"), estMinutes: 30, area: "growth" });
        });

        it("refuses a moved copy and rewords the copy it moved to", async () => {
            await reset();
            const forwarded = await call("caius_forward", { items: [{ noteId, listItemId: "w2", to: OTHER_DAY }] });
            expect(forwarded.results[0]).toMatchObject({ status: "moved" });
            expect(await reword("w2", "Call Ana back")).toMatchObject({
                results: [{ status: "skipped", reason: "moved", detail: "a moved copy is history: reword the copy it was moved to" }]
            });
            const other = (await call("caius_plan", { period: "day", date: OTHER_DAY })).sections.flatMap((s: any) => s.tasks).find((t: any) => t.text.includes("Call Ana"));
            const copy = await reword(other.listItemId, "Call Ana back", other.noteId ?? (await cls.init(() => store.calendarDay(OTHER_DAY))).noteId);
            expect(copy.results[0]).toMatchObject({ status: "updated" });
            expect(await cls.init(() => store.content(noteId))).toContain("Call Ana");
            expect(await cls.init(() => store.content(noteId))).not.toContain("Call Ana back");
        });

        it("skips as stale when the note changed since expectedBlobId, and refuses empty words", async () => {
            await reset();
            const stale = await caiusService.reword(routeInputs.reword.parse({ items: [{ noteId, listItemId: "w2", text: "x", expectedBlobId: "oldBlob" }] }));
            expect(stale.results[0]).toMatchObject({ status: "skipped", reason: "stale" });
            expect(toolNamed("caius_reword").inputSchema.safeParse({ items: [{ noteId: "n", listItemId: "i", text: "  " }] }).success).toBe(false);
        });
    });

    it("caius_forward moves a task to a day or a week, and accepts a month", async () => {
        const result = await call("caius_forward", { items: [{ noteId: noteIds.today, listItemId: "t2", to: "2031-05-07" }] });
        expect(result.results[0]).toMatchObject({ status: "moved" });
        expect((await call("caius_plan", { period: "day", date: "2031-05-07" })).sections.flatMap((s: any) => s.tasks.map((t: any) => t.text)).join("\n")).toContain("Move me");

        await cls.init(async () => store.putContent(noteIds.today, `${await store.content(noteIds.today)}${ul(li("t4", "Back up to the week"))}`));
        const toWeek = await call("caius_forward", { items: [{ noteId: noteIds.today, listItemId: "t4", to: WEEK }] });
        expect(toWeek.results[0]).toMatchObject({ status: "moved" });
        const weekTexts = (await call("caius_plan", { period: "week", date: WEEK })).sections.flatMap((s: any) => s.tasks.map((t: any) => t.text));
        expect(weekTexts.join("\n")).toContain("Back up to the week");
        expect(await store.content(noteIds.today)).toContain(`href="#root/${noteIds.week}">week 19</a>`);

        const schema = toolNamed("caius_forward").inputSchema;
        const base = { noteId: "n", listItemId: "i" };
        for (const to of ["2031-W20", "2031-06", "2031-05-08"]) {
            expect(schema.safeParse({ items: [{ ...base, to }] }).success).toBe(true);
        }
        for (const to of ["tomorrow", "2031", "2031-W2"]) {
            expect(schema.safeParse({ items: [{ ...base, to }] }).success).toBe(false);
        }
    });

    it("caius_assign_ids fills missing list item ids across the Journal, as a dry run unless told otherwise, and then has nothing to do", async () => {
        const bare = `<h3>Work</h3><ul class="todo-list">${li("", "First bare").replace(' data-list-item-id=""', "")}`
            + `${li("kept", "Has one")}</ul><ul><li>Bullet<ol><li>Nested</li></ol></li></ul>`;
        const noteId = await cls.init(async () => {
            const note = await store.calendarDay("2031-05-20");
            await store.putContent(note.noteId, bare);
            return note.noteId;
        });

        const dry = await call("caius_assign_ids", { dryRun: true });
        expect(dry).toMatchObject({ dryRun: true, notes: 1, added: 3 });
        expect(dry.results).toEqual([{
            noteId, title: expect.any(String), path: "Journal/Daily/2031-05-20.md", added: 3, status: "updated",
            items: ["First bare", "Bullet", "Nested"],
            changes: [{ noteId, role: "target", removed: expect.any(String), added: expect.stringContaining('data-list-item-id="e') }]
        }]);
        expect(await store.content(noteId)).toBe(bare);
        const full = (await call("caius_assign_ids", { dryRun: true, html: true })).results[0];
        expect(full).toMatchObject({ before: bare, after: expect.stringContaining("data-list-item-id=\"e") });
        expect(full).not.toHaveProperty("changes");

        expect(await call("caius_assign_ids", {})).toMatchObject({ dryRun: true, notes: 1, added: 3 });
        expect(await store.content(noteId)).toBe(bare);

        const real = await call("caius_assign_ids", { dryRun: false });
        expect(real).toMatchObject({ notes: 1, added: 3, results: [{ noteId, added: 3, status: "updated" }] });
        const filled = await store.content(noteId);
        expect(filled.match(/data-list-item-id="e[0-9a-f]{32}"/g)).toHaveLength(3);
        expect(filled).toContain('data-list-item-id="kept"');

        expect(await call("caius_assign_ids", { dryRun: false })).toEqual({ notes: 0, added: 0, results: [], blobIds: {} });
        expect(await store.content(noteId)).toBe(filled);
    });

    it("caius_assign_ids skips a note edited between the read and the write", async () => {
        const noteId = await cls.init(async () => {
            const note = await store.calendarDay("2031-05-21");
            await store.putContent(note.noteId, "<ul><li>Raced</li></ul>");
            return note.noteId;
        });
        const racing: NoteStore = {
            ...store,
            async putContent(id, html, expected) {
                await store.putContent(id, "<p>Edited by hand</p>");
                return store.putContent(id, html, expected);
            }
        };
        const [, assignIds] = [...createCaiusTools(racing)].find(([name]) => name === "caius_assign_ids") ?? [];

        const result = await cls.init(() => assignIds?.execute({ dryRun: false }) as Promise<any>);

        expect(result.results).toEqual([expect.objectContaining({ noteId, status: "skipped", reason: "edited", added: 1 })]);
        expect(await store.content(noteId)).toBe("<p>Edited by hand</p>");
    });

    describe("caius_header", () => {
        const day = {
            start: "10:00", end: "23:00",
            events: [{ start: "10:00", end: "10:15", title: "Standup" }],
            groups: [{ start: "13:00", end: "14:00", name: "QRS bugs", count: 2, important: true }]
        };

        function headerTool(weather = vi.fn(async (_lat: number, _lon: number): Promise<{ code: number; label: string } | undefined> => ({ code: 61, label: "Rain" }))) {
            const [, def] = [...createCaiusTools(undefined, weather)].find(([name]) => name === "caius_header") ?? [];
            if (!def) throw new Error("caius_header not registered");
            return { weather, run: (args: object) => cls.init(() => def.execute(args)) as Promise<any> };
        }

        it("writes terrain.svg as an image attachment, returns the snippet, and leaves the note's text alone", async () => {
            const { weather, run } = headerTool();
            const before = await store.content(noteIds.today);

            const result = await run({ noteId: noteIds.today, ...day, latitude: 47.6, longitude: -122.3 });

            expect(weather).toHaveBeenCalledWith(47.6, -122.3, TODAY);
            const attachments = becca.notes[noteIds.today].getAttachments();
            expect(attachments).toHaveLength(1);
            const [attachment] = attachments;
            expect(attachment).toMatchObject({ role: "image", mime: "image/svg+xml", title: "terrain.svg" });
            expect(result).toEqual({
                attachmentId: attachment.attachmentId,
                created: true,
                snippet: `<img src="api/attachments/${attachment.attachmentId}/image/terrain.svg">`
            });
            const svg = String(attachment.getContent());
            expect(svg).toContain("<svg");
            expect(svg).toContain(">Rain</text>");
            expect(await store.content(noteIds.today)).toBe(before);
        });

        it("updates the same attachment on a second call, and draws no weather without coordinates", async () => {
            const { weather, run } = headerTool();
            const first = becca.notes[noteIds.today].getAttachments()[0];

            const result = await run({ noteId: noteIds.today, ...day, events: [] });

            expect(weather).not.toHaveBeenCalled();
            expect(result).toMatchObject({ attachmentId: first.attachmentId, created: false });
            const attachments = becca.notes[noteIds.today].getAttachments();
            expect(attachments).toHaveLength(1);
            const svg = String(attachments[0].getContent());
            expect(svg).not.toContain("Standup");
            expect(svg).not.toContain('data-part="weather"');
        });

        it("refuses a protected note and writes nothing", async () => {
            const { weather, run } = headerTool();
            const note = becca.notes[noteIds.past];
            note.isProtected = true;
            try {
                expect(await run({ noteId: noteIds.past, ...day, latitude: 1, longitude: 2 })).toMatchObject({ error: "bad_request" });
            } finally {
                note.isProtected = false;
            }
            expect(note.getAttachments()).toHaveLength(0);
            expect(weather).toHaveBeenCalledTimes(1);
        });

        it("draws without weather when the lookup fails, and rejects a missing note or half a coordinate", async () => {
            const { run } = headerTool(vi.fn(async (_lat: number, _lon: number) => undefined));
            expect(await run({ noteId: noteIds.week, ...day, latitude: 1, longitude: 2 })).toMatchObject({ created: true });
            expect(String(becca.notes[noteIds.week].getAttachments()[0].getContent())).not.toContain('data-part="weather"');

            expect(await run({ noteId: "nope", ...day })).toMatchObject({ error: "not_found" });
            expect(() => run({ noteId: noteIds.week, ...day, latitude: 1 })).toThrow();
            expect(() => run({ noteId: noteIds.week, ...day, start: "9am" })).toThrow();
        });
    });
});
