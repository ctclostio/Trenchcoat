// Several processes on one database: startup locking, inbox cursor, task claims, hub restarts, stuck agents.
// The hub runs stub agents from a temp folder, never the real CLIs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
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
  // Opening the store waits for another process's lock instead of dying with "database is locked".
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

  // Sessions of one agent share a read cursor: each message is delivered exactly once.
  {
    db.touch('claude');
    const readers = [1, 2, 3].map(() => evalDb(
      'const ids = []; for (const end = Date.now() + 1200; Date.now() < end;) { ids.push(...hub.inbox("claude").map(m => m.id)); await new Promise(r => setTimeout(r, 1)); } console.log(JSON.stringify(ids));'));
    const posted = [];
    for (const end = Date.now() + 1100; Date.now() < end; await sleep(1)) posted.push(db.post('codex', 'claude', 'hello'));
    for (const r of readers) assert.equal(await r.exited, 0, r.err);
    const got = [...readers.flatMap(r => JSON.parse(r.out)), ...db.inbox('claude').map(m => m.id)];
    assert.deepEqual(got.sort((a, b) => a - b), posted);
  }

  // Only one process gets a queued task, and a cancelled one is not started.
  {
    const ids = Array.from({ length: 200 }, (_, i) => db.createTask({ creator: 'user', assignee: 'claude', title: `claim ${i}` }));
    const claimers = [1, 2, 3].map(() => evalDb(
      'const ids = []; for (let t; (t = hub.nextQueued("claude"));) if (hub.claimTask(t.id)) ids.push(t.id); console.log(JSON.stringify(ids));'));
    for (const c of claimers) assert.equal(await c.exited, 0, c.err);
    assert.deepEqual(claimers.flatMap(c => JSON.parse(c.out)).sort((a, b) => a - b), ids);
    for (const id of ids) db.setTask(id, { status: 'done', started: null }); // null keeps them out of the hub's hourly cap

    const id = db.createTask({ creator: 'user', assignee: 'claude', title: 'cancelled before start' });
    db.cancelTask(id);
    assert.equal(db.claimTask(id), false);
    assert.equal(db.getTask(id).status, 'cancelled');
  }

  // Two Stop hooks for one refusal (the hook set in both user and project settings) escalate it once.
  {
    const count = () => db.tasks().filter(t => t.title === 'Escalated from Claude Code').length;
    for (let i = 1; i <= 5; i++) {
      const input = JSON.stringify({ session_id: `s${i}`, last_assistant_message: "I'm sorry, I cannot assist with that request." });
      const hooks = [1, 2, 3, 4].map(() => node([path.join(here, 'claude-stop-hook.mjs')], { TRENCHCOAT_DISPATCHED: '' }, input));
      for (const hook of hooks) assert.equal(await hook.exited, 0, hook.err);
      assert.equal(count(), i);
    }
    for (let t; (t = db.nextQueued('antigravity'));) db.cancelTask(t.id);
  }

  // Nobody sees a handed-off task cancelled while its replacement does not exist yet.
  {
    const ids = Array.from({ length: 300 }, (_, i) => db.createTask({ creator: 'user', assignee: 'claude', title: `handoff ${i}` }));
    const handing = evalDb(`for (const id of ${JSON.stringify(ids)}) hub.handoffTask({ fromTaskId: id, toAgent: 'codex' })`);
    for (const id of ids) {
      while (db.getTask(id).status !== 'cancelled') {
        assert.ok(!handing.child.exitCode, handing.err);
        await new Promise(setImmediate);
      }
      assert.ok(db.hasChildTask(id), `task #${id} was cancelled without a replacement`);
    }
    assert.equal(await handing.exited, 0, handing.err);
    for (let t; (t = db.nextQueued('codex'));) db.cancelTask(t.id);
  }

  // Hub tests: every agent CLI is a shell stub that runs `script`. Needs a POSIX shell.
  if (process.platform !== 'win32') {
    const bin = path.join(tmpDir, 'bin');
    fs.mkdirSync(bin);
    const stub = (cli, script) => fs.writeFileSync(path.join(bin, cli), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    for (const cli of ['claude', 'codex', 'agy']) stub(cli, 'echo ok');

    const port = await new Promise(resolve => {
      const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    });
    const startHub = async () => {
      const h = node([path.join(here, 'hub.mjs')], { TRENCHCOAT_PORT: String(port), PATH: `${bin}:/usr/bin:/bin` });
      await until('hub is up', () => { assert.equal(h.child.exitCode, null, h.err); return h.out.includes('Trenchcoat hub:'); });
      return h;
    };
    const add = opts => db.createTask({ creator: 'codex', assignee: 'claude', title: 'hub test', fallback: false, ...opts });
    const becomes = (id, status) => until(`task #${id} is ${status}`, () => db.getTask(id).status === status);
    const received = (agent, id) => db.inbox(agent).filter(m => m.task_id === id).map(m => m.body);
    let h = await startHub();

    // The result of an automatic fallback reaches whoever asked for the task.
    {
      stub('claude', 'exit 3');
      const id = add({ fallback: true });
      await until('fallback finished', () => db.tasks('done').some(t => t.parent_task_id === id));
      const child = db.tasks().find(t => t.parent_task_id === id);
      await until('result posted', () => db.history().some(m => m.task_id === child.id && m.sender === child.assignee));
      assert.ok(received('codex', child.id).some(b => /done:\nok/.test(b)));
      assert.equal(h.child.exitCode, null, h.err);

      const old = db.createTask({ creator: 'system', assignee: 'codex', title: 'row from an older version' });
      await until('old row reported', () => db.history().some(m => m.task_id === old && m.recipient === 'user'));
    }

    // A cancel accepted while the hub is still processing a finished agent's output is not overwritten.
    {
      const mark = path.join(tmpDir, 'mark');
      stub('claude', `head -c 15000000 /dev/zero | tr '\\0' ' '\ntouch ${mark}`);
      const id = add();
      await until('agent finished writing', () => fs.existsSync(mark));
      await sleep(20);
      const accepted = db.cancelTask(id);
      await until('hub recorded the task', () => received('codex', id).length);
      if (accepted) assert.equal(db.getTask(id).status, 'cancelled');
    }

    // A second hub that can't get the port leaves running tasks alone; a restart fails them and says so.
    {
      stub('claude', 'exec sleep 8');
      const id = add();
      await becomes(id, 'running');
      const second = node([path.join(here, 'hub.mjs')], { TRENCHCOAT_PORT: String(port) });
      assert.notEqual(await second.exited, 0);
      assert.equal(db.getTask(id).status, 'running');

      h.child.kill('SIGKILL');
      await h.exited;
      h = await startHub();
      await becomes(id, 'failed');
      assert.match(received('codex', id).join('\n'), /hub restarted/);
    }

    // A background process left by the agent does not keep its task running.
    {
      stub('claude', 'sleep 8 &\necho ok');
      const id = add();
      await becomes(id, 'running');
      await until('task finished', () => db.getTask(id).status === 'done', 6000);
      assert.equal(db.getTask(id).result, 'ok');
    }

    h.child.kill('SIGINT');
  }

  console.log('ALL TRENCHCOAT CONCURRENCY TESTS PASSED');
} finally {
  for (const c of children) if (c.exitCode === null) c.kill('SIGKILL');
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}
