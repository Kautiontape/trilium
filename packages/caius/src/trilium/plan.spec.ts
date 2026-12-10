import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { acceptTasks, addTasks, dismissTasks, EVENING_REASON, moveTasks, placeTasks, removeTasks, setAreas, setEstimates, setStates } from './plan.js';
import { keyConfig, parseSource, setKeyConfig, taskKeys, textHash } from './keys.js';
import { readPlan } from './plan-read.js';
import { fakeTrilium, li, periodNote, STATES, TEMPLATE, ul } from './helpers.js';

const now = new Date(2026, 9, 26);
let n = 0;
const base = { states: STATES, newId: () => `enew${++n}`, now };
const DAY = '2026-10-26';

const seed = (html: string, extra: Record<string, [ReturnType<typeof periodNote>, string]> = {}) => ({
  d: [periodNote('d', 'dateNote', DAY), html] as [ReturnType<typeof periodNote>, string],
  ...extra,
});
const SITE = 'https://example.atlassian.net/browse/';
beforeEach(() => setKeyConfig({ projects: ['QRS'], browseBase: SITE }));
afterEach(() => setKeyConfig({ projects: [], browseBase: null }));
const puts = (log: string[]) => log.filter((l) => l.startsWith('put') || l.startsWith('label') || l.startsWith('create'));

describe('keys', () => {
  const BASE = 'https://example.atlassian.net/browse/';

  it('finds bare keys only for the given projects, and falls back to a text hash', () => {
    expect(taskKeys('Fix ABC-1 and UTF-8', [], ['ABC'])).toEqual(['ABC-1']);
    expect(taskKeys('Fix ABC-1 and UTF-8', [], [])).toEqual([textHash('Fix ABC-1 and UTF-8')]);
    expect(taskKeys('Fix UTF-8 bug', [], ['ABC'])).toEqual([textHash('Fix UTF-8 bug')]);
    expect(taskKeys('Fix UTF-8 bug', [], [])).toEqual([textHash('Fix UTF-8 bug')]);
    expect(taskKeys('x', [`${BASE}QRS-9/`, 'https://m.example/a#f'], ['ABC'])).toEqual(['QRS-9', `${BASE}QRS-9`, 'https://m.example/a']);
    expect(textHash('Call  the Plumber! ~30m')).toBe(textHash('call the plumber'));
  });
  it('reads the projects from the config when none are passed', () => {
    setKeyConfig({ projects: [], browseBase: null });
    expect(keyConfig()).toEqual({ projects: [], browseBase: null });
    expect(taskKeys('Review ABC-12 feedback', [])).toEqual([textHash('Review ABC-12 feedback')]);
    setKeyConfig({ projects: ['ABC'], browseBase: null });
    expect(taskKeys('Review ABC-12 feedback', [])).toEqual(['ABC-12']);
  });
  it('parses sources', () => {
    expect(parseSource('ABC-1', BASE)).toMatchObject({ url: `${BASE}ABC-1`, label: 'ABC-1', jira: 'ABC-1' });
    expect(parseSource('ABC-1', null)).toEqual({ keys: ['ABC-1'], url: null, label: 'ABC-1', jira: 'ABC-1' });
    expect(parseSource('https://mail.example/t/1')).toMatchObject({ label: 'mail.example', jira: null });
    expect(parseSource('not a source')).toBeNull();
    setKeyConfig({ projects: [], browseBase: BASE });
    expect(parseSource('ABC-1')).toMatchObject({ url: `${BASE}ABC-1`, keys: ['ABC-1', `${BASE}ABC-1`] });
  });
});

describe('addTasks', () => {
  it('writes a source key as text when there is no browse base', async () => {
    setKeyConfig({ projects: [], browseBase: null });
    const f = fakeTrilium(seed('<h3>Work</h3>'));
    const [r] = await addTasks(f.api, [{ date: DAY, section: 'Work', text: 'Review ABC-12', source: 'ABC-12' }, { date: DAY, section: 'Work', text: 'Other <b>', source: 'XYZ-3' }], base);
    expect(r).toMatchObject({ status: 'added', key: 'ABC-12' });
    expect(f.html.d).toContain('Review ABC-12</span>');
    expect(f.html.d).toContain('Other &lt;b&gt; XYZ-3</span>');
    expect(f.html.d).not.toContain('<a ');
  });
  it('adds under a header, writes the source as a link and the estimate last, and guards the write', async () => {
    const f = fakeTrilium(seed('<h3>Work</h3>' + ul(li('e1', 'Existing'))));
    const [r] = await addTasks(f.api, [{ date: DAY, section: 'Work', text: 'Reply to Pat', source: 'QRS-7', est: '30m' }], base);
    expect(r).toMatchObject({ status: 'added', writtenNoteId: 'd', key: 'QRS-7' });
    expect(f.html.d).toContain('Reply to Pat <a href="https://example.atlassian.net/browse/QRS-7">QRS-7</a> ~30m</span>');
    expect(puts(f.log)).toEqual(['put d']);
  });
  it('turns a Jira key already in the text into the link', async () => {
    const f = fakeTrilium(seed('<h3>Work</h3>'));
    await addTasks(f.api, [{ date: DAY, section: 'Work', text: 'Look at QRS-7 today', source: 'QRS-7' }], base);
    expect(f.html.d).toContain('Look at <a href="https://example.atlassian.net/browse/QRS-7">QRS-7</a> today');
  });
  it('puts the source link before tokens already in the text, and the estimate stays last', async () => {
    const f = fakeTrilium(seed('<h3>Work</h3>'));
    await addTasks(f.api, [{ date: DAY, section: 'Work', text: 'Plan it ~45m !!', source: 'https://m.example/x' }, { date: DAY, section: 'Work', text: 'Other !', source: 'QRS-8', est: '20m' }], base);
    expect(f.html.d).toContain('Plan it <a href="https://m.example/x">m.example</a> ~45m !!</span>');
    expect(f.html.d).toContain('Other <a href="https://example.atlassian.net/browse/QRS-8">QRS-8</a> ! ~20m</span>');
  });
  it('is read back with its estimate and importance (tokens trailing after the link)', async () => {
    const f = fakeTrilium(seed('<h3>Work</h3>'));
    await addTasks(f.api, [{ date: DAY, section: 'Work', text: 'Plan it !', source: 'QRS-8', est: '20m' }], base);
    const v = await readPlan(f.api, 'day', DAY, now);
    expect(v.sections[0]!.tasks[0]).toMatchObject({ estMinutes: 20 });
  });
  it('escapes text', async () => {
    const f = fakeTrilium(seed('<h3>Work</h3>'));
    await addTasks(f.api, [{ date: DAY, section: 'Work', text: 'a <b> & c' }], base);
    expect(f.html.d).toContain('a &lt;b&gt; &amp; c');
  });
  it('replaces the template placeholder on an untouched day', async () => {
    const f = fakeTrilium(seed(TEMPLATE));
    await addTasks(f.api, [{ date: DAY, section: 'Morning', text: 'First' }], base);
    expect(f.html.d).not.toContain('[…]');
    expect(f.html.d).toContain('<h3>Morning</h3>');
  });
  it('creates a missing day from the template, then writes into it; a dry run never creates', async () => {
    const dry = fakeTrilium(seed(''));
    const [d] = await addTasks(dry.api, [{ date: '2026-10-27', section: 'Work', text: 'Tomorrow' }], { ...base, dryRun: true });
    expect(d).toMatchObject({ status: 'added', dryRun: true, writtenNoteId: 'NEW-NOTE' });
    expect(puts(dry.log)).toEqual([]);

    const f = fakeTrilium(seed(''));
    const [r] = await addTasks(f.api, [{ date: '2026-10-27', section: 'Work', text: 'Tomorrow' }], base);
    expect(r).toMatchObject({ status: 'added', writtenNoteId: 'new-2026-10-27', detail: 'created the day note' });
    expect(puts(f.log)).toEqual(['create dateNote=2026-10-27', 'put new-2026-10-27']);
    expect(f.html['new-2026-10-27']).not.toContain('[…]');
  });
  it('does not create the day for a duplicate', async () => {
    const f = fakeTrilium(seed('<h3>Work</h3>' + ul(li('e1', 'Do QRS-3'))));
    const [r] = await addTasks(f.api, [{ date: '2026-10-27', section: 'Work', text: 'Again', source: 'QRS-3' }], base);
    expect(r).toMatchObject({ status: 'skipped', reason: 'duplicate' });
    expect(puts(f.log)).toEqual([]);
  });
  it('adds a week and a month note entry, creating them when missing', async () => {
    const f = fakeTrilium(seed(''));
    await addTasks(f.api, [{ week: '2026-W45', critical: true, text: 'Big' }, { month: '2026-11', suggested: true, text: 'Maybe' }], base);
    expect(f.html['new-2026-W45']).toContain('<aside class="admonition important">');
    expect(f.html['new-2026-11']).toContain('<h2>Suggested</h2>');
    expect(puts(f.log)).toEqual(['create weekNote=2026-W45', 'put new-2026-W45', 'create monthNote=2026-11', 'put new-2026-11']);
  });

  describe('dedupe', () => {
    const journal = {
      other: [periodNote('other', 'dateNote', '2026-10-20'), '<h3>Work</h3>' + ul(li('eo1', 'Check <a href="https://example.atlassian.net/browse/QRS-1">QRS-1</a>'), li('eo2', 'Read <a href="https://mail.example/t/9">the thread</a>'), li('eo3', 'Finished QRS-2', { checked: true }), li('eo4', 'Plain words only'))] as [ReturnType<typeof periodNote>, string],
    };
    const run = async (req: Parameters<typeof addTasks>[1][number], more = {}) => {
      const f = fakeTrilium(seed('<h3>Work</h3>', { ...journal, ...more }));
      const [r] = await addTasks(f.api, [req], base);
      return { r, f };
    };
    it('skips a live task elsewhere with the same Jira key', async () => {
      const { r, f } = await run({ date: DAY, section: 'Work', text: 'x', source: 'QRS-1' });
      expect(r).toMatchObject({ status: 'skipped', reason: 'duplicate' });
      expect(puts(f.log)).toEqual([]);
    });
    it('skips the same source URL, ignoring fragments and trailing slashes', async () => {
      expect((await run({ date: DAY, section: 'Work', text: 'x', source: 'https://mail.example/t/9/#frag' })).r).toMatchObject({ reason: 'duplicate' });
    });
    it('skips the same plain text when there is no key', async () => {
      expect((await run({ date: DAY, section: 'Work', text: 'plain  WORDS only ~15m' })).r).toMatchObject({ reason: 'duplicate' });
    });
    it('does not count a finished task', async () => {
      expect((await run({ date: DAY, section: 'Work', text: 'x', source: 'QRS-2' })).r.status).toBe('added');
    });
    it('is idempotent: adding the same source twice writes once', async () => {
      const f = fakeTrilium(seed('<h3>Work</h3>'));
      const reqs = [{ date: DAY, section: 'Work', text: 'A', source: 'QRS-50' }, { date: DAY, section: 'Work', text: 'A again', source: 'QRS-50' }];
      const out = await addTasks(f.api, reqs, base);
      expect(out.map((o) => o.status)).toEqual(['added', 'skipped']);
      expect(puts(f.log)).toEqual(['put d']);
      const second = await addTasks(f.api, [reqs[0]!], base);
      expect(second[0]).toMatchObject({ reason: 'duplicate' });
    });
    it('skips a key already suggested on the same note', async () => {
      const f = fakeTrilium(seed('<h2>Suggested</h2>' + ul(li('es', 'Maybe QRS-60'))));
      expect((await addTasks(f.api, [{ date: DAY, section: 'Work', text: 'x', source: 'QRS-60' }], base))[0]).toMatchObject({ reason: 'duplicate' });
    });
    it('skips a key dismissed on that note, but not on another note', async () => {
      const dismissed = periodNote('d', 'dateNote', DAY, { attributes: [{ type: 'label', name: 'dateNote', value: DAY }, { type: 'label', name: 'caiusDismissed', value: 'QRS-70' }] });
      const f = fakeTrilium({ d: [dismissed, '<h3>Work</h3>'], e: [periodNote('e', 'dateNote', '2026-10-27'), '<h3>Work</h3>'] });
      const [a, b] = await addTasks(f.api, [{ date: DAY, suggested: true, text: 'x', source: 'QRS-70' }, { date: '2026-10-27', suggested: true, text: 'x', source: 'QRS-70' }], base);
      expect(a).toMatchObject({ status: 'skipped', reason: 'dismissed' });
      expect(b.status).toBe('added');
    });
  });

  it('skips when the note changed between the read and the write (edit guard)', async () => {
    const f = fakeTrilium(seed('<h3>Work</h3>'), { onPut: (id) => (f.html[id] += '<p>edited elsewhere</p>') });
    const [r] = await addTasks(f.api, [{ date: DAY, section: 'Work', text: 'X' }], base);
    expect(r).toMatchObject({ status: 'skipped', reason: 'edited' });
    expect(puts(f.log)).toEqual([]);
  });

  it('dry run writes nothing and reports before/after', async () => {
    const f = fakeTrilium(seed('<h3>Work</h3>'));
    const [r] = await addTasks(f.api, [{ date: DAY, section: 'Work', text: 'X' }], { ...base, dryRun: true });
    expect(r).toMatchObject({ status: 'added', dryRun: true });
    expect((r as { changes: { before: string; after: string }[] }).changes[0]!.after).toContain('X');
    expect(puts(f.log)).toEqual([]);
  });

  it('rejects bad requests', async () => {
    const f = fakeTrilium(seed(''));
    const bad = [
      { date: DAY, text: 'x' },
      { date: DAY, section: 'W', critical: true, text: 'x' },
      { section: 'W', text: 'x' },
      { date: 'tomorrow', section: 'W', text: 'x' },
      { date: DAY, section: 'W', text: '  ' },
      { date: DAY, section: 'W', text: 'x', est: 'soon' },
      { date: DAY, section: 'W', text: 'x', source: 'nope' },
    ];
    const out = await addTasks(f.api, bad, base);
    expect(out.every((o) => o.status === 'skipped' && o.reason === 'bad_request')).toBe(true);
  });

  it("rejects a day, week or month that doesn't exist, and creates nothing", async () => {
    const f = fakeTrilium(seed(''));
    const bad = [{ date: '2026-02-30' }, { week: '2025-W53' }, { month: '2026-13' }].map((when) => ({ ...when, section: 'W', text: 'x' }));
    const out = await addTasks(f.api, bad, base);
    expect(out.map((o) => (o.status === 'skipped' ? o.reason : o.status))).toEqual(['bad_request', 'bad_request', 'bad_request']);
    expect(puts(f.log)).toEqual([]);
  });
});

describe('moveTasks', () => {
  const day = '<h2>☑️ Tasks</h2>' + ul(li('e1', 'One'), li('e2', 'Two'), li('e3', 'Three')) + '<h3>Evening</h3>' + ul(li('ev1', 'Laundry')) + '<h2>Suggested</h2>' + ul(li('es1', 'Maybe'));
  const order = (html: string | undefined) => [...(html ?? '').matchAll(/data-list-item-id="(\w+)"/g)].map((m) => m[1]);

  it('puts an item of his main list first, before or after another one, in the order named', async () => {
    const f = fakeTrilium(seed(day));
    const out = await moveTasks(f.api, [{ noteId: 'd', listItemId: 'e3', first: true }, { noteId: 'd', listItemId: 'e1', after: 'e2' }], base);
    expect(out.map((r) => r.status)).toEqual(['moved', 'moved']);
    expect(order(f.html.d)).toEqual(['e3', 'e2', 'e1', 'ev1', 'es1']);
    await moveTasks(f.api, [{ noteId: 'd', listItemId: 'e1', before: 'e3' }], base);
    expect(order(f.html.d)).toEqual(['e1', 'e3', 'e2', 'ev1', 'es1']);
  });
  it('is unchanged when the item is already there, and skips an item or an anchor outside his main list', async () => {
    const f = fakeTrilium(seed(day));
    const out = await moveTasks(f.api, [
      { noteId: 'd', listItemId: 'e1', first: true },
      { noteId: 'd', listItemId: 'ev1', before: 'e1' },
      { noteId: 'd', listItemId: 'e2', before: 'es1' },
      { noteId: 'd', listItemId: 'e2', after: 'e2' },
      { noteId: 'd', listItemId: 'e2' },
    ], base);
    expect(out.map((r) => [r.status, 'reason' in r ? r.reason : undefined])).toEqual([
      ['unchanged', undefined], ['skipped', 'not_in_main_list'], ['skipped', 'not_in_main_list'], ['skipped', 'bad_request'], ['skipped', 'bad_request'],
    ]);
    expect(f.html.d).toBe(day);
  });
});

describe('acceptTasks', () => {
  const html = '<h3>Work</h3>' + ul(li('e1', 'One'), li('e2', 'Two')) + '<h2>Suggested</h2>' + ul(li('es1', 'Maybe A'), li('es2', 'Maybe B'));

  it('moves a Suggested item to the end of a section, or to a position, or into critical', async () => {
    const f = fakeTrilium(seed(html));
    await acceptTasks(f.api, [{ noteId: 'd', listItemId: 'es1', section: 'Work' }, { noteId: 'd', listItemId: 'es2', section: 'Work', position: 1 }], base);
    const order = [...f.html.d!.matchAll(/data-list-item-id="(\w+)"/g)].map((m) => m[1]);
    expect(order).toEqual(['es2', 'e1', 'e2', 'es1']);
    // The last accept empties Suggested, so its heading goes too.
    expect(f.html.d).not.toContain('Suggested');
    const g = fakeTrilium(seed(html));
    await acceptTasks(g.api, [{ noteId: 'd', listItemId: 'es1', critical: true }], base);
    expect(g.html.d!.startsWith('<aside class="admonition important">')).toBe(true);
    expect(g.html.d).toContain('Maybe A');
  });
  it('without a section, appends to his main list in the order named, and adds no heading', async () => {
    const day = '<h3>Meetings</h3><ul><li>10:00 Standup</li></ul><h2>☑️ Tasks</h2>' + ul(li('e1', 'One'), li('e2', 'Two')) + '<h2>Suggested</h2>' + ul(li('es1', 'Maybe A'), li('es2', 'Maybe B'));
    const f = fakeTrilium(seed(day));
    const out = await acceptTasks(f.api, [{ noteId: 'd', listItemId: 'es2' }, { noteId: 'd', listItemId: 'es1' }], base);
    expect(out.map((r) => r.status)).toEqual(['accepted', 'accepted']);
    expect([...f.html.d!.matchAll(/data-list-item-id="(\w+)"/g)].map((m) => m[1])).toEqual(['e1', 'e2', 'es2', 'es1']);
    expect(f.html.d?.match(/<h\d>[^<]*/g)).toEqual(['<h3>Meetings', '<h2>☑️ Tasks']);
  });
  it('without a section, skips an Evening list and goes straight under the Tasks heading, creating its list', async () => {
    const day = '<h2>☑️ Tasks</h2><h3>Evening</h3>' + ul(li('ev1', 'Laundry')) + '<h2>Suggested</h2>' + ul(li('es9', 'Get QRS-9 Fix it done: because x (~45m)'));
    const f = fakeTrilium(seed(day));
    expect((await acceptTasks(f.api, [{ noteId: 'd', listItemId: 'es9' }], base))[0]).toMatchObject({ status: 'accepted' });
    expect(f.html.d!.startsWith('<h2>☑️ Tasks</h2><ul class="todo-list"><li data-list-item-id="es9">')).toBe(true);
    const plan = await readPlan(f.api, 'day', DAY, now);
    expect(plan.sections.map((s) => [s.name, s.tasks.map((t) => t.text)])).toEqual([['☑️ Tasks', ['QRS-9 Fix it']], ['Evening', ['Laundry']]]);
  });
  it('without a section, puts an evening suggestion under the evening heading, made above Suggested when there is none', async () => {
    const line = `Something away from screens, a chore or a Recharge item: because ${EVENING_REASON} (~45m)`;
    const day = '<h2>☑️ Tasks</h2>' + ul(li('e1', 'One')) + '<h3>Recharge</h3>' + ul(li('ev1', 'Read')) + '<h2>Suggested</h2>' + ul(li('es1', line));
    const f = fakeTrilium(seed(day));
    expect((await acceptTasks(f.api, [{ noteId: 'd', listItemId: 'es1' }], base))[0]).toMatchObject({ status: 'accepted' });
    const plan = await readPlan(f.api, 'day', DAY, now);
    expect(plan.sections.map((s) => [s.name, s.tasks.map((t) => [t.text, t.estMinutes])])).toEqual([
      ['☑️ Tasks', [['One', null]]], ['Recharge', [['Read', null], ['Something away from screens, a chore or a Recharge item', 45]]],
    ]);
    expect(plan.capacity.totalMinutes).toBe(30);
    const g = fakeTrilium(seed('<h2>☑️ Tasks</h2>' + ul(li('e1', 'One')) + '<h2>Suggested</h2>' + ul(li('es1', line), li('es2', 'Maybe B'))));
    await acceptTasks(g.api, [{ noteId: 'd', listItemId: 'es1' }], base);
    expect(g.html.d).toMatch(/<h2>☑️ Tasks<\/h2><ul[^>]*><li data-list-item-id="e1">.*<h\d>Evening<\/h\d><ul[^>]*><li data-list-item-id="es1">.*<h2>Suggested<\/h2>/s);
  });
  it('turns an accepted suggestion into a plain task: its key link and title, then its estimate as a token', async () => {
    const link = '<a href="https://example.atlassian.net/browse/QRS-111">QRS-111</a>';
    const day = '<h2>☑️ Tasks</h2>' + ul(li('e1', 'One')) + '<h2>Suggested</h2>' + ul(
      li('es1', `Get ${link} Check the invoice export in QA done: because sitting in QA Testing for 3 days (~45m)`),
      li('es2', 'Get Book the venue done: because the quote expires Friday (~15m)'),
    );
    const f = fakeTrilium(seed(day));
    await acceptTasks(f.api, [{ noteId: 'd', listItemId: 'es1' }, { noteId: 'd', listItemId: 'es2' }], base);
    expect(f.html.d).toContain(`<span class="todo-list__label__description">${link} Check the invoice export in QA ~45m</span>`);
    expect(f.html.d).toContain('<span class="todo-list__label__description">Book the venue ~15m</span>');
    const plan = await readPlan(f.api, 'day', DAY, now);
    expect(plan.sections[0]!.tasks.map((t) => [t.text, t.estMinutes])).toEqual([
      ['One', null],
      [`[QRS-111](https://example.atlassian.net/browse/QRS-111) Check the invoice export in QA`, 45],
      ['Book the venue', 15],
    ]);
  });
  it("turns an accepted ask into a plain task: 'Answer X's question on KEY: because Y (~15m)' keeps its words and its estimate as a token", async () => {
    const link = '<a href="https://example.atlassian.net/browse/QRS-105">QRS-105</a>';
    const day = '<h2>☑️ Tasks</h2>' + ul(li('e1', 'One')) + '<h2>Suggested</h2>' + ul(
      li('es1', `Answer Jordan Placeholder's question on ${link}: because Jordan Placeholder asked on Sunday (~15m)`),
    );
    const f = fakeTrilium(seed(day));
    await acceptTasks(f.api, [{ noteId: 'd', listItemId: 'es1' }], base);
    expect(f.html.d).toContain(`<span class="todo-list__label__description">Answer Jordan Placeholder's question on ${link} ~15m</span>`);
    const plan = await readPlan(f.api, 'day', DAY, now);
    expect(plan.sections[0]?.tasks.map((t) => t.estMinutes)).toEqual([null, 15]);
  });
  it('unwraps a suggestion that CKEditor saved with non-breaking spaces', async () => {
    const link = '<a href="https://example.atlassian.net/browse/QRS-2">QRS-2</a>';
    const day = '<h2>☑️ Tasks</h2>' + ul(li('e1', 'One')) + '<h2>Suggested</h2>' + ul(
      li('es1', `Get&nbsp;${link} Fix done:&nbsp;because it waits (~30m)`),
      li('es2', 'Get Book the venue done: because it waits (~15m)&nbsp;'),
    );
    const f = fakeTrilium(seed(day));
    await acceptTasks(f.api, [{ noteId: 'd', listItemId: 'es1' }, { noteId: 'd', listItemId: 'es2' }], base);
    expect(f.html.d).toContain(`<span class="todo-list__label__description">${link} Fix ~30m</span>`);
    expect(f.html.d).toContain('<span class="todo-list__label__description">Book the venue ~15m</span>');
  });
  it('keeps Suggested last when accepting into a new section', async () => {
    const f = fakeTrilium(seed(html));
    await acceptTasks(f.api, [{ noteId: 'd', listItemId: 'es1', section: 'Home' }], base);
    expect(f.html.d!.indexOf('<h3>Home</h3>')).toBeLessThan(f.html.d!.indexOf('<h2>Suggested</h2>'));
  });
  it('refuses an item that is not under Suggested, and is idempotent', async () => {
    const f = fakeTrilium(seed(html));
    expect((await acceptTasks(f.api, [{ noteId: 'd', listItemId: 'e1', section: 'Work' }], base))[0]).toMatchObject({ reason: 'not_suggested' });
    await acceptTasks(f.api, [{ noteId: 'd', listItemId: 'es1', section: 'Work' }], base);
    expect((await acceptTasks(f.api, [{ noteId: 'd', listItemId: 'es1', section: 'Work' }], base))[0]).toMatchObject({ status: 'skipped', reason: 'not_suggested' });
    expect(puts(f.log)).toEqual(['put d']);
  });
  it('dry run and guard', async () => {
    const f = fakeTrilium(seed(html));
    const [r] = await acceptTasks(f.api, [{ noteId: 'd', listItemId: 'es1', section: 'Work' }], { ...base, dryRun: true });
    expect(r.status).toBe('accepted');
    expect(puts(f.log)).toEqual([]);
    const put = f.api.putContent;
    f.api.putContent = async (id, body, expected) => { f.html.d += '<p>x</p>'; return put(id, body, expected); };
    expect((await acceptTasks(f.api, [{ noteId: 'd', listItemId: 'es1', section: 'Work' }], base))[0]).toMatchObject({ reason: 'edited' });
  });
  it('rejects bad requests', async () => {
    const f = fakeTrilium(seed(html));
    const out = await acceptTasks(f.api, [{ noteId: 'd', listItemId: 'es1', section: 'W', critical: true }, { noteId: 'd', listItemId: 'es1', section: 'W', position: 0 }, { noteId: '', listItemId: 'x', critical: true }], base);
    expect(out.every((o) => o.status === 'skipped' && o.reason === 'bad_request')).toBe(true);
  });
});

describe('dismissTasks', () => {
  const html = '<h3>Work</h3>' + ul(li('e1', 'One')) + '<h2>Suggested</h2>' + ul(li('es1', 'Look at <a href="https://example.atlassian.net/browse/QRS-9">QRS-9</a>'), li('es2', 'No key here'));

  it('removes the item and labels the note with its source key; text-only items use a hash', async () => {
    const f = fakeTrilium(seed(html));
    const out = await dismissTasks(f.api, [{ noteId: 'd', listItemId: 'es1' }, { noteId: 'd', listItemId: 'es2' }], base);
    expect(out.map((o) => o.status)).toEqual(['dismissed', 'dismissed']);
    expect(f.log).toEqual(['label d caiusDismissed=QRS-9', 'put d', `label d caiusDismissed=${textHash('No key here')}`, 'put d']);
    expect(f.html.d).not.toContain('QRS-9');
  });
  it('then add refuses that key on the same note', async () => {
    const f = fakeTrilium(seed(html));
    await dismissTasks(f.api, [{ noteId: 'd', listItemId: 'es1' }], base);
    const [r] = await addTasks(f.api, [{ date: DAY, suggested: true, text: 'again', source: 'QRS-9' }], base);
    expect(r).toMatchObject({ status: 'skipped', reason: 'dismissed' });
  });
  it('refuses anything not under Suggested, and a second run does nothing', async () => {
    const f = fakeTrilium(seed(html));
    expect((await dismissTasks(f.api, [{ noteId: 'd', listItemId: 'e1' }], base))[0]).toMatchObject({ reason: 'not_suggested' });
    await dismissTasks(f.api, [{ noteId: 'd', listItemId: 'es1' }], base);
    expect((await dismissTasks(f.api, [{ noteId: 'd', listItemId: 'es1' }], base))[0]).toMatchObject({ status: 'skipped' });
    expect(f.log.filter((l) => l.startsWith('label'))).toHaveLength(1);
  });
  it('dry run writes no label and no content; guard drops a changed note', async () => {
    const f = fakeTrilium(seed(html));
    const [r] = await dismissTasks(f.api, [{ noteId: 'd', listItemId: 'es1' }], { ...base, dryRun: true });
    expect(r).toMatchObject({ status: 'dismissed', dryRun: true, key: 'QRS-9' });
    expect(f.log).toEqual([]);
    const content = f.api.content;
    let reads = 0;
    f.api.content = async (id) => { if (++reads === 2) f.html.d += '<p>x</p>'; return content(id); };
    expect((await dismissTasks(f.api, [{ noteId: 'd', listItemId: 'es1' }], base))[0]).toMatchObject({ reason: 'edited' });
    expect(f.log).toEqual([]);
  });
  it('reports a note edited after the label went on, and keeps the edit', async () => {
    const f = fakeTrilium(seed(html), { onPut: (id) => (f.html[id] += '<p>x</p>') });
    const [r] = await dismissTasks(f.api, [{ noteId: 'd', listItemId: 'es1' }], base);
    expect(r).toMatchObject({ status: 'skipped', reason: 'edited', detail: expect.stringContaining('re-run') });
    expect(f.log).toEqual(['label d caiusDismissed=QRS-9']);
    expect(f.html.d).toContain('<p>x</p>');
  });
});

describe('removeTasks', () => {
  const html = '<h3>Work</h3>' + ul(li('e1', 'One'), li('e2', 'One', { state: 'cancelled', checked: true })) + '<h2>Suggested</h2>' + ul(li('es1', 'Maybe'));

  it('removes the line, reports its words, and a second run finds nothing', async () => {
    const f = fakeTrilium(seed(html));
    expect((await removeTasks(f.api, [{ noteId: 'd', listItemId: 'e2' }], base))[0]).toMatchObject({ status: 'removed', detail: 'One' });
    expect(f.log).toEqual(['put d']);
    expect(f.html.d).toBe('<h3>Work</h3>' + ul(li('e1', 'One')) + '<h2>Suggested</h2>' + ul(li('es1', 'Maybe')));
    expect((await removeTasks(f.api, [{ noteId: 'd', listItemId: 'e2' }], base))[0]).toMatchObject({ status: 'skipped', reason: 'not_found' });
  });
  it('refuses a Suggested item, writes nothing on a dry run, and drops a write to a changed note', async () => {
    const f = fakeTrilium(seed(html));
    expect((await removeTasks(f.api, [{ noteId: 'd', listItemId: 'es1' }], base))[0]).toMatchObject({ status: 'skipped', reason: 'suggested' });
    expect((await removeTasks(f.api, [{ noteId: 'd', listItemId: 'e1' }], { ...base, dryRun: true }))[0]).toMatchObject({ status: 'removed', dryRun: true });
    expect(f.log).toEqual([]);
    const content = f.api.content;
    f.api.content = async (id) => {
      const read = await content(id);
      f.html.d += '<p>x</p>';
      return read;
    };
    expect((await removeTasks(f.api, [{ noteId: 'd', listItemId: 'e1' }], base))[0]).toMatchObject({ status: 'skipped', reason: 'edited' });
    expect(f.log).toEqual([]);
  });
});

describe('done, start, drop', () => {
  const html = '<h3>Work</h3>' + ul(li('e1', 'One'), li('e2', 'Two'), li('e3', 'Three'));

  it('sets the three states and writes once each', async () => {
    const f = fakeTrilium(seed(html));
    await setStates(f.api, 'done', [{ noteId: 'd', listItemId: 'e1' }], base);
    await setStates(f.api, 'start', [{ noteId: 'd', listItemId: 'e2' }], base);
    const [r] = await setStates(f.api, 'drop', [{ noteId: 'd', listItemId: 'e3', reason: 'not needed' }], base);
    expect(r).toMatchObject({ status: 'updated', state: 'cancelled' });
    expect(f.html.d).toContain('<input type="checkbox" checked="checked" disabled="disabled"><span class="todo-list__label__description">One');
    expect(f.html.d).toContain('data-list-item-id="e2" data-trilium-task-state="doing" title="Doing"');
    expect(f.html.d).toContain('Three <em>not needed</em>');
    expect(puts(f.log)).toEqual(['put d', 'put d', 'put d']);
  });
  it('is idempotent', async () => {
    const f = fakeTrilium(seed(html));
    await setStates(f.api, 'done', [{ noteId: 'd', listItemId: 'e1' }], base);
    expect((await setStates(f.api, 'done', [{ noteId: 'd', listItemId: 'e1' }], base))[0]).toMatchObject({ reason: 'already_done' });
    expect(puts(f.log)).toEqual(['put d']);
  });
  it('passes on the parent a last sub-item completes, on a dry run too', async () => {
    const nested = '<h3>Work</h3>' + ul(li('ep', 'Fix the bug', { sub: ul(li('ka', 'Kid one', { checked: true }), li('kb', 'Kid two')) }));
    const expected = { parentComplete: { noteId: 'd', listItemId: 'ep', text: 'Fix the bug' } };
    const f = fakeTrilium(seed(nested));
    expect((await setStates(f.api, 'done', [{ noteId: 'd', listItemId: 'kb' }], base))[0]).toMatchObject({ status: 'updated', ...expected });
    const g = fakeTrilium(seed(nested));
    expect((await setStates(g.api, 'done', [{ noteId: 'd', listItemId: 'kb' }], { ...base, dryRun: true }))[0]).toMatchObject({ dryRun: true, ...expected });
    const h = fakeTrilium(seed('<h3>Work</h3>' + ul(li('ep', 'Fix the bug', { sub: ul(li('ka', 'Kid one'), li('kb', 'Kid two')) }))));
    expect((await setStates(h.api, 'done', [{ noteId: 'd', listItemId: 'ka' }], base))[0]).not.toHaveProperty('parentComplete');
  });
  it('reads the real state ids from the symbols', async () => {
    const f = fakeTrilium(seed(html));
    await setStates(f.api, 'start', [{ noteId: 'd', listItemId: 'e1' }], { ...base, states: new Map([['my-doing', '/']]) });
    expect(f.html.d).toContain('data-trilium-task-state="my-doing"');
  });
  it('drop needs a reason; dry run writes nothing; the guard drops a changed note', async () => {
    const f = fakeTrilium(seed(html));
    expect((await setStates(f.api, 'drop', [{ noteId: 'd', listItemId: 'e1' }], base))[0]).toMatchObject({ reason: 'bad_request' });
    const [r] = await setStates(f.api, 'done', [{ noteId: 'd', listItemId: 'e1' }], { ...base, dryRun: true });
    expect(r).toMatchObject({ status: 'updated', dryRun: true });
    expect(puts(f.log)).toEqual([]);
    const put = f.api.putContent;
    f.api.putContent = async (id, body, expected) => { f.html.d += '<p>x</p>'; return put(id, body, expected); };
    expect((await setStates(f.api, 'done', [{ noteId: 'd', listItemId: 'e1' }], base))[0]).toMatchObject({ reason: 'edited' });
  });
  it('reports a failed put without stopping the batch', async () => {
    const f = fakeTrilium(seed(html), { failPut: 'd' });
    const out = await setStates(f.api, 'done', [{ noteId: 'd', listItemId: 'e1' }, { noteId: 'd', listItemId: 'zz' }], base);
    expect(out.map((o) => o.status)).toEqual(['failed', 'skipped']);
  });
});

describe('setAreas', () => {
  const html = '<h3>Work</h3>' + ul(li('e1', 'One'), li('e2', '🌱 Two'), li('e3', 'Three'));
  const text = (id: string, doc: string | undefined) => new RegExp(`data-list-item-id="${id}".*?description">([^<]*)<`).exec(doc ?? '')?.[1];

  it('sets the markers of one note in a single write', async () => {
    const f = fakeTrilium(seed(html));
    const out = await setAreas(f.api, [
      { noteId: 'd', listItemId: 'e1', area: 'recharge' },
      { noteId: 'd', listItemId: 'e2', area: 'foundation' },
      { noteId: 'd', listItemId: 'e3', area: 'foundation' },
    ], base);
    expect(out.map((r) => r.status)).toEqual(['updated', 'updated', 'unchanged']);
    expect([text('e1', f.html.d), text('e2', f.html.d), text('e3', f.html.d)]).toEqual(['🔋 One', 'Two', 'Three']);
    expect(puts(f.log)).toEqual(['put d']);
  });
  it('writes nothing when every task already has its area', async () => {
    const f = fakeTrilium(seed(html));
    const out = await setAreas(f.api, [{ noteId: 'd', listItemId: 'e2', area: 'growth' }], base);
    expect(out[0]).toMatchObject({ status: 'unchanged' });
    expect(puts(f.log)).toEqual([]);
  });
  it('skips what it cannot find, and rejects a bad request, keeping the order', async () => {
    const f = fakeTrilium(seed(html));
    const out = await setAreas(f.api, [
      { noteId: 'd', listItemId: 'zz', area: 'growth' },
      { noteId: 'd', listItemId: 'e1', area: 'nope' as never },
      { noteId: 'd', listItemId: 'e1', area: 'growth' },
    ], base);
    expect(out.map((r) => [r.status, 'reason' in r ? r.reason : undefined])).toEqual([['skipped', 'not_found'], ['skipped', 'bad_request'], ['updated', undefined]]);
  });
  it('dry run writes nothing; the guard drops a changed note; a failed put is reported', async () => {
    const f = fakeTrilium(seed(html));
    const [r] = await setAreas(f.api, [{ noteId: 'd', listItemId: 'e1', area: 'growth' }], { ...base, dryRun: true });
    expect(r).toMatchObject({ status: 'updated', dryRun: true });
    expect(puts(f.log)).toEqual([]);
    const put = f.api.putContent;
    f.api.putContent = async (id, body, expected) => { f.html.d += '<p>x</p>'; return put(id, body, expected); };
    expect((await setAreas(f.api, [{ noteId: 'd', listItemId: 'e1', area: 'growth' }], base))[0]).toMatchObject({ reason: 'edited' });
    const g = fakeTrilium(seed(html), { failPut: 'd' });
    expect((await setAreas(g.api, [{ noteId: 'd', listItemId: 'e1', area: 'growth' }], base))[0].status).toBe('failed');
  });
});

describe('setEstimates', () => {
  const html = '<h2>☑️ Tasks</h2>' + ul(
    li('e1', 'One ~30m'),
    li('e2', 'Two <em>from <a href="#root/srcnote">Mon 26 Oct</a></em> !'),
    li('e3', 'Three', { sub: ul(li('e3a', 'Part')) }),
  );
  const estimate = async (f: ReturnType<typeof fakeTrilium>, text: string) => {
    const plan = await readPlan(f.api, 'day', DAY, now);
    return plan.sections.flatMap((s) => s.tasks).find((t) => t.text.startsWith(text))?.estMinutes;
  };

  it('sets the estimates of one note in a single write, and the day load follows', async () => {
    const f = fakeTrilium(seed(html));
    const before = (await readPlan(f.api, 'day', DAY, now)).capacity.areas.foundation.minutes;
    const out = await setEstimates(f.api, [
      { noteId: 'd', listItemId: 'e1', minutes: 90 },
      { noteId: 'd', listItemId: 'e2', minutes: 45 },
      { noteId: 'd', listItemId: 'e1', minutes: 90 },
    ], base);
    expect(out.map((r) => r.status)).toEqual(['updated', 'updated', 'unchanged']);
    expect(puts(f.log)).toEqual(['put d']);
    expect(await estimate(f, 'One')).toBe(90);
    expect(await estimate(f, 'Two')).toBe(45);
    const plan = await readPlan(f.api, 'day', DAY, now);
    expect(plan.sections.flatMap((s) => s.tasks).find((t) => t.text.startsWith('Two'))?.text).toBe('Two _from [Mon 26 Oct](#root/srcnote)_');
    expect(plan.capacity.areas.foundation.minutes).toBe(before + 60 + 15);
  });
  it('writes a parent\'s estimate, skips an unknown item and a bad request, keeping the order', async () => {
    const f = fakeTrilium(seed(html));
    const out = await setEstimates(f.api, [
      { noteId: 'd', listItemId: 'e3', minutes: 30 },
      { noteId: 'd', listItemId: 'zz', minutes: 30 },
      { noteId: 'd', listItemId: 'e1', minutes: 4 },
      { noteId: 'd', listItemId: 'e1', minutes: 601 },
      { noteId: 'd', listItemId: 'e1', minutes: 7.5 },
      { noteId: 'd', listItemId: 'e1', minutes: 15 },
    ], base);
    expect(out.map((r) => [r.status, 'reason' in r ? r.reason : undefined])).toEqual([
      ['updated', undefined], ['skipped', 'not_found'], ['skipped', 'bad_request'], ['skipped', 'bad_request'], ['skipped', 'bad_request'], ['updated', undefined],
    ]);
    expect(f.html.d).toContain('Three ~30m');
  });
  it('dry run writes nothing; the guard drops a changed note; a failed put is reported', async () => {
    const f = fakeTrilium(seed(html));
    const [r] = await setEstimates(f.api, [{ noteId: 'd', listItemId: 'e1', minutes: 15 }], { ...base, dryRun: true });
    expect(r).toMatchObject({ status: 'updated', dryRun: true });
    expect(puts(f.log)).toEqual([]);
    const put = f.api.putContent;
    f.api.putContent = async (id, body, expected) => { f.html.d += '<p>x</p>'; return put(id, body, expected); };
    expect((await setEstimates(f.api, [{ noteId: 'd', listItemId: 'e1', minutes: 15 }], base))[0]).toMatchObject({ reason: 'edited', detail: 'note changed meanwhile; nothing written' });
    const g = fakeTrilium(seed(html), { failPut: 'd' });
    expect((await setEstimates(g.api, [{ noteId: 'd', listItemId: 'e1', minutes: 15 }], base))[0].status).toBe('failed');
  });
});

describe('placeTasks', () => {
  const html = '<h2>☑️ Tasks</h2><h3>Morning</h3>' + ul(li('m1', 'One'), li('m2', 'Two', { sub: ul(li('m2a', 'Part')) })) + '<h3>Afternoon</h3>' + ul(li('a1', 'Three'))
    + '<h3>On deck</h3>' + ul(li('d1', 'Four'));
  const order = (doc: string | undefined) => [...(doc ?? '').matchAll(/data-list-item-id="(\w+)"/g)].map((m) => m[1]);

  it('places the items of one note in order, in a single write', async () => {
    const f = fakeTrilium(seed(html));
    const out = await placeTasks(f.api, [
      { noteId: 'd', listItemId: 'm2', block: 'afternoon' },
      { noteId: 'd', listItemId: 'd1', before: 'm2' },
      { noteId: 'd', listItemId: 'a1', block: 'afternoon' },
    ], base);
    expect(out.map((r) => r.status)).toEqual(['moved', 'moved', 'unchanged']);
    expect(order(f.html.d)).toEqual(['m1', 'a1', 'd1', 'm2', 'm2a']);
    expect(f.html.d).not.toContain('On deck');
    expect(puts(f.log)).toEqual(['put d']);
  });
  it('skips what it cannot place and rejects a bad request, keeping the order and writing nothing', async () => {
    const f = fakeTrilium(seed(html));
    const out = await placeTasks(f.api, [
      { noteId: 'd', listItemId: 'zz', block: 'morning' },
      { noteId: 'd', listItemId: 'm1' },
      { noteId: 'd', listItemId: 'm1', before: 'm2', after: 'm2' },
      { noteId: 'd', listItemId: 'm1', after: 'm1' },
      { noteId: 'd', listItemId: 'm1', block: 'noon' as never },
      { noteId: 'd', listItemId: 'm2a', block: 'afternoon' },
      { noteId: 'd', listItemId: 'm1', block: 'morning' },
    ], base);
    expect(out.map((r) => [r.listItemId, r.status, 'reason' in r ? r.reason : undefined])).toEqual([
      ['zz', 'skipped', 'not_found'], ['m1', 'skipped', 'bad_request'], ['m1', 'skipped', 'bad_request'], ['m1', 'skipped', 'bad_request'],
      ['m1', 'skipped', 'bad_request'], ['m2a', 'skipped', 'bad_request'], ['m1', 'unchanged', undefined],
    ]);
    expect(out[5]).toMatchObject({ detail: 'place its parent' });
    expect(puts(f.log)).toEqual([]);
  });
  it('dry run writes nothing; a note changed meanwhile is edited and nothing is written; a failed put is reported', async () => {
    const f = fakeTrilium(seed(html));
    const dry = await placeTasks(f.api, [{ noteId: 'd', listItemId: 'm1', onDeck: true }, { noteId: 'd', listItemId: 'a1', block: 'evening' }], { ...base, dryRun: true });
    expect(dry.map((r) => [r.status, 'dryRun' in r && r.dryRun])).toEqual([['moved', true], ['moved', true]]);
    expect(dry[0]).toMatchObject({ changes: [{ noteId: 'd', role: 'target', before: html }] });
    expect(order((dry[0] as { changes: { after: string }[] }).changes[0]?.after)).toEqual(['m2', 'm2a', 'a1', 'd1', 'm1']);
    expect(puts(f.log)).toEqual([]);

    const put = f.api.putContent;
    f.api.putContent = async (id, body, expected) => { f.html.d += '<p>x</p>'; return put(id, body, expected); };
    const raced = await placeTasks(f.api, [{ noteId: 'd', listItemId: 'm1', onDeck: true }, { noteId: 'd', listItemId: 'a1', block: 'evening' }], base);
    expect(raced.map((r) => 'reason' in r && r.reason)).toEqual(['edited', 'edited']);
    expect(raced[0]).toMatchObject({ detail: 'note changed meanwhile; nothing written' });
    expect(puts(f.log)).toEqual([]);
    expect(f.html.d).toBe(html + '<p>x</p>');

    const g = fakeTrilium(seed(html), { failPut: 'd' });
    expect((await placeTasks(g.api, [{ noteId: 'd', listItemId: 'm1', onDeck: true }], base))[0]?.status).toBe('failed');
  });
});

describe('nesting writes', () => {
  const day = '<h3>Work</h3>' + ul(li('p1', 'Standup'), li('p2', 'Write', { sub: ul(li('p2a', 'Part')) }), li('p3', 'Ship'));
  const nextDay = '<h3>Work</h3>' + ul(li('q1', 'Elsewhere'));
  const other = { n: [periodNote('n', 'dateNote', '2026-10-27'), nextDay] as [ReturnType<typeof periodNote>, string] };
  const order = (doc: string | undefined) => [...(doc ?? '').matchAll(/data-list-item-id="(\w+)"/g)].map((m) => m[1]);
  const parentOf = (doc: string | undefined, id: string) => new RegExp(`data-list-item-id="(\\w+)"[^]*?<ul[^>]*>(?:(?!</ul>)[^])*data-list-item-id="${id}"`).exec(doc ?? '')?.[1];

  it('adds a task as the last sub-item of an id, and a re-run is a duplicate', async () => {
    const f = fakeTrilium(seed(day, other));
    const [r] = await addTasks(f.api, [{ date: DAY, under: 'p2', text: 'Review ABC-9', source: 'ABC-9' }], base);
    expect(r).toMatchObject({ status: 'added', writtenNoteId: 'd' });
    expect(r.status).toBe('added');
    expect(order(f.html.d)).toEqual(['p1', 'p2', 'p2a', 'listItemId' in r ? r.listItemId : undefined, 'p3']);
    expect(f.html.d).toMatch(/p2a[^]*Review[^]*<\/ul><\/li>/);
    const [again] = await addTasks(f.api, [{ date: DAY, under: 'p2', text: 'Review ABC-9', source: 'ABC-9' }], base);
    expect(again).toMatchObject({ status: 'skipped', reason: 'duplicate' });
  });
  it('refuses an id of another note, an unknown id, a missing note and a bad shape', async () => {
    const f = fakeTrilium(seed(day, other));
    const out = await addTasks(f.api, [
      { date: DAY, under: 'q1', text: 'A' },
      { date: DAY, under: 'zz', text: 'B' },
      { date: '2026-10-28', under: 'q1', text: 'C' },
      { date: '2026-10-28', under: 'zz', text: 'D' },
      { date: DAY, under: 'p2', suggested: true, text: 'E' },
      { date: DAY, under: 'p2a', text: 'F' },
    ], base);
    expect(out.map((r) => 'reason' in r && r.reason)).toEqual(['other_note', 'not_found', 'other_note', 'not_found', 'bad_request', 'too_deep']);
    expect(out[0]).toMatchObject({ detail: expect.stringContaining('2026-10-27') });
    expect(out[0]).toMatchObject({ detail: expect.stringContaining('forward') });
    expect(puts(f.log)).toEqual([]);
  });
  it('places an item under an id, and a re-run is unchanged', async () => {
    const f = fakeTrilium(seed(day, other));
    const [r] = await placeTasks(f.api, [{ noteId: 'd', listItemId: 'p3', under: 'p1' }], base);
    expect(r).toMatchObject({ status: 'moved', parentListItemId: 'p1' });
    expect(order(f.html.d)).toEqual(['p1', 'p3', 'p2', 'p2a']);
    const [again] = await placeTasks(f.api, [{ noteId: 'd', listItemId: 'p3', under: 'p1' }], base);
    expect(again).toMatchObject({ status: 'unchanged', parentListItemId: 'p1' });
    expect(puts(f.log)).toEqual(['put d']);
  });
  it('places items under one new parent, in request order, with its estimate and area', async () => {
    const f = fakeTrilium(seed(day, other));
    const under = { text: '09:30 Standup', est: '15m' };
    const out = await placeTasks(f.api, [
      { noteId: 'd', listItemId: 'p3', under },
      { noteId: 'd', listItemId: 'p1', under: { ...under } },
    ], base);
    const pid = out[0]?.status === 'moved' ? out[0].parentListItemId : undefined;
    expect(pid).toBeTruthy();
    expect(out.map((r) => [r.status, 'parentListItemId' in r && r.parentListItemId])).toEqual([['moved', pid], ['moved', pid]]);
    expect(f.html.d).toContain('09:30 Standup ~15m</span>');
    expect(order(f.html.d)).toEqual(['p2', 'p2a', pid, 'p3', 'p1']);
    expect(puts(f.log)).toEqual(['put d']);
    const [again] = await placeTasks(f.api, [{ noteId: 'd', listItemId: 'p3', under }, { noteId: 'd', listItemId: 'p1', under }], base);
    expect(again).toMatchObject({ status: 'unchanged', parentListItemId: pid });

    const g = fakeTrilium(seed(day, other));
    await placeTasks(g.api, [{ noteId: 'd', listItemId: 'p3', under: { text: 'Growing', area: 'growth' } }], base);
    expect(g.html.d).toContain('🌱 Growing</span>');
  });
  it('lifts a sub-item out, right after its parent', async () => {
    const f = fakeTrilium(seed(day, other));
    const [r] = await placeTasks(f.api, [{ noteId: 'd', listItemId: 'p2a', out: true }], base);
    expect(r).toMatchObject({ status: 'moved' });
    expect('parentListItemId' in r).toBe(false);
    expect(order(f.html.d)).toEqual(['p1', 'p2', 'p2a', 'p3']);
    expect(parentOf(f.html.d, 'p2a')).toBeUndefined();
  });
  it('keeps the order of sub-items lifted out in one call, and each parent\'s own', async () => {
    const tree = '<h3>Work</h3>' + ul(
      li('P', 'Parent', { sub: ul(li('a', 'A'), li('b', 'B'), li('c', 'C')) }),
      li('Q', 'Other', { sub: ul(li('x', 'X'), li('y', 'Y')) }),
      li('R', 'Last'),
    );
    const lift = async (ids: string[]) => {
      const f = fakeTrilium(seed(tree));
      await placeTasks(f.api, ids.map((listItemId) => ({ noteId: 'd', listItemId, out: true as const })), base);
      return order(f.html.d);
    };
    expect(await lift(['a', 'b', 'c'])).toEqual(['P', 'a', 'b', 'c', 'Q', 'x', 'y', 'R']);
    expect(await lift(['b', 'a'])).toEqual(['P', 'c', 'b', 'a', 'Q', 'x', 'y', 'R']);
    expect(await lift(['a', 'x', 'b', 'y'])).toEqual(['P', 'c', 'a', 'b', 'Q', 'x', 'y', 'R']);
  });
  it('passes the nest refusals through, and refuses other notes and bad shapes', async () => {
    const f = fakeTrilium(seed(day, other));
    const out = await placeTasks(f.api, [
      { noteId: 'd', listItemId: 'p1', under: 'p2a' },
      { noteId: 'd', listItemId: 'p1', under: 'zz' },
      { noteId: 'd', listItemId: 'p1', under: 'q1' },
      { noteId: 'd', listItemId: 'p1', under: 'p3', block: 'morning' },
      { noteId: 'd', listItemId: 'p1', under: 'p1' },
      { noteId: 'd', listItemId: 'p1', under: 'p3', out: true },
      { noteId: 'd', listItemId: 'p1', under: { text: 'X', est: 'soon' } },
      { noteId: 'd', listItemId: 'p3', under: 'p2a' },
    ], base);
    expect(out.map((r) => 'reason' in r && r.reason)).toEqual(['too_deep', 'not_found', 'other_note', 'bad_request', 'bad_request', 'bad_request', 'bad_request', 'too_deep']);
    expect(puts(f.log)).toEqual([]);
  });
  it('gives a new parent the area its items share unless an area is given', async () => {
    const marked = '<h3>Work</h3>' + ul(li('g1', '🌱 Dig'), li('g2', '🌱 Plant'), li('r1', '🔋 Nap'), li('x1', 'Plain'));
    const parentOfFirst = async (ids: string[], under: { text: string; area?: 'foundation' }) => {
      const f = fakeTrilium(seed(marked));
      const out = await placeTasks(f.api, ids.map((listItemId) => ({ noteId: 'd', listItemId, under })), base);
      const pid = out[0]?.status === 'moved' ? out[0].parentListItemId : undefined;
      const text = new RegExp(`data-list-item-id="${pid}"[^]*?description">([^<]*)`).exec(f.html.d ?? '')?.[1];
      return { text, view: await readPlan(f.api, 'day', DAY, now) };
    };
    const shared = await parentOfFirst(['g1', 'g2'], { text: 'Garden' });
    expect(shared.text).toBe('🌱 Garden');
    expect(shared.view.sections.flatMap((s) => s.tasks).find((t) => t.text.includes('Garden'))).toMatchObject({ area: 'growth' });
    expect((await parentOfFirst(['g1', 'r1'], { text: 'Garden' })).text).toBe('Garden');
    expect((await parentOfFirst(['g1', 'x1'], { text: 'Garden' })).text).toBe('Garden');
    expect((await parentOfFirst(['g1', 'g2'], { text: 'Garden', area: 'foundation' })).text).toBe('Garden');
  });
});
