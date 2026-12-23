// Unit tests for the shared store and routing rules in db.mjs, run against a throwaway database.
import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trenchcoat-core-'));
process.env.TRENCHCOAT_DB = path.join(tmpDir, 'core.db');
const db = await import('./db.mjs');
const raw = new DatabaseSync(process.env.TRENCHCOAT_DB);

beforeEach(() => raw.exec('DELETE FROM messages; DELETE FROM tasks; DELETE FROM agents; DELETE FROM settings;'));
after(() => {
  raw.close();
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5 });
});

const newTask = fields => db.createTask({ creator: 'user', assignee: 'claude', title: 'T', body: 'Do X', ...fields });
const bodies = messages => messages.map(m => m.body);

test('post rejects unknown recipients and empty messages', () => {
  assert.throws(() => db.post('user', 'gemini', 'hi'), /unknown recipient "gemini"/);
  assert.throws(() => db.post('user', 'claude', '  \n'), /empty message/);
  assert.throws(() => db.post('user', 'claude', undefined), /empty message/);
  assert.equal(db.history().length, 0);
});

test('inbox returns only messages for that agent, once, with a separate cursor per agent', () => {
  db.post('user', 'claude', 'for claude');
  db.post('user', 'codex', 'for codex');
  db.post('claude', 'all', 'from claude to all');
  db.post('codex', 'all', 'from codex to all');

  assert.deepEqual(bodies(db.inbox('claude')), ['for claude', 'from codex to all']);
  assert.deepEqual(db.inbox('claude'), []);
  assert.deepEqual(bodies(db.inbox('codex')), ['for codex', 'from claude to all']);

  db.post('user', 'claude', 'later');
  assert.deepEqual(bodies(db.inbox('claude')), ['later']);
  assert.deepEqual(db.agents().map(a => a.name).sort(), ['claude', 'codex']);
});

test('inbox includes a task result that another session of the same agent posted', () => {
  db.post('claude', 'claude', 'Task #3 done'); // Claude asked, the fallback ended at Claude again
  assert.deepEqual(bodies(db.inbox('claude')), ['Task #3 done']);
});

test('history returns the newest messages, oldest first', () => {
  for (const n of [1, 2, 3, 4]) db.post('user', 'all', `m${n}`);
  assert.deepEqual(bodies(db.history(2)), ['m3', 'm4']);
  assert.equal(db.history().length, 4);
});

test('settings reject invalid values and keep the previous ones', () => {
  db.setMode('safe');
  db.setCoordinator('codex');
  db.setFallbackOrder(['codex', 'claude', 'antigravity']);
  db.setAutoFallback(false);
  db.setHookAutoEscalate(false);

  assert.throws(() => db.setMode('yolo'), /unknown mode/);
  assert.throws(() => db.setCoordinator('user'), /unknown agent/);
  for (const bad of [['claude', 'codex'], ['claude', 'codex', 'codex'], ['claude', 'codex', 'gemini'], 'claude']) {
    assert.throws(() => db.setFallbackOrder(bad), /fallback_order/);
  }
  assert.deepEqual(db.getAllSettings(), {
    coordinator: 'codex',
    mode: 'safe',
    auto_fallback: false,
    fallback_order: ['codex', 'claude', 'antigravity'],
    hook_auto_escalate: false,
  });
});

test('a corrupt stored fallback order falls back to the default', () => {
  for (const bad of ['not json', '["claude"]', '["claude","codex","codex"]', '{}']) {
    db.setSetting('fallback_order', bad);
    assert.deepEqual(db.getFallbackOrder(), db.DEFAULT_FALLBACK_ORDER, bad);
  }
});

test('createTask resolves auto and coordinator to real agents', () => {
  const assigned = fields => db.getTask(newTask(fields));
  assert.equal(assigned({ assignee: 'auto' }).assignee, 'antigravity');
  assert.equal(assigned({ assignee: 'auto', tried: ['antigravity'] }).assignee, 'codex');

  db.setCoordinator('codex');
  const c = assigned({ assignee: 'coordinator' });
  assert.deepEqual([c.assignee, c.coordinate], ['codex', 1]);
  assert.equal(assigned({}).coordinate, 0);
});

test('createTask takes mode and fallback from settings unless given', () => {
  db.setMode('safe');
  db.setAutoFallback(false);
  const byDefault = db.getTask(newTask());
  assert.deepEqual([byDefault.mode, byDefault.fallback, byDefault.status], ['safe', 0, 'queued']);
  const explicit = db.getTask(newTask({ mode: 'full', fallback: true }));
  assert.deepEqual([explicit.mode, explicit.fallback], ['full', 1]);
});

test('createTask rejects unknown assignees and blank titles', () => {
  assert.throws(() => newTask({ assignee: 'user' }), /unknown assignee "user"/);
  assert.throws(() => newTask({ title: ' ' }), /needs a title/);
  assert.equal(db.tasks().length, 0);
});

test('parseTried ignores duplicates, unknown names and corrupt values', () => {
  assert.deepEqual(db.parseTried({ tried: '["claude","claude","gemini","codex"]' }), ['claude', 'codex']);
  for (const tried of [null, 'oops', '"claude"']) assert.deepEqual(db.parseTried({ tried }), []);
  assert.deepEqual(db.parseTried(undefined), []);
});

test('nextQueued is first in, first out per agent and skips tasks that are not queued', () => {
  const first = newTask();
  const second = newTask();
  const other = newTask({ assignee: 'codex' });
  assert.equal(db.nextQueued('claude').id, first);
  db.setTask(first, { status: 'running' });
  assert.equal(db.nextQueued('claude').id, second);
  assert.equal(db.nextQueued('codex').id, other);
  assert.equal(db.nextQueued('antigravity'), undefined);
});

test('cancelTask stops queued and running tasks but never rewrites a finished one', () => {
  const [queued, running, done] = [newTask(), newTask(), newTask()];
  db.setTask(running, { status: 'running' });
  db.setTask(done, { status: 'done', result: 'answer' });
  assert.equal(db.cancelTask(queued), true);
  assert.equal(db.cancelTask(running), true);
  assert.equal(db.cancelTask(done), false);
  assert.equal(db.cancelTask(9999), false);
  assert.deepEqual([queued, running, done].map(id => db.getTask(id).status), ['cancelled', 'cancelled', 'done']);
});

test('failOrphans fails only the tasks that were running', () => {
  const [running, queued] = [newTask(), newTask()];
  db.setTask(running, { status: 'running' });
  db.failOrphans();
  assert.equal(db.getTask(running).status, 'failed');
  assert.match(db.getTask(running).result, /hub restarted/);
  assert.equal(db.getTask(queued).status, 'queued');
});

test('startedSince counts task starts inside the window', () => {
  const [old, recent] = [newTask(), newTask()];
  newTask(); // never started
  db.setTask(old, { started: 1000 });
  db.setTask(recent, { started: 5000 });
  assert.equal(db.startedSince(2000), 1);
  assert.equal(db.startedSince(5000), 1);
  assert.equal(db.startedSince(5001), 0);
});

test('an automatic handoff copies the task and keeps its requester', () => {
  const id = newTask({ creator: 'codex', title: 'Scrape', cwd: '/work', mode: 'safe', fallback: true, coordinate: true });
  db.setTask(id, { status: 'refused', result: 'I will not' });
  const res = db.handoffTask({ fromTaskId: id, actor: 'system', reason: 'claude refused' });

  const t = db.getTask(res.id);
  // The hub posts the result to the creator, so it must be someone post() accepts: "system" crashed the hub.
  assert.equal(t.creator, 'codex');
  assert.deepEqual([t.title, t.cwd, t.mode, t.fallback, t.coordinate], ['Scrape', '/work', 'safe', 1, 1]);
  assert.deepEqual([t.assignee, t.status, t.parent_task_id], ['antigravity', 'queued', id]);
  assert.deepEqual(db.parseTried(t), ['claude']);
  assert.match(t.body, /^Do X\n/);
  assert.match(t.body, /Reason: claude refused/);
  assert.match(t.body, /I will not/);
  assert.equal(db.getTask(id).status, 'refused');

  const [note] = db.history();
  assert.deepEqual([note.sender, note.recipient, note.task_id], ['system', 'all', res.id]);
});

test('a handoff by the user stops the running original and honours the requested agent and mode', () => {
  const id = newTask();
  db.setTask(id, { status: 'running' });
  const res = db.handoffTask({ fromTaskId: id, toAgent: 'codex', actor: 'user', mode: 'safe' });
  assert.equal(db.getTask(id).status, 'cancelled');
  assert.deepEqual([db.getTask(res.id).assignee, db.getTask(res.id).mode], ['codex', 'safe']);
});

test('auto handoff skips agents already tried and stops when none are left', () => {
  const id = newTask({ assignee: 'codex', tried: ['antigravity'] });
  const next = db.handoffTask({ fromTaskId: id });
  assert.equal(next.assignee, 'claude');

  const count = db.tasks().length;
  const last = db.handoffTask({ fromTaskId: next.id });
  assert.deepEqual(last, { exhausted: true, tried: ['antigravity', 'codex', 'claude'] });
  assert.equal(db.tasks().length, count);
  assert.equal(db.getTask(next.id).status, 'queued');
});

test('a handoff to an unknown agent or from a missing task changes nothing', () => {
  const id = newTask();
  assert.throws(() => db.handoffTask({ fromTaskId: id, toAgent: 'gemini' }), /unknown target agent/);
  assert.throws(() => db.handoffTask({ fromTaskId: 9999 }), /no task #9999/);
  assert.equal(db.getTask(id).status, 'queued');
  assert.equal(db.tasks().length, 1);
});

test('repeated handoffs replace the handoff context instead of stacking it', () => {
  const first = db.handoffTask({ fromTaskId: newTask(), reason: 'first reason' });
  const second = db.handoffTask({ fromTaskId: first.id, reason: 'second reason' });
  const { body } = db.getTask(second.id);
  assert.equal(body.split('--- Handoff Context ---').length, 2);
  assert.match(body, /second reason/);
  assert.doesNotMatch(body, /first reason/);
});

test('an oversized handoff body is cut but keeps the handoff context', () => {
  const res = db.handoffTask({ fromTaskId: newTask({ body: 'x'.repeat(20000) }), reason: 'too hard' });
  const { body } = db.getTask(res.id);
  assert.ok(body.length <= 12000);
  assert.match(body, /Reason: too hard/);
});

test('a database from before the routing columns is upgraded in place', async () => {
  const file = path.join(tmpDir, 'old.db');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE tasks(id INTEGER PRIMARY KEY, ts INTEGER, creator TEXT, assignee TEXT, title TEXT, body TEXT, cwd TEXT,
    coordinate INTEGER DEFAULT 0, status TEXT DEFAULT 'queued', result TEXT, started INTEGER, finished INTEGER);
    INSERT INTO tasks(creator, assignee, title) VALUES('user', 'claude', 'Old task');`);
  old.close();

  const previous = process.env.TRENCHCOAT_DB;
  process.env.TRENCHCOAT_DB = file;
  // The query string gives each import its own module instance, so this opens the file twice.
  for (const run of [1, 2]) {
    const upgraded = await import(`./db.mjs?old=${run}`);
    const t = upgraded.getTask(1);
    assert.deepEqual([t.title, t.mode, t.fallback, t.tried, t.parent_task_id], ['Old task', 'full', 1, '[]', null]);
    upgraded.close();
  }
  process.env.TRENCHCOAT_DB = previous;
});
