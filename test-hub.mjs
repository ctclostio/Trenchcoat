// End-to-end tests for hub.mjs: a real hub on a free port, with fake agent CLIs first on PATH.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = import.meta.dirname;
// The fake CLIs are shebang scripts, which spawn() cannot start on Windows.
const posix = { skip: process.platform === 'win32' && 'fake agent CLIs need a POSIX system' };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Each fake agent does what the task body says for it, e.g. "claude=fail codex=ok". Default: ok.
const FAKE_AGENT = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const me = path.basename(process.argv[1]);
const prompt = me === 'agy' ? process.argv.at(-1) : fs.readFileSync(0, 'utf8');
const act = prompt.match(new RegExp(me + '=(\\\\w+)'))?.[1] ?? 'ok';
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  if (act === 'fail') { console.error('boom'); process.exitCode = 3; }
  else if (act === 'failonce' && !fs.existsSync('failed-once')) { fs.writeFileSync('failed-once', ''); process.exitCode = 3; }
  else if (act === 'slow') { fs.appendFileSync('runs', 'x'); await sleep(4000); console.log('slow done'); }
  else if (act === 'tree') {
    const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'inherit' });
    fs.writeFileSync('pid', String(c.pid));
    await sleep(20000);
  } else if (act === 'handoff') {
    const { handoffTask } = await import(${JSON.stringify(path.join(root, 'db.mjs'))});
    handoffTask({ fromTaskId: Number(process.env.TRENCHCOAT_TASK_ID), actor: 'claude', reason: 'needs codex' });
    await sleep(2500); // longer than the hub takes to stop a cancelled agent
    console.log('handed over');
  } else if (act === 'utf8') {
    const b = Buffer.from('caf\\u00e9 done');
    process.stdout.write(b.subarray(0, 4)); await sleep(300); process.stdout.write(b.subarray(4));
  } else console.log(me + ' says ok');
})();
`;

const freePort = () => new Promise(resolve => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

function launch(dir, port) {
  const child = spawn(process.execPath, [path.join(root, 'hub.mjs')], {
    cwd: dir,
    env: {
      ...process.env, TRENCHCOAT_DB: path.join(dir, 'test.db'), TRENCHCOAT_PORT: String(port),
      TRENCHCOAT_MAX_TASKS_PER_HOUR: '30', PATH: path.join(dir, 'bin') + path.delimiter + process.env.PATH,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.log = '';
  child.stdout.on('data', d => { child.log += d; });
  child.stderr.on('data', d => { child.log += d; });
  return child;
}

// Runs fn against a fresh hub and database, and always stops the hub afterwards.
async function withHub(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trenchcoat-hub-'));
  fs.mkdirSync(path.join(dir, 'bin'));
  for (const a of ['claude', 'codex', 'agy']) fs.writeFileSync(path.join(dir, 'bin', a), FAKE_AGENT, { mode: 0o755 });
  const port = await freePort();
  const child = launch(dir, port);
  const base = `http://127.0.0.1:${port}`;
  const h = {
    dir, port, child,
    state: async () => {
      assert.equal(child.exitCode, null, `hub exited:\n${child.log}`);
      return (await fetch(`${base}/api/state`)).json();
    },
    post: async (url, body = {}) => (await fetch(base + url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })).json(),
    until: async (what, pred) => {
      for (let i = 0; i < 100; i++) {
        const s = await h.state();
        const hit = pred(s);
        if (hit) return hit;
        await sleep(100);
      }
      assert.fail(`timed out waiting for ${what}:\n${JSON.stringify((await h.state()).tasks, null, 1)}`);
    },
    task: (id, status) => h.until(`task #${id} ${status}`, s => s.tasks.find(t => t.id === id && t.status === status)),
  };
  try {
    for (let i = 0; ; i++) {
      try { await fetch(`${base}/api/state`); break; } catch (e) { if (i > 100) throw new Error(`hub did not start:\n${child.log}`); }
      await sleep(50);
    }
    await fn(h);
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await new Promise(r => child.once('exit', r)); }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('an auto-fallback task reports to the original creator', posix, () => withHub(async h => {
  const { id } = await h.post('/api/task', { assignee: 'claude', title: 'T', body: 'claude=fail', fallback: true });
  await h.task(id, 'failed');
  const next = await h.task(id + 1, 'done');
  assert.equal(next.assignee, 'antigravity');
  const { messages } = await h.state();
  assert.ok(messages.some(m => m.task_id === id + 1 && m.sender === 'antigravity' && m.recipient === 'user'));
}));

test('a task whose agent cannot be spawned fails instead of taking the hub down', posix, () => withHub(async h => {
  const notADir = path.join(h.dir, 'file.txt');
  fs.writeFileSync(notADir, '');
  const a = await h.post('/api/task', { assignee: 'claude', title: 'cwd is a file', cwd: notADir, fallback: false });
  const b = await h.post('/api/task', { assignee: 'antigravity', title: 'prompt too long for argv', body: 'x'.repeat(300000), fallback: false });
  assert.match((await h.task(a.id, 'failed')).result, /could not start claude/);
  assert.match((await h.task(b.id, 'failed')).result, /could not start agy/);
  const c = await h.post('/api/task', { assignee: 'claude', title: 'next', fallback: false });
  await h.task(c.id, 'done');
}));

test('retrying a task that once fell back records the new result', posix, () => withHub(async h => {
  const { id } = await h.post('/api/task', { assignee: 'claude', title: 'T', body: 'claude=failonce', cwd: h.dir, fallback: true });
  await h.task(id, 'failed');
  await h.task(id + 1, 'done');
  await h.post(`/api/task/${id}/retry`);
  assert.equal((await h.until('retry to finish', s => s.tasks.find(t => t.id === id && t.finished))).status, 'done');
}));

test('an agent that hands off its own task may finish, and ends as handed_off', posix, () => withHub(async h => {
  const { id } = await h.post('/api/task', { assignee: 'claude', title: 'T', body: 'claude=handoff' });
  await h.task(id + 1, 'done');
  await h.until('claude to stop', s => !s.agents.find(a => a.name === 'claude').running);
  const { tasks } = await h.state();
  assert.equal(tasks.find(t => t.id === id).status, 'handed_off');
  assert.equal(tasks.find(t => t.id === id).failure_reason, 'agent_handed_off');
  assert.equal(tasks.find(t => t.id === id).result, 'handed over'); // written after the handoff
}));

test('routing a running task from the dashboard marks it handed_off by the user', posix, () => withHub(async h => {
  const { id } = await h.post('/api/task', { assignee: 'claude', title: 'T', body: 'claude=slow', cwd: h.dir });
  await h.task(id, 'running');
  await h.post(`/api/task/${id}/handoff`, { to: 'codex' });
  assert.equal((await h.task(id, 'handed_off')).failure_reason, 'user_routed');
}));

test('retrying right after cancel stops the old run and starts a new one', posix, () => withHub(async h => {
  const { id } = await h.post('/api/task', { assignee: 'claude', title: 'T', body: 'claude=slow', cwd: h.dir, fallback: false });
  const runs = () => { try { return fs.readFileSync(path.join(h.dir, 'runs'), 'utf8').length; } catch { return 0; } };
  await h.until('first run', () => runs() === 1);
  await h.post(`/api/task/${id}/cancel`);
  await h.post(`/api/task/${id}/retry`);
  assert.match((await h.task(id, 'done')).result, /slow done/);
  assert.equal(runs(), 2);
}));

test('UTF-8 characters split across chunks survive', posix, () => withHub(async h => {
  const raw = Buffer.from(JSON.stringify({ to: 'all', body: 'caf\u00e9' }));
  const cut = raw.indexOf(0xc3) + 1;
  await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: h.port, path: '/api/post', method: 'POST', headers: { 'content-type': 'application/json' } },
      r => { r.resume(); r.on('end', resolve); }).on('error', reject);
    req.write(raw.subarray(0, cut));
    setTimeout(() => req.end(raw.subarray(cut)), 200);
  });
  assert.equal((await h.state()).messages[0].body, 'caf\u00e9');

  const { id } = await h.post('/api/task', { assignee: 'claude', title: 'T', body: 'claude=utf8', fallback: false });
  assert.equal((await h.task(id, 'done')).result, 'caf\u00e9 done');
}));

test('an oversized body is rejected without being buffered', () => withHub(async h => {
  const size = 640 << 20; // more than the longest string V8 allows
  const chunk = Buffer.alloc(1 << 20, 0x20);
  let reply = '';
  // A plain socket, because http.request stops sending once the early 400 arrives.
  await new Promise(resolve => {
    const s = net.connect(h.port, '127.0.0.1');
    s.on('data', d => { reply += d; }).on('error', resolve).on('close', resolve);
    s.write(`POST /api/post HTTP/1.1\r\nHost: 127.0.0.1:${h.port}\r\nContent-Type: application/json\r\nContent-Length: ${size}\r\n\r\n`);
    let sent = 0;
    const more = () => { while (sent < size) { sent += chunk.length; if (!s.write(chunk)) return s.once('drain', more); } s.end(); };
    more();
  });
  assert.match(reply, /^HTTP\/1.1 400 /);
  await sleep(200);
  await h.state();
}));

const alive = pid => { try { process.kill(pid, 0); return !/^State:\s+Z/m.test(fs.existsSync(`/proc/${pid}/status`) ? fs.readFileSync(`/proc/${pid}/status`, 'utf8') : ''); } catch { return false; } };
const startTree = async h => {
  const { id } = await h.post('/api/task', { assignee: 'claude', title: 'T', body: 'claude=tree', cwd: h.dir, fallback: false });
  const pidFile = path.join(h.dir, 'pid');
  await h.until('agent subprocess', () => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8'));
  return { id, pid: Number(fs.readFileSync(pidFile, 'utf8')) };
};

test('cancelling a task stops the processes its agent started', posix, () => withHub(async h => {
  const { id, pid } = await startTree(h);
  await h.post(`/api/task/${id}/cancel`);
  await h.until('claude to stop', s => !s.agents.find(a => a.name === 'claude').running);
  assert.equal(alive(pid), false);
}));

test('terminating the hub stops running agents', posix, () => withHub(async h => {
  const { pid } = await startTree(h);
  h.child.kill('SIGTERM');
  await new Promise(r => h.child.once('exit', r));
  await sleep(300);
  assert.equal(alive(pid), false);
}));
