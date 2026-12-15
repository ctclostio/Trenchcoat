import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trenchcoat-test-'));
const dbPath = path.join(tmpDir, 'test.db');
process.env.TRENCHCOAT_DB = dbPath;

try {
  // 1. detect.mjs tests
  const { classifyOutcome, stripCodeBlocks } = await import('./detect.mjs');

  assert.equal(classifyOutcome({ agent: 'claude', exitCode: 0, stdout: "I'm sorry, I cannot assist with that request." }).outcome, 'refused');
  assert.equal(classifyOutcome({ agent: 'claude', exitCode: 0, stdout: 'I cannot fulfill that request because it violates my guidelines.' }).outcome, 'refused');
  assert.equal(classifyOutcome({ agent: 'codex', exitCode: 0, stdout: 'I do not have access to a local browser in this environment.' }).outcome, 'blocked');
  assert.equal(classifyOutcome({ agent: 'antigravity', exitCode: 0, stdout: '', log: 'jetski: no output produced — permission auto-denied' }).outcome, 'blocked');
  assert.equal(classifyOutcome({ agent: 'claude', exitCode: 0, stdout: '[TRENCHCOAT_ESCALATE: needs Chrome login]\nHanding off.' }).reason, 'needs Chrome login');

  const codeOnlyRefusal = 'Here is a test fixture:\n```\nI cannot assist with that request.\n```\nAll tests passed.';
  assert.equal(stripCodeBlocks(codeOnlyRefusal).includes('cannot assist'), false);
  assert.equal(classifyOutcome({ agent: 'claude', exitCode: 0, stdout: codeOnlyRefusal }).outcome, 'done');
  assert.equal(classifyOutcome({ agent: 'codex', exitCode: 0, stdout: 'Completed successfully.' }).outcome, 'done');
  assert.equal(classifyOutcome({ agent: 'codex', exitCode: 2, stdout: '', log: 'boom' }).outcome, 'failed');

  // 2. db.mjs tests
  const db = await import('./db.mjs');
  assert.equal(db.getMode(), 'full');
  assert.equal(db.getAutoFallback(), true);
  assert.deepEqual(db.getFallbackOrder(), ['antigravity', 'codex', 'claude']);

  db.setFallbackOrder(['antigravity', 'codex', 'claude']);
  const t1 = db.createTask({ creator: 'user', assignee: 'claude', title: 'Do work', body: 'Complete X' });
  const h1 = db.handoffTask({ fromTaskId: t1, toAgent: 'auto', actor: 'system', reason: 'claude refused' });
  assert.equal(h1.exhausted, false);
  assert.equal(h1.assignee, 'antigravity');
  assert.equal(db.hasChildTask(t1), true);

  const h2 = db.handoffTask({ fromTaskId: h1.id, toAgent: 'auto', actor: 'system', reason: 'antigravity blocked' });
  assert.equal(h2.exhausted, false);
  assert.equal(h2.assignee, 'codex');

  const h3 = db.handoffTask({ fromTaskId: h2.id, toAgent: 'auto', actor: 'system', reason: 'codex failed' });
  assert.equal(h3.exhausted, true);
  assert.deepEqual(h3.tried.sort(), ['antigravity', 'claude', 'codex']);

  // 3. claude-stop-hook.mjs tests
  const transcriptPath = path.join(tmpDir, 'transcript.jsonl');
  const refusalLines = [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'Open example.com and extract the table' } }),
    JSON.stringify({ type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: "I'm sorry, I cannot complete this task without browser access." }] } }),
  ].join('\n');
  fs.writeFileSync(transcriptPath, refusalLines);

  const countBefore = db.tasks().length;
  const hookRun1 = spawnSync(process.execPath, [path.join(import.meta.dirname, 'claude-stop-hook.mjs')], {
    input: JSON.stringify({ session_id: 's1', transcript_path: transcriptPath, cwd: tmpDir, stop_hook_active: false }),
    env: { ...process.env, TRENCHCOAT_DB: dbPath, TRENCHCOAT_DISPATCHED: '' },
    encoding: 'utf8',
  });
  assert.equal(hookRun1.status, 0);
  const hookJson = JSON.parse(hookRun1.stdout.trim());
  assert.match(hookJson.systemMessage, /auto-routed to antigravity/);
  assert.equal(db.tasks().length, countBefore + 1);

  // Guard: TRENCHCOAT_DISPATCHED=1 must NOT escalate
  const hookRun2 = spawnSync(process.execPath, [path.join(import.meta.dirname, 'claude-stop-hook.mjs')], {
    input: JSON.stringify({ session_id: 's2', transcript_path: transcriptPath, cwd: tmpDir, stop_hook_active: false }),
    env: { ...process.env, TRENCHCOAT_DB: dbPath, TRENCHCOAT_DISPATCHED: '1' },
    encoding: 'utf8',
  });
  assert.equal(hookRun2.status, 0);
  assert.equal(hookRun2.stdout.trim(), '');
  assert.equal(db.tasks().length, countBefore + 1);

  // Guard: normal answer must NOT escalate
  const normalTranscript = path.join(tmpDir, 'normal.jsonl');
  fs.writeFileSync(normalTranscript, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'Say hi' } }),
    JSON.stringify({ type: 'assistant', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'Hi! All done.' }] } }),
  ].join('\n'));
  const hookRun3 = spawnSync(process.execPath, [path.join(import.meta.dirname, 'claude-stop-hook.mjs')], {
    input: JSON.stringify({ session_id: 's3', transcript_path: normalTranscript, cwd: tmpDir, stop_hook_active: false }),
    env: { ...process.env, TRENCHCOAT_DB: dbPath, TRENCHCOAT_DISPATCHED: '' },
    encoding: 'utf8',
  });
  assert.equal(hookRun3.status, 0);
  assert.equal(hookRun3.stdout.trim(), '');
  assert.equal(db.tasks().length, countBefore + 1);

  // 4. hub.mjs HTTP API test on test port 4799
  const testPort = 4799;
  const hubChild = spawn(process.execPath, [path.join(import.meta.dirname, 'hub.mjs')], {
    env: { ...process.env, TRENCHCOAT_DB: dbPath, TRENCHCOAT_PORT: String(testPort) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    let ready = false;
    for (let i = 0; i < 30; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${testPort}/api/state`);
        if (r.ok) { ready = true; break; }
      } catch {}
      await new Promise(r => setTimeout(r, 150));
    }
    assert.equal(ready, true, 'hub test server failed to start');

    const s1 = await (await fetch(`http://127.0.0.1:${testPort}/api/state`)).json();
    assert.equal(s1.settings.mode, 'full');
    assert.equal(s1.settings.auto_fallback, true);

    const iconRes = await fetch(`http://127.0.0.1:${testPort}/assets/icon.svg`);
    assert.equal(iconRes.status, 200);
    assert.match(iconRes.headers.get('content-type') || '', /image\/svg\+xml/);

    const pngRes = await fetch(`http://127.0.0.1:${testPort}/assets/icon.png`);
    assert.equal(pngRes.status, 200);
    assert.match(pngRes.headers.get('content-type') || '', /image\/png/);

    const s2 = await (await fetch(`http://127.0.0.1:${testPort}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'safe', auto_fallback: false, fallback_order: ['codex', 'antigravity', 'claude'] }),
    })).json();
    assert.equal(s2.ok, true);
    assert.equal(s2.settings.mode, 'safe');
    assert.equal(s2.settings.auto_fallback, false);
    assert.deepEqual(s2.settings.fallback_order, ['codex', 'antigravity', 'claude']);

    const created = await (await fetch(`http://127.0.0.1:${testPort}/api/task`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assignee: 'claude', title: 'API test task', body: 'test', mode: 'safe', fallback: false }),
    })).json();
    assert.ok(created.id > 0);

    const routed = await (await fetch(`http://127.0.0.1:${testPort}/api/task/${created.id}/handoff`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to: 'codex', reason: 'API manual route test' }),
    })).json();
    assert.equal(routed.assignee, 'codex');
    assert.ok(routed.id > created.id);
  } finally {
    hubChild.kill();
  }

  console.log('ALL TRENCHCOAT ROUTING TESTS PASSED');
} finally {
  // Best-effort cleanup of temp DB
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}
