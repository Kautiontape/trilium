import type { CKTextEditor, ModelElement, ModelNode } from "@triliumnext/ckeditor5";
import type { CaiusConversation, TaskStateDef } from "@triliumnext/commons";
import { caiusOpener } from "@triliumnext/commons/src/lib/caius_openers.js";
import { DEFAULT_TASK_STATES } from "@triliumnext/commons/src/lib/task_states.js";

import appContext, { type CommandNames } from "../components/app_context.js";
import type FNote from "../entities/fnote.js";
import {
    caiusApi, type CaiusArea, caiusNow, type CaiusTaskOrigin, type CaiusTaskState, caiusWrite, describeSkip,
    type EditableElement, findOpenEditors, flushEditors, forgetCaiusStatus, isCaiusEnabled, openPeriodNoteIds,
    startCaiusConversation, wasCaiusEnabled
} from "../services/caius.js";
import dialog from "../services/dialog.js";
import froca from "../services/froca.js";
import { t } from "../services/i18n.js";
import toast from "../services/toast.js";
import type { CaiusForwardPick, ForwardPlacing } from "../widgets/dialogs/caius_forward.js";
import { getEditorNoteId } from "../widgets/react/NoteStore.js";
import type { MenuItem } from "./context_menu.js";

/** A task's state as Caius reads it: from the task state's markdown symbol, else the checkbox. */
export type TaskState = "open" | "doing" | "done" | "cancelled" | "rescheduled" | "other";

/** The todo item an action applies to, read from the editor model. */
export interface TaskTarget {
    noteId: string;
    listItemId: string;
    state: TaskState;
    /** The area the task's text marks: Growth (🌱), Recharge (🔋), else Foundation. */
    area: CaiusArea;
    /** Whether the nearest heading above the item is "Suggested". */
    inSuggested: boolean;
    /** The note's headings, in order, without "Suggested": where Accept can put the item. */
    headers: string[];
    /** The Journal note the task is in: it picks the quick items of Forward ▸. */
    source: TaskSource;
}

/** A day, week or month note, or `dayChild` for a note under a day note, such as a meeting's. */
export type TaskSource = "day" | "dayChild" | "week" | "month";

/** The task actions bound to commands, which act on the todo item at the caret. */
export type TaskCommand = "done" | "doing" | "forwardTomorrow" | "drop";

/**
 * The task actions that apply to `target`, as `ContextMenu` items. The desktop right-click menu
 * shows them as its Task submenu; the mobile toolbar opens them as a sheet.
 */
export function buildTaskActionItems(target: TaskTarget): MenuItem<CommandNames>[] {
    const items: MenuItem<CommandNames>[] = [];
    const isLive = target.state === "open" || target.state === "doing";

    if (isLive) {
        if (target.state !== "doing") {
            items.push({
                title: t("caius.doing"),
                uiIcon: "bx bx-loader",
                handler: () => void setTaskState(target, "doing")
            });
        }
        items.push({
            title: t("caius.done"),
            uiIcon: "bx bx-check",
            handler: () => void setTaskState(target, "done")
        });
        items.push({
            title: t("caius.forward"),
            uiIcon: "bx bx-right-arrow-alt",
            items: [
                ...QUICK_FORWARDS[target.source].map((quick): MenuItem<CommandNames> => ({
                    title: t(`caius.forward_${quick}`),
                    uiIcon: QUICK_FORWARD_TARGETS[quick].icon,
                    handler: () => void forwardTask(
                        target, QUICK_FORWARD_TARGETS[quick].key(caiusNow()))
                })),
                { kind: "separator" },
                {
                    title: t("caius.forward_pick"),
                    uiIcon: "bx bx-calendar-edit",
                    handler: () => void pickAndForward(target)
                }
            ]
        });
        if (!target.inSuggested) {
            items.push({
                title: t("caius.area"),
                uiIcon: "bx bx-category",
                items: AREAS.map((area): MenuItem<CommandNames> => ({
                    title: t(`caius.area_${area}`),
                    checked: area === target.area,
                    handler: () => void setCaiusArea(target, area)
                }))
            });
        }
        items.push({
            title: t("caius.drop"),
            uiIcon: "bx bx-block",
            handler: () => void dropTask(target)
        });
    }

    if (target.inSuggested) {
        if (items.length) {
            items.push({ kind: "separator" });
        }
        items.push({
            title: t("caius.accept"),
            uiIcon: "bx bx-list-plus",
            items: [
                ...target.headers.map((section): MenuItem<CommandNames> => ({
                    title: section,
                    uiIcon: "bx bx-heading",
                    handler: () => void acceptTask(target, { section })
                })),
                ...(target.headers.length ? [ { kind: "separator" } as const ] : []),
                {
                    title: t("caius.accept_critical"),
                    uiIcon: "bx bx-error",
                    handler: () => void acceptTask(target, { critical: true })
                }
            ]
        });
        items.push({
            title: t("caius.dismiss"),
            uiIcon: "bx bx-x",
            handler: () => void dismissTask(target)
        });
    }

    if (items.length) {
        items.push({ kind: "separator" });
    }
    items.push({
        title: t("caius.explain"),
        uiIcon: "bx bx-help-circle",
        handler: () => void explainTask(target)
    });

    return items;
}

/**
 * The right-click menu's "Task" submenu for the todo item under `element`, or `null` when `element`
 * is not in a todo item of an editable Journal note, or Caius is off.
 */
export async function buildTaskActionsMenuItem(
    element: Element
): Promise<MenuItem<CommandNames> | null> {
    const target = findTaskAtElement(element);
    if (!target || !(await isCaiusEnabled())) {
        return null;
    }

    return {
        title: t("caius.task"),
        uiIcon: "bx bx-task",
        className: TASK_ACTIONS_CLASS,
        items: buildTaskActionItems(target)
    };
}

/** The class of the Task submenu's row, by which the browser's menu recognises it. */
export const TASK_ACTIONS_CLASS = "caius-task-actions";

/**
 * Whether a right-click on `element` would show the Task submenu, answered synchronously from the
 * last known Caius status, for the browser's `contextmenu` listener. Over a task while that status
 * is `false`, it asks the server again, so that the next right-click can open the menu.
 */
export function isOverJournalTask(element: Element | null) {
    if (!element || !findTaskAtElement(element)) {
        return false;
    }

    if (!wasCaiusEnabled()) {
        void isCaiusEnabled();
        return false;
    }

    return true;
}

/** Starts Plan my day or Wind down for today by the Caius clock, for the two day commands. */
export async function runDayCommand(kind: CaiusConversation) {
    if (!(await isCaiusEnabled())) {
        toast.showMessage(t("caius.disabled"), 3000, "bx bx-info-circle");
        return;
    }

    await startCaiusConversation(caiusOpener(kind, dayKey(caiusNow())));
}

/** Runs `command` on the todo item at the caret in the note context `ntxId`, or the active one. */
export async function runTaskCommand(command: TaskCommand, ntxId?: string | null) {
    if (!(await isCaiusEnabled())) {
        toast.showMessage(t("caius.disabled"), 3000, "bx bx-info-circle");
        return;
    }

    const { tabManager } = appContext;
    const noteContext = tabManager.getNoteContexts().find((context) => context.ntxId === ntxId)
        ?? tabManager.getActiveContext();
    const editor = noteContext?.note?.type === "text" ? await noteContext.getTextEditor() : null;
    const target = editor ? findTaskAtSelection(editor) : null;
    if (!target) {
        toast.showMessage(t("caius.no_task_at_caret"), 3000, "bx bx-info-circle");
        return;
    }

    switch (command) {
        case "done":
        case "doing":
            await setTaskState(target, command);
            break;
        case "forwardTomorrow":
            await forwardTask(target, tomorrowKey(caiusNow()));
            break;
        case "drop":
            await dropTask(target);
            break;
    }
}

/**
 * The todo item `element` sits in, when that item is in an editable text editor showing a Journal
 * note. Electron reaches `element` through `document.elementFromPoint()`, the browser through the
 * event target.
 */
export function findTaskAtElement(element: Element): TaskTarget | null {
    const domRoot = element.closest<EditableElement>(".ck-editor__editable");
    const editor = domRoot?.ckeditorInstance;
    const listItem = element.closest("li");
    if (!editor || editor.isReadOnly || !listItem || !domRoot.contains(listItem)) {
        return null;
    }

    // The editing model has no element for an `<li>`; its first block starts at the `<li>`'s start.
    const viewPosition = editor.editing.view.domConverter.domPositionToView(listItem, 0);
    const block = viewPosition ? editor.editing.mapper.toModelPosition(viewPosition).parent : null;
    return block?.is("element") ? readJournalTask(editor, block) : null;
}

/**
 * The todo item at the caret of `editor`, when `editor` shows a Journal note. A read-only editor,
 * which includes one a write is still holding, has none.
 */
export function findTaskAtSelection(editor: CKTextEditor): TaskTarget | null {
    if (editor.isReadOnly) {
        return null;
    }

    const block = editor.model.document.selection.getFirstPosition()?.parent;
    return block?.is("element") ? readJournalTask(editor, block) : null;
}

/** Whether `note` is a day, week or month note, or a child of one. */
export function isJournalNote(note: FNote) {
    return journalSource(note) !== null;
}

/**
 * Which Journal note `note` is: a day, week or month note, a note under a day note (`dayChild`),
 * or under a week or month note, which counts as that week or month; `null` for any other note.
 */
export function journalSource(note: FNote): TaskSource | null {
    const own = periodOf(note);
    if (own) {
        return own;
    }

    const parents = note.getParentNotes().map(periodOf);
    return parents.includes("day") ? "dayChild" : parents.find((period) => period !== null) ?? null;
}

function periodOf(note: FNote) {
    return JOURNAL_LABELS.find(({ label }) => note.hasOwnedLabel(label))?.period ?? null;
}

const JOURNAL_LABELS = [
    { label: "dateNote", period: "day" },
    { label: "weekNote", period: "week" },
    { label: "monthNote", period: "month" }
] as const;

type QuickForward = "tomorrow" | "this_week" | "next_week" | "this_month" | "next_month";

/** The quick items of Forward ▸ for a task in each kind of Journal note; other days are picked. */
const QUICK_FORWARDS: Record<TaskSource, QuickForward[]> = {
    day: [ "tomorrow", "this_week", "this_month" ],
    dayChild: [ "this_week", "this_month" ],
    week: [ "next_week", "this_month" ],
    month: [ "next_month" ]
};

const QUICK_FORWARD_TARGETS: Record<QuickForward, { icon: string; key: (now: Date) => string }> = {
    tomorrow: { icon: "bx bx-sun", key: tomorrowKey },
    this_week: { icon: "bx bx-calendar-week", key: weekKey },
    next_week: { icon: "bx bx-calendar-week", key: nextWeekKey },
    this_month: { icon: "bx bx-calendar", key: monthKey },
    next_month: { icon: "bx bx-calendar", key: nextMonthKey }
};

/** Mirrors `TASK_STATE_ATTRIBUTE` in the editor's `todo_list_multistate` plugin. */
const TASK_STATE_ATTRIBUTE = "taskState";

/** Mirrors `markedArea()` in the library: a leading 🌱 or 🔋, with or without U+FE0F. */
function markedArea(text: string): CaiusArea {
    const marker = /^\s*(🌱|🔋)/u.exec(text)?.[1];
    return marker === "🌱" ? "growth" : marker === "🔋" ? "recharge" : "foundation";
}

const AREAS: CaiusArea[] = [ "foundation", "growth", "recharge" ];

const STATE_BY_SYMBOL: Record<string, TaskState> = {
    " ": "open",
    "/": "doing",
    "x": "done",
    "-": "cancelled",
    ">": "rescheduled"
};

function readJournalTask(editor: CKTextEditor, block: ModelElement): TaskTarget | null {
    const noteId = getEditorNoteId(editor);
    const note = noteId ? froca.notes[noteId] : undefined;
    const source = note ? journalSource(note) : null;
    if (!noteId || !source) {
        return null;
    }

    return readTaskTarget(editor, noteId, source, block);
}

/** Reads the task `block` belongs to, or `null` when `block` is not in a todo item. */
export function readTaskTarget(
    editor: CKTextEditor,
    noteId: string,
    source: TaskSource,
    block: ModelElement
): TaskTarget | null {
    const first = firstBlockOfItem(block);
    const listItemId = first.getAttribute("listItemId");
    if (first.getAttribute("listType") !== "todo" || typeof listItemId !== "string") {
        return null;
    }

    const nearest = nearestHeadingBefore(first);
    return {
        noteId,
        listItemId,
        state: readTaskState(editor, first),
        area: markedArea(textOf(first)),
        inSuggested: nearest !== null && isSuggested(nearest),
        headers: allHeadings(editor).filter((heading) => !isSuggested(heading)),
        source
    };
}

function readTaskState(editor: CKTextEditor, block: ModelElement): TaskState {
    const stateName = block.getAttribute(TASK_STATE_ATTRIBUTE);
    if (typeof stateName === "string") {
        const configured = editor.config.get("taskStates") as TaskStateDef[] | undefined;
        const states = configured ?? DEFAULT_TASK_STATES;
        const symbol = states.find((state) => state.name === stateName)?.markdownSymbol;
        return (symbol !== undefined && STATE_BY_SYMBOL[symbol]) || "other";
    }

    return block.getAttribute("todoListChecked") ? "done" : "open";
}

/** A list item spans every consecutive block that carries its `listItemId`. */
function firstBlockOfItem(block: ModelElement) {
    const listItemId = block.getAttribute("listItemId");
    let first = block;
    while (listItemId !== undefined && isElement(first.previousSibling)
        && first.previousSibling.getAttribute("listItemId") === listItemId) {
        first = first.previousSibling;
    }

    return first;
}

/** The text of the nearest heading above `block`, looking out through its ancestors. */
function nearestHeadingBefore(block: ModelElement) {
    let node: ModelNode | null = block;
    while (node) {
        for (let sibling = node.previousSibling; sibling; sibling = sibling.previousSibling) {
            if (isHeading(sibling)) {
                return textOf(sibling);
            }
        }
        node = node.parent?.is("element") ? node.parent : null;
    }

    return null;
}

function allHeadings(editor: CKTextEditor) {
    const root = editor.model.document.getRoot();
    const headings = root ? Array.from(root.getChildren()).filter(isHeading).map(textOf) : [];
    return [ ...new Set(headings.filter((heading) => heading.length > 0)) ];
}

function isElement(node: ModelNode | null): node is ModelElement {
    return !!node?.is("element");
}

function isHeading(node: ModelNode): node is ModelElement {
    return isElement(node) && node.name.startsWith("heading");
}

/** Matches the library's `isSuggestedName()`: ignores case and anything but letters and digits. */
export function isSuggested(heading: string) {
    return heading.replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase() === "suggested";
}

function textOf(element: ModelElement) {
    let text = "";
    for (const child of element.getChildren()) {
        if (child.is("$text")) {
            text += child.data;
        }
    }

    return text.trim();
}

/** The day after `now`, as `YYYY-MM-DD` in local time. */
export function tomorrowKey(now: Date) {
    return dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
}

/** The ISO week after the one `now` is in, as `YYYY-Www`. */
export function nextWeekKey(now: Date) {
    return weekKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 7));
}

/** The month after the one `now` is in, as `YYYY-MM`. */
export function nextMonthKey(now: Date) {
    return monthKey(new Date(now.getFullYear(), now.getMonth() + 1, 1));
}

/** The local day of `date`, as `YYYY-MM-DD`. */
export function dayKey(date: Date) {
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The ISO week the local day of `date` is in, as `YYYY-Www`. */
export function weekKey(date: Date) {
    // The ISO week-numbering year is the year of the week's Thursday.
    const daysFromMonday = (date.getDay() + 6) % 7;
    const thursday = new Date(date.getFullYear(), date.getMonth(), date.getDate() - daysFromMonday + 3);
    const year = thursday.getFullYear();
    const thursdayUtc = Date.UTC(year, thursday.getMonth(), thursday.getDate());
    const dayOfYear = Math.round((thursdayUtc - Date.UTC(year, 0, 1)) / 86_400_000);
    return `${year}-W${pad(Math.floor(dayOfYear / 7) + 1)}`;
}

/** The month the local day of `date` is in, as `YYYY-MM`. */
export function monthKey(date: Date) {
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}`;
}

function pad(value: number) {
    return String(value).padStart(2, "0");
}

function itemOf(target: TaskTarget) {
    return { noteId: target.noteId, listItemId: target.listItemId };
}

async function setTaskState(target: TaskTarget, state: CaiusTaskState, reason?: string) {
    await caiusWrite(
        target.noteId,
        (expectedBlobId) => caiusApi.setState([
            { ...itemOf(target), state, reason, expectedBlobId }
        ]),
        t(`caius.set_${state}`)
    );
}

async function setCaiusArea(target: TaskTarget, area: CaiusArea) {
    await caiusWrite(
        target.noteId,
        (expectedBlobId) => caiusApi.setArea([ { ...itemOf(target), area, expectedBlobId } ]),
        t("caius.set_area", { area: t(`caius.area_${area}`) })
    );
}

async function forwardTask(target: TaskTarget, to: string, placing: ForwardPlacing = {}) {
    await caiusWrite(
        target.noteId,
        (expectedBlobId) => caiusApi.forward([
            { ...itemOf(target), to, ...placing, expectedBlobId }
        ]),
        t("caius.forwarded", { to }),
        // The client cannot know the target's note id before the call, so it locks any open note
        // that carries the target's period label.
        { alsoLock: openPeriodNoteIds(to) }
    );
}

async function pickAndForward(target: TaskTarget) {
    const pick = await new Promise<CaiusForwardPick | null>((callback) =>
        appContext.triggerCommand("showCaiusForwardDialog", { callback }));
    if (pick) {
        const { to, ...placing } = pick;
        await forwardTask(target, to, placing);
    }
}

async function dropTask(target: TaskTarget) {
    const reason = await dialog.prompt({
        title: t("caius.drop_title"),
        message: t("caius.drop_message")
    });
    if (reason === null) {
        return;
    }

    if (!reason.trim()) {
        toast.showError(t("caius.drop_reason_required"));
        return;
    }

    await setTaskState(target, "cancelled", reason.trim());
}

async function acceptTask(target: TaskTarget, placement: { section: string } | { critical: true }) {
    await caiusWrite(
        target.noteId,
        (expectedBlobId) => caiusApi.accept([
            { ...itemOf(target), ...placement, expectedBlobId }
        ]),
        t("caius.accepted")
    );
}

async function dismissTask(target: TaskTarget) {
    await caiusWrite(
        target.noteId,
        (expectedBlobId) => caiusApi.dismiss([ { ...itemOf(target), expectedBlobId } ]),
        t("caius.dismissed")
    );
}

async function explainTask(target: TaskTarget) {
    const editors = findOpenEditors(target.noteId);
    try {
        if (editors.length) {
            // An item never saved has no `data-list-item-id` in the stored note yet.
            await flushEditors(editors);
        }

        const explanation = await caiusApi.explain(target.noteId, target.listItemId);
        if ("error" in explanation) {
            const message = describeSkip(explanation.error, editors.length > 0);
            toast.showMessage(message, 5000, "bx bx-info-circle");
            return;
        }

        const from = originSentence(explanation.origin, target.noteId);
        toast.showMessage(from ? `${from} ${explanation.summary}` : explanation.summary, 10_000, "bx bx-help-circle");
    } catch (error) {
        forgetCaiusStatus();
        toast.showError(t("caius.request_failed", { message: String(error) }));
    }
}

/**
 * One sentence on where a task came from, put before the lane's: "From 2026-08-11 Pilot call,
 * under Follow-ups." Null without an origin, or for a task written where it is under no other
 * item, whose heading is on screen already.
 */
export function originSentence(origin: CaiusTaskOrigin | null | undefined, noteId: string): string | null {
    if (!origin || (origin.noteId === noteId && !origin.parent)) {
        return null;
    }
    if (origin.noteId === noteId) {
        return t("caius.explain_part_of", { parent: origin.parent });
    }
    const journal = !!origin.date && !/^\d{4}-\d{2}-\d{2}$/.test(origin.date);
    const from = journal ? origin.date : origin.date && !/\d{4}-\d{2}-\d{2}/.test(origin.title) ? `${origin.title} · ${origin.date}` : origin.title;
    const heading = origin.headings.at(-1);
    return origin.parent
        ? t("caius.explain_from_part_of", { from, parent: origin.parent })
        : heading && origin.matched
            ? t("caius.explain_from_under", { from, heading })
            : t("caius.explain_from", { from });
}
