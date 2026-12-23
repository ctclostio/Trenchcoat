// Runs the script of dashboard.html against a small DOM stand-in (no browser, no dependencies).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const html = fs.readFileSync(path.join(import.meta.dirname, 'dashboard.html'), 'utf8');
const script = html.match(/<script>([\s\S]*)<\/script>/)[1];

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); };
const task = (id, extra) => ({ id, ts: Date.now(), creator: 'user', assignee: 'claude', title: `Task ${id}`, body: 'do it', cwd: null,
  coordinate: 0, status: 'queued', result: null, mode: 'full', parent_task_id: null, failure_reason: null, ...extra });
const message = (id, extra) => ({ id, ts: Date.now(), sender: 'user', recipient: 'all', body: `message ${id}`, task_id: null, ...extra });

// Opens the page. `state` is what GET /api/state returns; change it, then call tick().
async function openPage() {
  const document = { activeElement: null };
  class Element {
    childNodes = []; parent = null; style = { setProperty() {} };
    className = ''; hidden = false; scrollTop = 0; scrollHeight = 0; clientHeight = 0;
    constructor(tag) { this.tag = tag; }
    get children() { return this.childNodes.filter(n => n instanceof Element); }
    get textContent() { return this.childNodes.map(n => n.textContent ?? n).join(''); }
    set textContent(s) { this.replaceChildren(...(s ? [s] : [])); }
    all() { return this.children.flatMap(c => [c, ...c.all()]); }
    contains(n) { return n === this || this.all().includes(n); }
    querySelector(sel) { return this.all().find(e => sel[0] === '.' ? e.className.split(' ').includes(sel.slice(1)) : e.tag === sel) ?? null; }
    // Like a browser, taking an element out of the page drops its focus and scroll position.
    remove() {
      if (this.contains(document.activeElement)) document.activeElement = null;
      for (const e of [this, ...this.all()]) e.scrollTop = 0;
      if (this.parent) this.parent.childNodes = this.parent.childNodes.filter(n => n !== this);
      this.parent = null;
    }
    insertBefore(node, ref) {
      if (node instanceof Element) { node.remove(); node.parent = this; }
      this.childNodes.splice(ref ? this.childNodes.indexOf(ref) : this.childNodes.length, 0, node);
    }
    append(...nodes) { for (const n of nodes) this.insertBefore(n instanceof Element ? n : String(n), null); }
    replaceChildren(...nodes) { for (const c of this.children) c.remove(); this.childNodes = []; this.append(...nodes); }
    replaceWith(node) { this.parent.insertBefore(node, this); this.remove(); }
    focus() { document.activeElement = this; }
    click(detail = 1) { return this.onclick({ detail, currentTarget: this }); }
  }
  const ids = {};
  for (const [, tag, attrs] of html.replace(script, '').matchAll(/<(\w+)([^>]*\bid="[^>]*)>/g)) {
    const e = ids[attrs.match(/\bid="(\w+)"/)[1]] = new Element(tag);
    e.hidden = /\shidden\b/.test(attrs);
    e.checked = /\schecked\b/.test(attrs);
    e.value = '';
  }
  ids.to.value = 'auto';
  ids.mode.value = 'task';
  document.getElementById = id => ids[id] ?? null;
  document.createElement = tag => new Element(tag);

  const page = {
    ids, document, posts: [], fail: null,
    state: {
      settings: { coordinator: 'claude', mode: 'full', auto_fallback: true, fallback_order: ['antigravity', 'codex', 'claude'], hook_auto_escalate: true },
      messages: [], tasks: [], agents: [{ name: 'claude', last_seen: null, running: null }],
    },
    button: name => ids.tasks.all().find(e => e.tag === 'button' && e.textContent === name),
  };
  // page.fail(path) may return an Error (hub not reachable) or { status, error } (hub refused).
  const fetch = async (url, init) => {
    if (init) page.posts.push({ url, body: JSON.parse(init.body) });
    const bad = page.fail?.(url);
    if (bad instanceof Error) throw bad;
    if (bad) return { ok: false, json: async () => ({ error: bad.error }) };
    return { ok: true, json: async () => structuredClone(url === '/api/state' ? page.state : { ok: true }) };
  };
  let poll;
  new Function('document', 'fetch', 'setInterval', script)(document, fetch, fn => { poll = fn; });
  page.tick = async () => { poll(); await settle(); };
  await settle();
  return page;
}

test('an empty board keeps its placeholder on every poll', async () => {
  const page = await openPage();
  for (let i = 0; i < 3; i++) {
    assert.equal(page.ids.board.textContent, 'Nothing on the board yet.');
    await page.tick();
  }
  page.state.messages = [message(1)];
  await page.tick();
  assert.doesNotMatch(page.ids.board.textContent, /Nothing on the board/);
  assert.match(page.ids.board.textContent, /message 1/);
});

test('the board starts over when the hub comes back with a new database', async () => {
  const page = await openPage();
  page.state.messages = [message(7, { body: 'old board' }), message(8)];
  await page.tick();
  page.state.messages = [message(1, { body: 'new board' })];
  await page.tick();
  assert.match(page.ids.board.textContent, /new board/);
  assert.doesNotMatch(page.ids.board.textContent, /old board/);
});

test('times of older messages and tasks show their date', async () => {
  const page = await openPage();
  const now = new Date(), old = new Date(now);
  old.setDate(now.getDate() - 3);
  page.state.messages = [message(1, { ts: +old, body: 'x' }), message(2, { ts: +now, body: 'x' })];
  page.state.tasks = [task(2, { title: 'x', ts: +now }), task(1, { title: 'x', ts: +old })];
  await page.tick();
  const metas = box => page.ids[box].all().filter(e => e.className === 'meta').map(e => e.textContent);
  for (const [a, b] of [metas('board'), metas('tasks')]) assert.notEqual(a, b);
});

test('the page says so while the hub does not answer', async () => {
  const page = await openPage();
  assert.equal(page.ids.offline.hidden, true);
  page.fail = () => new Error('Failed to fetch');
  await page.tick();
  assert.equal(page.ids.offline.hidden, false);
  page.fail = null;
  await page.tick();
  assert.equal(page.ids.offline.hidden, true);
});

test('a setting that could not be saved goes back to what the hub has', async () => {
  const page = await openPage();
  const { modeSetting, hint } = page.ids;
  modeSetting.focus();
  modeSetting.value = 'safe';
  page.fail = url => url === '/api/settings' && { error: 'database is locked' };
  modeSetting.onchange({ target: modeSetting });
  await settle();
  await page.tick();
  assert.equal(hint.textContent, 'database is locked');
  assert.equal(modeSetting.value, 'full');
});
