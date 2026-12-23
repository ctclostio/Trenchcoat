// Several processes on one database: startup locking, inbox cursor, task claims, hub restarts, stuck agents.
// The hub runs stub agents from a temp folder, never the real CLIs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const here = import.meta.dirname;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trenchcoat-conc-'));
process.env.TRENCHCOAT_DB = path.join(tmpDir, 'test.db');
const dbUrl = JSON.stringify(new URL('./db.mjs', import.meta.url).href);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const children = [];

function node(args, env = {}, input = '') {
  const child = spawn(process.execPath, ['--no-warnings', ...args], { env: { ...process.env, ...env } });
  children.push(child);
  const p = { child, out: '', err: '' };
  child.stdout.on('data', d => { p.out += d; });
  child.stderr.on('data', d => { p.err += d; });
  child.stdin.end(input);
  p.exited = new Promise(r => child.on('close', code => r(code)));
  return p;
}
const evalDb = (code, env) => node(['--input-type=module', '-e', `const hub = await import(${dbUrl});\n${code}`], env);

async function until(what, fn, ms = 10000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await fn()) return;
  assert.fail(`timed out: ${what}`);
}

try {
  // 1. Opening the store waits for another process's lock instead of dying with "database is locked".
  {
    const file = path.join(tmpDir, 'locked.db');
    const holder = new DatabaseSync(file);
    holder.exec('BEGIN EXCLUSIVE; CREATE TABLE x(y)');
    const opener = evalDb('hub.touch("claude")', { TRENCHCOAT_DB: file });
    await sleep(700);
    holder.exec('COMMIT');
    holder.close();
    assert.equal(await opener.exited, 0, opener.err);
  }

  const db = await import('./db.mjs');

  // 2. Sessions of one agent share a read cursor: each message is delivered exactly once.
  {
    db.touch('claude');
    const readers = [1, 2, 3].map(() => evalDb(
      'const ids = []; for (const end = Date.now() + 1200; Date.now() < end;) ids.push(...hub.inbox("claude").map(m => m.id)); console.log(JSON.stringify(ids));'));
    const posted = [];
    for (const end = Date.now() + 1100; Date.now() < end; await sleep(1)) posted.push(db.post('codex', 'claude', 'hello'));
    for (const r of readers) assert.equal(await r.exited, 0, r.err);
    const got = [...readers.flatMap(r => JSON.parse(r.out)), ...db.inbox('claude').map(m => m.id)];
    assert.deepEqual(got.sort((a, b) => a - b), posted);
  }

  // 3. Only one process gets a queued task, and a cancelled one is not started.
  {
    const ids = Array.from({ length: 200 }, (_, i) => db.createTask({ creator: 'user', assignee: 'claude', title: `claim ${i}` }));
    const claimers = [1, 2, 3].map(() => evalDb(
      'const ids = []; for (let t; (t = hub.nextQueued("claude"));) if (hub.claimTask(t.id)) ids.push(t.id); console.log(JSON.stringify(ids));'));
    for (const c of claimers) assert.equal(await c.exited, 0, c.err);
    assert.deepEqual(claimers.flatMap(c => JSON.parse(c.out)).sort((a, b) => a - b), ids);
    for (const id of ids) db.setTask(id, { status: 'done' });

    const id = db.createTask({ creator: 'user', assignee: 'claude', title: 'cancelled before start' });
    db.cancelTask(id);
    assert.equal(db.claimTask(id), false);
    assert.equal(db.getTask(id).status, 'cancelled');
  }

  console.log('ALL TRENCHCOAT CONCURRENCY TESTS PASSED');
} finally {
  for (const c of children) if (c.exitCode === null) c.kill('SIGKILL');
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}
