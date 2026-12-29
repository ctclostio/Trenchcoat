import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trenchcoat-sec-'));
const dbPath = path.join(tmpDir, 'test.db');
process.env.TRENCHCOAT_DB = dbPath;
const db = await import('./db.mjs');
db.setAutoFallback(false); // the hub below may fail these tasks at any moment; keep it from adding more

const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(resolve => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

const port = await freePort();
// PATH holds no agent CLIs, so nothing real is ever started.
const hubChild = spawn(process.execPath, [path.join(import.meta.dirname, 'hub.mjs')], {
  env: { TRENCHCOAT_DB: dbPath, TRENCHCOAT_PORT: String(port), PATH: tmpDir },
  stdio: 'ignore',
});

// Raw request: fetch() would not let us set Host/Origin or keep a path like "//".
const request = (reqPath, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers }, res => {
    let s = '';
    res.on('data', d => { s += d; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: s }));
  });
  req.on('error', reject);
  req.end(body);
});

try {
  for (let i = 0; ; i++) {
    try { await request('/api/state'); break; } catch (e) { if (i > 50) throw e; await sleep(100); }
  }

  // Other hosts (DNS rebinding), other sites and opaque origins are refused.
  assert.equal((await request('/api/state', { headers: { host: `evil.example:${port}` } })).status, 403);
  for (const origin of ['https://evil.example', 'null', 'http://localhost:1']) {
    const r = await request('/api/task', {
      method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ assignee: 'claude', title: 'x' }),
    });
    assert.equal(r.status, 403, `origin ${origin}`);
  }
  assert.equal(db.tasks().length, 0);

  // A path the URL parser rejects must not take the hub down.
  assert.equal((await request('//')).status, 400);
  assert.equal((await request('/api/state')).status, 200);

  // The dashboard starts agents on a click, so other sites must not be able to frame it.
  const page = await request('/');
  assert.equal(page.headers['x-frame-options'], 'DENY');
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);

  // An agent working on a safe task cannot reach full mode by delegating, handing off or changing the setting.
  const mcp = (taskId, name, args) => {
    const r = spawnSync(process.execPath, [path.join(import.meta.dirname, 'mcp.mjs'), 'codex'], {
      input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })}\n`,
      env: { ...process.env, TRENCHCOAT_TASK_ID: String(taskId) },
      encoding: 'utf8',
    });
    return JSON.parse(r.stdout).result;
  };
  const sub = { assignee: 'claude', title: 'sub', body: 'x' };
  const newest = () => db.tasks()[0];
  const safeId = db.createTask({ creator: 'user', assignee: 'codex', title: 'x', mode: 'safe', fallback: false });
  const fullId = db.createTask({ creator: 'user', assignee: 'codex', title: 'x', mode: 'full', fallback: false });
  assert.equal(db.getMode(), 'full');
  mcp(safeId, 'task_create', sub);
  assert.deepEqual([newest().title, newest().mode], ['sub', 'safe']);
  assert.match(mcp(safeId, 'task_create', { ...sub, mode: 'full' }).content[0].text, /safe mode/);
  mcp(safeId, 'task_handoff', { id: fullId, to: 'claude', body: 'do this instead' });
  assert.deepEqual([newest().parent_task_id, newest().mode], [fullId, 'safe']);
  mcp(safeId, 'task_handoff', { title: 'fresh', body: 'x', to: 'claude' });
  assert.deepEqual([newest().title, newest().mode], ['fresh', 'safe']);
  assert.equal(mcp(safeId, 'routing_settings', { mode: 'full' }).isError, true);
  mcp(fullId, 'task_create', sub);
  assert.deepEqual([newest().title, newest().mode], ['sub', 'full']);

  // Agent output with many blank lines must not stall the hub (this took over 8 s when the scan was quadratic).
  const { classifyOutcome } = await import('./detect.mjs');
  const began = Date.now();
  assert.equal(classifyOutcome({ agent: 'codex', stdout: `${'\n'.repeat(80000)}ok` }).outcome, 'done');
  assert.ok(Date.now() - began < 2000);
  assert.equal(classifyOutcome({ agent: 'codex', stdout: 'a\n\n \t[TRENCHCOAT_ESCALATE: why]' }).reason, 'why');

} finally {
  hubChild.kill();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}
console.log('ALL TRENCHCOAT SECURITY TESTS PASSED');
