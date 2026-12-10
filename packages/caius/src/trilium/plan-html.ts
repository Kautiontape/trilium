// HTML transforms for the planning writes: place a task (under a header, in the
// critical block or under Suggested), move or remove a Suggested item, and set a
// task's state. Same rules as forward-html: node-html-parser finds positions,
// edits are spliced into the original string, everything else stays as stored.

import { parse, HTMLElement } from 'node-html-parser';
import type { StateSymbols } from './markdown.js';
import { isOnDeckName, isSuggestedName, normName, proseKind, ProseTracker } from './sections.js';
import { BLOCKS, BLOCK_NAMES, blockOf, headingArea, withArea, type Area, type Block } from './areas.js';
import {
  apply,
  checkboxEdit,
  descriptionOf,
  elements,
  findItem,
  isCriticalAside,
  inCriticalAside,
  inProseSection,
  isHeading,
  isIncludeNote,
  isLive,
  isPlaceholder,
  isTask,
  isTodoList,
  itemState,
  liveDescendants,
  norm,
  rewriteOpenTag,
  sectionOf,
  spanEnd,
  tokenZoneStartInHtml,
  type Edit,
  type ItemState,
} from './html-util.js';
import { scheduledMarksOf } from './forward-html.js';

export type Target = { kind: 'section'; name: string } | { kind: 'critical' } | { kind: 'suggested' } | { kind: 'onDeck' };

/** The heading On deck is written under, as Caius creates it. */
export const ON_DECK = 'On deck';

/** Whether a heading closes the note: On deck or Suggested, which new headers go above. */
const isTailName = (name: string) => isSuggestedName(name) || isOnDeckName(name);

const NEW_TASKS_SECTION = '<h2>☑️ Tasks</h2>';

export const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A fresh open task item. `description` is trusted HTML (escape the text first). */
export function itemMarkup(id: string, description: string): string {
  return (
    `<li data-list-item-id="${id}"><label class="todo-list__label"><input type="checkbox" disabled="disabled">` +
    `<span class="todo-list__label__description">${description}</span></label></li>`
  );
}

const newList = (item: string) => `<ul class="todo-list">${item}</ul>`;
const levelOf = (h: HTMLElement) => Number(h.tagName[1]);
const insertAt = (at: number, text: string): Edit => ({ start: at, end: at, text });

/** The first task list (or the untouched placeholder) between a heading and the next one. */
function scanSection(top: HTMLElement[], headingIdx: number): { list?: HTMLElement; placeholder?: HTMLElement } {
  for (let j = headingIdx + 1; j < top.length && !isHeading(top[j]!); j++) {
    if (isTodoList(top[j]!)) return { list: top[j]! };
    if (isPlaceholder(top[j]!)) return { placeholder: top[j]! };
  }
  return {};
}

/** Add `item` to a list: at the end, or before the item at 1-based `position`. */
function insertInList(html: string, list: HTMLElement, item: string, position?: number): Edit {
  const items = elements(list).filter((c) => c.tagName === 'LI');
  const before = position !== undefined && position >= 1 ? items[position - 1] : undefined;
  if (before) return insertAt(before.range[0], item);
  const at = list.range[1] - '</ul>'.length;
  if (html.slice(at, list.range[1]) !== '</ul>') throw new Error('unexpected markup after task list');
  return insertAt(at, item);
}

/** Whether the item with this id sits inside a Meetings or Context section of `html`. */
export function inProseById(html: string, id: string): boolean {
  const root = parse(html, { comment: true });
  const li = findItem(root, id);
  return !!li && inProseSection(root, li);
}

/** True when the note has a committed task (outside Suggested and On deck), so an untouched template can be told apart. */
function hasRealTasks(root: HTMLElement): boolean {
  return root.querySelectorAll('li').some((li) => isTask(li) && !isTailName(sectionOf(root, li) ?? '') && !inProseSection(root, li));
}

/** Where a new section goes: just above On deck, else above Suggested, else at the end; null for the end. */
function tailStart(top: HTMLElement[]): HTMLElement | null {
  return top.find((e) => isHeading(e) && isOnDeckName(e.text)) ?? top.find((e) => isHeading(e) && isSuggestedName(e.text)) ?? null;
}

/** Level for a header Caius creates: one below the template's lone title, else the level in use. */
function newHeaderLevel(top: HTMLElement[]): number {
  const heads = top.filter((e) => isHeading(e) && !isTailName(e.text));
  if (!heads.length) return 2;
  if (heads.length === 1) return normName(heads[0]!.text) === 'tasks' ? Math.min(levelOf(heads[0]!) + 1, 6) : levelOf(heads[0]!);
  return Math.max(...heads.map(levelOf));
}

/** Where a missing time block's heading goes, and at what level: before the first later block, else above On deck and Suggested. */
function newBlockAt(html: string, top: HTMLElement[], block: Block): { at: number; level: number } {
  const later = BLOCKS.slice(BLOCKS.indexOf(block) + 1);
  const next = top.find((e) => isHeading(e) && later.includes(blockOf(e.text)!));
  return { at: next?.range[0] ?? tailStart(top)?.range[0] ?? html.length, level: newHeaderLevel(top) };
}

/** A paragraph or plain list whose only text is the template's `[…]`. */
const isFiller = (el: HTMLElement) => isPlaceholder(el) || (el.tagName === 'P' && /^\[(…|\.{3})\]$/.test(el.text.trim()));

/**
 * Where a new Important block goes: below a leading include-note and any Meetings and Context
 * blocks, just above the first other content.
 */
function importantBlockAt(top: HTMLElement[]): number {
  let at = 0;
  const tracker = new ProseTracker();
  for (const [i, el] of top.entries()) {
    if (i === 0 && isIncludeNote(el)) at = el.range[1];
    else if (isHeading(el)) {
      tracker.enter(el.text, levelOf(el));
      if (!tracker.kind) break;
      at = el.range[1];
    } else if (tracker.kind) at = el.range[1];
    else break;
  }
  return at;
}

/**
 * Put a ready-made `<li>` into the note. Section: the list under the matching
 * header (created, above On deck or Suggested, if missing). A time block (Morning, Afternoon,
 * Evening) matches its heading however it is dressed, and a missing one is made in its place
 * among the others, Morning first. Critical: the Important block
 * (created at the top if missing). On deck: its list, the section created just above Suggested
 * (at its level) when missing. Suggested: its list, with the section kept
 * last. An untouched template's `[…]` placeholder is replaced by the first
 * real task, but left alone when only On deck or Suggested is being filled.
 */
export function placeTask(html: string, item: string, target: Target, position?: number): string {
  const root = parse(html, { comment: true });
  const top = elements(root);
  const edits: Edit[] = [];
  const suggestedIdx = top.findIndex((e) => isHeading(e) && isSuggestedName(e.text));
  const placeholder = top.find(isPlaceholder);
  let replaced: HTMLElement | undefined;

  const intoHeading = (i: number) => {
    const found = scanSection(top, i);
    if (found.list) edits.push(insertInList(html, found.list, item, position));
    else if (found.placeholder) {
      edits.push({ start: found.placeholder.range[0], end: found.placeholder.range[1], text: newList(item) });
      replaced = found.placeholder;
    } else edits.push(insertAt(top[i]!.range[1], newList(item)));
  };

  if (target.kind === 'section' && isSuggestedName(target.name)) target = { kind: 'suggested' };
  if (target.kind === 'section' && isOnDeckName(target.name)) target = { kind: 'onDeck' };

  if (target.kind === 'critical') {
    const aside = top.find(isCriticalAside);
    const list = aside && elements(aside).find(isTodoList);
    if (aside && list) edits.push(insertInList(html, list, item, position));
    else if (aside) {
      // The template's `[…]` stands in for the first task, so it goes when that arrives.
      for (const filler of elements(aside).filter(isFiller)) edits.push({ start: filler.range[0], end: filler.range[1], text: '' });
      edits.push(insertAt(aside.range[1] - '</aside>'.length, newList(item)));
    } else edits.push(insertAt(importantBlockAt(top), `<aside class="admonition important">${newList(item)}</aside>`));
  } else if (target.kind === 'onDeck') {
    const deckIdx = top.findIndex((e) => isHeading(e) && isOnDeckName(e.text));
    if (deckIdx >= 0) intoHeading(deckIdx);
    else {
      const suggested = top[suggestedIdx];
      const level = suggested ? levelOf(suggested) : newHeaderLevel(top);
      edits.push(insertAt(suggested ? suggested.range[0] : html.length, `<h${level}>${ON_DECK}</h${level}>${newList(item)}`));
    }
  } else if (target.kind === 'suggested') {
    if (suggestedIdx >= 0) intoHeading(suggestedIdx);
    else {
      const level = top.filter(isHeading).reduce((m, h) => Math.min(m, levelOf(h)), 2);
      edits.push(insertAt(html.length, `<h${level}>Suggested</h${level}>${newList(item)}`));
    }
  } else {
    const block = blockOf(target.name);
    const i = top.findIndex((e) => isHeading(e) && (block ? blockOf(e.text) === block : normName(e.text) === normName(target.name)));
    if (i >= 0) intoHeading(i);
    else if (block) {
      const { at, level } = newBlockAt(html, top, block);
      edits.push(insertAt(at, `<h${level}>${BLOCK_NAMES[block]}</h${level}>${newList(item)}`));
    } else {
      const level = newHeaderLevel(top);
      const at = tailStart(top)?.range[0] ?? html.length;
      edits.push(insertAt(at, `<h${level}>${escapeHtml(target.name.trim())}</h${level}>${newList(item)}`));
    }
  }

  if (target.kind !== 'suggested' && target.kind !== 'onDeck' && placeholder && placeholder !== replaced && !hasRealTasks(root)) {
    edits.push({ start: placeholder.range[0], end: placeholder.range[1], text: '' });
  }
  return apply(html, edits);
}

/** Whether a heading is the evening's: the Evening block or a legacy Recharge heading, which a task of the day never falls into unasked. */
const isEveningHeading = (name: string) => blockOf(name) === 'evening' || headingArea(name) === 'recharge';

/**
 * Where `forward` puts a copy: an On deck item (`section` On deck) in the target's On deck; the
 * list under the header with the same name; a time block (Morning, Afternoon or Evening) keeps to
 * its block, made among the others when missing; a legacy Recharge or Growth heading the target
 * lacks goes to its Evening block (or an old Recharge heading); else the first task list outside
 * the critical block, the evening, On deck, Suggested, Meetings and Context (an Important item goes
 * to the target's Important block instead), else a new "Tasks" list (above the evening, On deck or
 * Suggested). An untouched template's placeholder is replaced rather than left above the new list.
 */
export function placeForwarded(html: string, item: string, section: string | null, important = false): string {
  if (section !== null && isOnDeckName(section)) return placeTask(html, item, { kind: 'onDeck' });
  if (important) return placeTask(html, item, { kind: 'critical' });
  const root = parse(html, { comment: true });
  const top = elements(root);
  const intoFound = (found: { list?: HTMLElement; placeholder?: HTMLElement }, headingEnd: number): string => {
    if (found.list) return apply(html, [insertInList(html, found.list, item)]);
    if (found.placeholder) return apply(html, [{ start: found.placeholder.range[0], end: found.placeholder.range[1], text: newList(item) }]);
    return apply(html, [insertAt(headingEnd, newList(item))]);
  };

  if (section) {
    const tracker = new ProseTracker();
    const block = blockOf(section);
    const i = top.findIndex((e) => {
      if (!isHeading(e)) return false;
      tracker.enter(e.text, levelOf(e));
      return (norm(e.text) === norm(section) || (!!block && blockOf(e.text) === block)) && !isTailName(e.text) && !tracker.kind;
    });
    if (i >= 0) return intoFound(scanSection(top, i), top[i]!.range[1]);
    // A block task stays in its block, and a missing Recharge or Growth heading is the evening's.
    const area = headingArea(section);
    const into = block ?? (area === 'recharge' || area === 'growth' ? 'evening' : null);
    if (into) {
      const existing = top.findIndex((e) => isHeading(e) && (blockOf(e.text) === into || (into === 'evening' && headingArea(e.text) === 'recharge')));
      if (existing >= 0) return intoFound(scanSection(top, existing), top[existing]!.range[1]);
      const { at, level } = newBlockAt(html, top, into);
      return apply(html, [insertAt(at, `<h${level}>${BLOCK_NAMES[into]}</h${level}>${newList(item)}`)]);
    }
  }

  // The first list of his work: not On deck, Suggested, Meetings, Context or the evening, which a
  // task of the day never falls into unasked.
  let apart = false;
  const tracker = new ProseTracker();
  for (const el of top) {
    if (isHeading(el)) {
      apart = isTailName(el.text) || isEveningHeading(el.text);
      tracker.enter(el.text, levelOf(el));
    } else if (tracker.kind) continue;
    else if (!apart && isTodoList(el)) return apply(html, [insertInList(html, el, item)]);
    else if (!apart && isPlaceholder(el)) return apply(html, [{ start: el.range[0], end: el.range[1], text: newList(item) }]);
  }
  // His main Tasks heading with no list under it takes one; else a new Tasks list goes above the
  // evening, On deck and Suggested.
  const main = mainHeadingIndex(top);
  if (main >= 0) return intoMainHeading(html, top, main, item);
  const evening = top.find((e) => isHeading(e) && isEveningHeading(e.text));
  const tail = tailStart(top);
  const at = evening && (!tail || evening.range[0] < tail.range[0]) ? evening : tail;
  const block = NEW_TASKS_SECTION + newList(item);
  return at ? apply(html, [insertAt(at.range[0], block)]) : html + block;
}

/**
 * `item` at the end of the list under the main Tasks heading `i`, a list made there when it has
 * none. On a note laid out in time blocks that has no list of its own under the heading, the end of
 * the first Morning or Afternoon list instead, else a new Morning block: no list is left between
 * the heading and the first block.
 */
function intoMainHeading(html: string, top: HTMLElement[], i: number, item: string): string {
  const found = scanSection(top, i);
  if (found.list) return apply(html, [insertInList(html, found.list, item)]);
  const worked = top.filter((e) => isHeading(e) && (blockOf(e.text) === 'morning' || blockOf(e.text) === 'afternoon'));
  if (!worked.length) {
    if (found.placeholder) return apply(html, [{ start: found.placeholder.range[0], end: found.placeholder.range[1], text: newList(item) }]);
    return apply(html, [insertAt(top[i]!.range[1], newList(item))]);
  }
  const listed = worked.map((h) => scanSection(top, top.indexOf(h)).list).find(Boolean);
  if (listed) return apply(html, [insertInList(html, listed, item)]);
  return placeTask(html, item, { kind: 'section', name: BLOCK_NAMES.morning });
}

/**
 * Where an accepted item goes when no section is named: `block` (Morning, Afternoon or Evening)
 * when one is given; else the end of his main list, the first task list right under the main Tasks
 * heading (the first `h2` that is not Suggested, Meetings, Context or an evening heading), made
 * under that heading when it has none (see `intoMainHeading` for a note in time blocks). Without
 * such a heading, where `forward` would put it.
 */
export function placeInMainList(html: string, item: string, block?: Block): string {
  if (block) return placeTask(html, item, { kind: 'section', name: BLOCK_NAMES[block] });
  const root = parse(html, { comment: true });
  const top = elements(root);
  const i = mainHeadingIndex(top);
  if (i < 0) return placeForwarded(html, item, null);
  return intoMainHeading(html, top, i, item);
}

/** Where an item of a work list goes: first, or before or after another item of it. */
export type MainListPlace = { first: true } | { before: string } | { after: string };

/**
 * The work list `li` is a top-level item of: the first list under his main Tasks heading or under
 * a time block's heading (never On deck, Suggested, Meetings, Context or the Important block), or
 * null.
 */
function workListOf(top: HTMLElement[], li: HTMLElement): HTMLElement | null {
  const list = li.parentNode;
  if (!(list instanceof HTMLElement) || !isTodoList(list)) return null;
  let h = top.indexOf(list) - 1;
  if (h < -1) return null;
  while (h >= 0 && !isHeading(top[h]!)) h--;
  if (h < 0) return null;
  const tracker = new ProseTracker();
  for (const el of top.slice(0, h + 1)) if (isHeading(el)) tracker.enter(el.text, levelOf(el));
  const heading = top[h]!;
  const work = h === mainHeadingIndex(top) || (blockOf(heading.text) !== null && !isTailName(heading.text));
  return work && !tracker.kind && scanSection(top, h).list === list ? list : null;
}

/**
 * `html` with the item `id` of a work list (the list `placeInMainList` adds to, or a time block's)
 * moved to `place`, `unchanged` when it is there already. The item and the item it is placed by
 * must both be top-level items of that one list; `first` is the first of the item's own list.
 */
export function moveInMainList(html: string, id: string, place: MainListPlace): { ok: true; html: string; unchanged: boolean } | { ok: false; reason: 'not_in_main_list' } {
  const root = parse(html, { comment: true });
  const top = elements(root);
  const li = findItem(root, id);
  const list = li ? workListOf(top, li) : null;
  const items = list ? elements(list).filter((c) => c.tagName === 'LI') : [];
  const byId = (itemId: string) => items.find((c) => c.getAttribute('data-list-item-id') === itemId);
  const anchor = 'first' in place ? items[0] : byId('before' in place ? place.before : place.after);
  if (!list || !li || !anchor) return { ok: false, reason: 'not_in_main_list' };
  const others = items.filter((c) => c !== li);
  const at = 'after' in place ? others.indexOf(anchor) + 1 : 'first' in place ? 0 : others.indexOf(anchor);
  if (items.indexOf(li) === at) return { ok: true, html, unchanged: true };
  const markup = html.slice(li.range[0], li.range[1]);
  const next = others[at];
  const edit = insertAt(next ? next.range[0] : (others.at(-1)?.range[1] ?? li.range[1]), markup);
  return { ok: true, html: apply(html, [{ start: li.range[0], end: li.range[1], text: '' }, edit]), unchanged: false };
}

/** The index in `top` of the main Tasks heading: the first `h2` that is not Suggested, Meetings, Context or an evening heading. */
function mainHeadingIndex(top: HTMLElement[]): number {
  return top.findIndex((e) => e.tagName === 'H2' && !isTailName(e.text) && !proseKind(e.text) && !isEveningHeading(e.text));
}

export type TakeProblem = 'not_found' | 'not_live' | 'not_suggested';

/** A task item under the Suggested heading: its markup, text and links. */
export interface SuggestedItem {
  markup: string;
  text: string;
  hrefs: string[];
}

function suggestedLi(root: HTMLElement, id: string): { li: HTMLElement } | { reason: TakeProblem } {
  const li = findItem(root, id);
  if (!li || !isTask(li)) return { reason: 'not_found' };
  if (inProseSection(root, li)) return { reason: 'not_live' };
  const nested = li.parentNode?.parentNode;
  if (nested instanceof HTMLElement && nested.tagName === 'LI') return { reason: 'not_suggested' };
  if (!isSuggestedName(sectionOf(root, li))) return { reason: 'not_suggested' };
  return { li };
}

function itemFacts(html: string, li: HTMLElement): SuggestedItem {
  const span = descriptionOf(li);
  return {
    markup: html.slice(li.range[0], li.range[1]),
    text: span?.text.replace(/\s+/g, ' ').trim() ?? '',
    hrefs: span?.querySelectorAll('a').map((a) => a.getAttribute('href') ?? '').filter((h) => h && !h.startsWith('#')) ?? [],
  };
}

export function inspectSuggested(html: string, id: string): ({ ok: true } & SuggestedItem) | { ok: false; reason: TakeProblem } {
  const root = parse(html, { comment: true });
  const found = suggestedLi(root, id);
  if (!('li' in found)) return { ok: false, reason: found.reason };
  return { ok: true, ...itemFacts(html, found.li) };
}

/**
 * A Suggested item's markup as a task of his list: `Get X done: because Y (~30m)` becomes `X ~30m`,
 * and an ask's `X: because Y (~15m)` becomes `X ~15m`, keeping the markup inside X, such as a key's
 * link, so the estimate is a token again. A non-breaking space reads as a space. Markup of any
 * other shape comes back unchanged.
 */
export function asListTask(markup: string): string {
  const inSpan = '(?:(?!</span>)[\\s\\S])';
  // CKEditor saves some spaces as &nbsp;, so the description is read with plain spaces.
  const description = new RegExp(`<span class="todo-list__label__description">${inSpan}*</span>`);
  const spaced = markup.replace(description, (span) => span.replace(/&nbsp;|\u00a0/g, ' '));
  const wrapped = new RegExp(`(<span class="todo-list__label__description">)Get\\s+(${inSpan}*?)\\s+done: because ${inSpan}*\\(~(\\d+)m\\)\\s*(</span>)`);
  const plain = new RegExp(`(<span class="todo-list__label__description">)(${inSpan}*?\\S): because ${inSpan}*\\(~(\\d+)m\\)\\s*(</span>)`);
  const shape = [wrapped, plain].find((pattern) => pattern.test(spaced));
  return shape
    ? spaced.replace(shape, (_, open: string, subject: string, minutes: string, close: string) => `${open}${subject} ~${minutes}m${close}`)
    : markup;
}

/** Remove a Suggested item (and its list, if it was the last one, and the heading, if nothing else is under it). */
export function takeSuggested(html: string, id: string): ({ ok: true; html: string } & SuggestedItem) | { ok: false; reason: TakeProblem } {
  const root = parse(html, { comment: true });
  const found = suggestedLi(root, id);
  if (!('li' in found)) return { ok: false, reason: found.reason };
  const { li } = found;
  const list = li.parentNode as HTMLElement;
  const only = elements(list).filter((c) => c.tagName === 'LI').length === 1;
  const heading = only ? loneHeading(html, root, list, isSuggestedName) : null;
  const [start, end] = heading ? [heading.range[0], list.range[1]] : only ? list.range : li.range;
  return { ok: true, html: apply(html, [{ start, end, text: '' }]), ...itemFacts(html, li) };
}

export type DeckProblem = 'not_found' | 'not_live' | 'not_on_deck';

/**
 * Take a top-level task off the On deck list, unchanged (its id, text, state and sub-items), to put
 * on his list: its list goes when it was the last item, and the heading when nothing else is under it.
 */
export function takeOnDeck(html: string, id: string, states: StateSymbols): { ok: true; html: string; markup: string } | { ok: false; reason: DeckProblem } {
  const root = parse(html, { comment: true });
  const li = findItem(root, id);
  if (!li || !isTask(li)) return { ok: false, reason: 'not_found' };
  const nested = li.parentNode?.parentNode;
  if (nested instanceof HTMLElement && nested.tagName === 'LI') return { ok: false, reason: 'not_on_deck' };
  if (inProseSection(root, li) || inCriticalAside(li) || !isOnDeckName(sectionOf(root, li))) return { ok: false, reason: 'not_on_deck' };
  const state = itemState(li, states);
  if (state !== 'open' && state !== 'doing') return { ok: false, reason: 'not_live' };
  return { ok: true, html: lift(html, root, li), markup: html.slice(li.range[0], li.range[1]) };
}

/**
 * The heading (`named`: Suggested or On deck) right above `list` when the list is all its section holds: nothing but
 * spaces between them, and nothing after the list before a heading of the same level or higher.
 */
function loneHeading(html: string, root: HTMLElement, list: HTMLElement, named: (name: string) => boolean): HTMLElement | null {
  if (list.parentNode !== root) return null;
  const top = elements(root);
  const at = top.indexOf(list);
  const heading = top[at - 1];
  const next = top[at + 1];
  if (!heading || !isHeading(heading) || !named(heading.text)) return null;
  if (html.slice(heading.range[1], list.range[0]).trim()) return null;
  if (next && !(isHeading(next) && levelOf(next) <= levelOf(heading))) return null;
  if (html.slice(list.range[1], next?.range[0] ?? html.length).trim()) return null;
  return heading;
}

/**
 * Where `placeInDay` puts a task: a time block's list, On deck (`onDeck: true`) or the list
 * (`onDeck: false`), and before or after a top-level item of that list.
 */
export type DayPlace = { block?: Block; onDeck?: boolean; before?: string; after?: string };
export type PlaceProblem = 'not_found' | 'not_live' | 'bad_request';
type PlaceFailure = { ok: false; reason: PlaceProblem; detail?: string };

/**
 * `html` with the live top-level task `id` moved within its note, the same `<li>` (words, state,
 * sub-items and id). `block` puts it at the end of that block's list, the heading made when
 * missing; `onDeck: true` at the end of On deck; `onDeck: false` where `placeInMainList` puts it.
 * `before` or `after` puts it next to that item, which must be a top-level item of the list named,
 * or of a work list or On deck when none is named. `unchanged` when it is there already. A list
 * the task leaves empty goes, and an On deck heading with it; a block heading stays.
 */
export function placeInDay(
  html: string,
  id: string,
  place: DayPlace,
  states: StateSymbols,
): { ok: true; html: string; unchanged: boolean } | PlaceFailure {
  const problem = placeProblem(id, place);
  if (problem) return { ok: false, reason: 'bad_request', detail: problem };
  const root = parse(html, { comment: true });
  const top = elements(root);
  const li = findItem(root, id);
  if (!li || !isTask(li)) return { ok: false, reason: 'not_found' };
  const nested = li.parentNode?.parentNode;
  if (nested instanceof HTMLElement && nested.tagName === 'LI') return { ok: false, reason: 'bad_request', detail: 'place its parent' };
  if (inProseSection(root, li)) return { ok: false, reason: 'not_live' };
  if (inCriticalAside(li)) return { ok: false, reason: 'bad_request', detail: 'an Important task stays in the Important block' };
  if (isSuggestedName(sectionOf(root, li))) return { ok: false, reason: 'bad_request', detail: 'accept a Suggested item instead' };
  const state = itemState(li, states);
  if (state !== 'open' && state !== 'doing') return { ok: false, reason: 'not_live' };

  const list = li.parentNode as HTMLElement;
  const markup = html.slice(li.range[0], li.range[1]);
  const anchorId = place.before ?? place.after;
  if (anchorId !== undefined) {
    const anchor = findItem(root, anchorId);
    if (!anchor || !isTask(anchor)) return { ok: false, reason: 'not_found', detail: `no task ${anchorId}` };
    const there = dayListOf(root, top, anchor);
    if (!there) return { ok: false, reason: 'bad_request', detail: `${anchorId} is not a top-level task of a time block, the list or On deck` };
    const named = place.block ? BLOCK_NAMES[place.block] : place.onDeck ? ON_DECK : place.onDeck === false ? 'the list' : null;
    const fits = (!place.block || there.block === place.block) && (place.onDeck === undefined || place.onDeck === there.deck);
    if (named && !fits) return { ok: false, reason: 'bad_request', detail: `${anchorId} is not in ${named}` };
    const items = elements(there.list).filter((c) => c.tagName === 'LI');
    if (items[items.indexOf(anchor) + (place.after !== undefined ? 1 : -1)] === li) return { ok: true, html, unchanged: true };
    const lifted = lift(html, root, li);
    const at = findItem(parse(lifted, { comment: true }), anchorId);
    if (!at) return { ok: false, reason: 'not_found', detail: `no task ${anchorId}` };
    return { ok: true, html: apply(lifted, [insertAt(place.after !== undefined ? at.range[1] : at.range[0], markup)]), unchanged: false };
  }

  const firstListUnder = (named: (name: string) => boolean) => {
    const i = top.findIndex((e) => isHeading(e) && named(e.text));
    return i >= 0 ? scanSection(top, i).list : undefined;
  };
  const block = place.block;
  const already = block ? firstListUnder((name) => blockOf(name) === block) === list
    : place.onDeck ? firstListUnder(isOnDeckName) === list
      : !isOnDeckName(sectionOf(root, li));
  if (already) return { ok: true, html, unchanged: true };
  const lifted = lift(html, root, li);
  const out = place.onDeck ? placeTask(lifted, markup, { kind: 'onDeck' }) : placeInMainList(lifted, markup, block);
  return { ok: true, html: out, unchanged: false };
}

/** What is wrong with the shape of a `DayPlace` for the item `id`, or null. */
export function placeProblem(id: string, place: DayPlace): string | null {
  if (place.block !== undefined && !BLOCKS.includes(place.block)) return 'block must be morning, afternoon or evening';
  if ([place.block, place.onDeck, place.before, place.after].every((v) => v === undefined)) return 'give a block, onDeck, before or after';
  if (place.before !== undefined && place.after !== undefined) return 'give before or after, not both';
  if (place.before === id || place.after === id) return 'an item is placed by another item';
  if (place.block !== undefined && place.onDeck === true) return 'a time block is on the list, not On deck';
  return null;
}

/**
 * The list `li` is a top-level item of, when that is a work list (see `workListOf`) or the first
 * list under an On deck heading; `block` is the time block a work list sits under.
 */
function dayListOf(root: HTMLElement, top: HTMLElement[], li: HTMLElement): { list: HTMLElement; deck: boolean; block: Block | null } | null {
  const list = li.parentNode;
  if (!(list instanceof HTMLElement) || inProseSection(root, li)) return null;
  const at = top.indexOf(list);
  const h = top.findLastIndex((e, i) => i < at && isHeading(e));
  const heading = top[h];
  if (at < 0 || !heading) return null;
  if (isOnDeckName(heading.text)) return scanSection(top, h).list === list ? { list, deck: true, block: null } : null;
  return workListOf(top, li) ? { list, deck: false, block: blockOf(heading.text) } : null;
}

/** `html` without the top-level item `li`: its list goes when it was the last item, and an On deck heading when nothing else is under it. */
function lift(html: string, root: HTMLElement, li: HTMLElement): string {
  const list = li.parentNode as HTMLElement;
  const only = elements(list).filter((c) => c.tagName === 'LI').length === 1;
  const heading = only ? loneHeading(html, root, list, isOnDeckName) : null;
  const [start, end] = heading ? [heading.range[0], list.range[1]] : only ? list.range : li.range;
  return apply(html, [{ start, end, text: '' }]);
}

export type RemoveProblem = 'not_found' | 'prose_section' | 'suggested';

/**
 * `html` without the task `id` and its sub-items, whatever its state, for a line written by mistake
 * or twice. An emptied list goes with it, as does an On deck heading or an Important block left
 * with nothing in it. A Suggested item is refused: `takeSuggested` removes it with its dismissal.
 */
export function removeTask(html: string, id: string): { ok: true; html: string; text: string } | { ok: false; reason: RemoveProblem } {
  const root = parse(html, { comment: true });
  const li = findItem(root, id);
  if (!li || !isTask(li)) return { ok: false, reason: 'not_found' };
  if (inProseSection(root, li)) return { ok: false, reason: 'prose_section' };
  if ('li' in suggestedLi(root, id)) return { ok: false, reason: 'suggested' };
  const text = (descriptionOf(li)?.text ?? '').replace(/\s+/g, ' ').trim();
  const list = li.parentNode as HTMLElement;
  const aside = list.parentNode;
  const only = elements(list).filter((c) => c.tagName === 'LI').length === 1;
  if (only && aside instanceof HTMLElement && isCriticalAside(aside) && elements(aside).length === 1) {
    return { ok: true, html: apply(html, [{ start: aside.range[0], end: aside.range[1], text: '' }]), text };
  }
  return { ok: true, html: lift(html, root, li), text };
}

export type StateAction = 'done' | 'start' | 'drop';
export type StateProblem = 'not_found' | 'not_live' | 'already_done' | 'already_doing' | 'already_cancelled';

export interface StateOptions {
  states: StateSymbols;
  /** State ids for Doing and Cancelled; Shawn's are `doing` and `cancelled`. */
  doingId?: string;
  cancelledId?: string;
  /** Required for `drop`: written as a trailing italic. */
  reason?: string;
}

/**
 * Done: checked, no state attribute. Start (Doing): state `doing`, title "Doing".
 * Drop (Cancelled): state `cancelled`, box checked, the reason as a trailing
 * italic; still-live sub-items are cancelled with it. Ticking the last live sub-item of a live parent
 * reports the parent as `parentComplete` and leaves it as it is.
 */
export function setTaskState(
  html: string,
  id: string,
  action: StateAction,
  opts: StateOptions,
): { ok: true; html: string; from: ItemState; parentComplete?: ParentComplete } | { ok: false; reason: StateProblem; from?: ItemState } {
  const root = parse(html, { comment: true });
  const li = findItem(root, id);
  if (!li || !isTask(li)) return { ok: false, reason: 'not_found' };
  if (inProseSection(root, li)) return { ok: false, reason: 'not_live' };
  const from = itemState(li, opts.states);
  const same = { done: 'done', start: 'doing', drop: 'cancelled' }[action] as ItemState;
  if (from === same) return { ok: false, reason: `already_${same}` as StateProblem, from };
  if (from !== 'open' && from !== 'doing') return { ok: false, reason: 'not_live', from };
  if (action === 'start' && from !== 'open') return { ok: false, reason: 'not_live', from };

  const doing = { id: opts.doingId ?? 'doing', title: 'Doing' };
  const cancelled = { id: opts.cancelledId ?? 'cancelled', title: 'Cancelled' };
  const edits: Edit[] = [];
  const touch = (item: HTMLElement) => {
    const hasState = item.getAttribute('data-trilium-task-state') !== undefined;
    if (action === 'done') {
      if (hasState) edits.push(rewriteOpenTag(html, item, { state: null }));
      const box = checkboxEdit(html, item, true);
      if (box) edits.push(box);
    } else if (action === 'start') {
      edits.push(rewriteOpenTag(html, item, { state: doing }));
    } else {
      edits.push(rewriteOpenTag(html, item, { state: cancelled }));
      const box = checkboxEdit(html, item, true);
      if (box) edits.push(box);
    }
  };
  touch(li);
  if (action === 'drop') {
    for (const d of liveDescendants(li, opts.states)) touch(d);
    const span = descriptionOf(li);
    if (span) edits.push(insertAt(spanEnd(html, span), ` <em>${escapeHtml((opts.reason ?? '').trim())}</em>`));
  }
  const parentComplete = action === 'done' ? completedParent(li, opts.states) : undefined;
  return { ok: true, html: apply(html, edits), from, ...(parentComplete && { parentComplete }) };
}

/** The parent a tick of `li` leaves with no live sub-item: its list item id and plain words. */
export interface ParentComplete {
  listItemId: string;
  text: string;
}

function completedParent(li: HTMLElement, states: StateSymbols): ParentComplete | undefined {
  const parent = li.parentNode?.parentNode;
  if (!(parent instanceof HTMLElement) || parent.tagName !== 'LI') return undefined;
  const listItemId = parent.getAttribute('data-list-item-id');
  if (!listItemId || !isLive(parent, states)) return undefined;
  if (liveDescendants(parent, states).some((d) => d !== li)) return undefined;
  const text = (descriptionOf(parent)?.text ?? '').replace(/\s+/g, ' ').trim();
  return { listItemId, text };
}

export type AreaProblem = 'not_found' | 'not_live';

/**
 * The task `id` with the marker of `area` (a 🌱 or 🔋 before its words, none for Foundation) added,
 * replaced or removed, `unchanged` when it carries that one already. Only the text the task starts
 * with is rewritten: links, other markup and sub-items stay as stored.
 */
export function setTaskArea(
  html: string,
  id: string,
  area: Area,
): { ok: true; html: string; unchanged: boolean } | { ok: false; reason: AreaProblem } {
  const root = parse(html, { comment: true });
  const li = findItem(root, id);
  if (!li || !isTask(li)) return { ok: false, reason: 'not_found' };
  if (inProseSection(root, li)) return { ok: false, reason: 'not_live' };
  const span = descriptionOf(li);
  if (!span) return { ok: false, reason: 'not_found' };
  const start = html.indexOf('>', span.range[0] + 5 + span.rawAttrs.length) + 1;
  const end = spanEnd(html, span);
  const inner = html.slice(start, end);
  const run = inner.slice(0, inner.includes('<') ? inner.indexOf('<') : undefined);
  // CKEditor saves some spaces as &nbsp;, which the marker's own space must not follow.
  const spaced = run.replace(/^((?:\s|&nbsp;)*(?:🌱|🔋)\uFE0F?)(?:&nbsp;)+/u, '$1 ').replace(/^(?:&nbsp;)+/, ' ');
  const text = withArea(spaced, area);
  if (text === run) return { ok: true, html, unchanged: true };
  return { ok: true, html: apply(html, [{ start, end: start + run.length, text }]), unchanged: false };
}

export type EstimateProblem = 'not_found' | 'not_live';

/**
 * The task `id` with its `~` estimate set to `minutes`, before any trailing `!` or date token.
 * A parent takes its own estimate, which covers its sub-items; `unchanged` means it has that many already.
 */
export function setTaskEstimate(
  html: string,
  id: string,
  minutes: number,
  states: StateSymbols = new Map(),
): { ok: true; html: string; unchanged: boolean } | { ok: false; reason: EstimateProblem } {
  const root = parse(html, { comment: true });
  const li = findItem(root, id);
  if (!li || !isTask(li)) return { ok: false, reason: 'not_found' };
  if (inProseSection(root, li) || !isLive(li, states)) return { ok: false, reason: 'not_live' };
  const span = descriptionOf(li);
  if (!span) return { ok: false, reason: 'not_found' };
  const start = html.indexOf('>', span.range[0] + 5 + span.rawAttrs.length) + 1;
  // The zone is read on the text without its "scheduled" marks, as the scan reads it; masked to the
  // same length, so a `&nbsp;` before a token reads as the space it is.
  const { bare, original } = descriptionWithoutMarks(html, span, start);
  const masked = bare.replace(/&nbsp;/g, '      ');
  const zone = tokenZoneStartInHtml(masked);
  const found = /~(?:(\d+)h(\d+)m|(\d+)h|(\d+)m)(?=\s|$)/.exec(masked.slice(zone));
  const token = estimateToken(minutes);
  if (!found) {
    const at = start + original(zone);
    return { ok: true, html: apply(html, [{ start: at, end: at, text: ` ${token}` }]), unchanged: false };
  }
  const have = found[1] ? Number(found[1]) * 60 + Number(found[2]) : found[3] ? Number(found[3]) * 60 : Number(found[4]);
  if (have === minutes) return { ok: true, html, unchanged: true };
  const at = start + original(zone + found.index);
  return { ok: true, html: apply(html, [{ start: at, end: at + found[0].length, text: token }]), unchanged: false };
}

/**
 * A description's inner HTML (which starts at `start` in `html`) without its "scheduled" marks and
 * the spaces before each, and `original`, which maps an offset in that text back into the inner HTML.
 */
function descriptionWithoutMarks(html: string, span: HTMLElement, start: number): { bare: string; original: (at: number) => number } {
  const cuts: { at: number; length: number }[] = [];
  const edits: Edit[] = [];
  let removed = 0;
  for (const mark of scheduledMarksOf(span)) {
    const from = mark.start - (/(?:\s|&nbsp;)*$/.exec(html.slice(start, mark.start))?.[0].length ?? 0);
    edits.push({ start: from - start, end: mark.end - start, text: '' });
    cuts.push({ at: from - start - removed, length: mark.end - from });
    removed += mark.end - from;
  }
  const bare = apply(html.slice(start, spanEnd(html, span)), edits);
  const original = (at: number) => at + cuts.filter((cut) => cut.at < at).reduce((sum, cut) => sum + cut.length, 0);
  return { bare, original };
}

function estimateToken(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return hours ? `~${hours}h${rest ? `${rest}m` : ''}` : `~${rest}m`;
}

/** Every task under the Suggested heading that is still open (for same-note duplicate checks). */
export function suggestedItems(html: string): SuggestedItem[] {
  const root = parse(html, { comment: true });
  return root
    .querySelectorAll('li')
    .filter((li) => isTask(li) && !li.getAttribute('data-trilium-task-state') && isSuggestedName(sectionOf(root, li)))
    .filter((li) => !ownChecked(li))
    .map((li) => itemFacts(html, li));
}

const ownChecked = (li: HTMLElement) =>
  elements(li).find((c) => c.tagName === 'LABEL')?.querySelector('input[type=checkbox]')?.hasAttribute('checked') ?? false;
