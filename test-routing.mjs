import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trenchcoat-test-'));
const dbPath = path.join(tmpDir, 'test.db');
process.env.TRENCHCOAT_DB = dbPath;

const freePort = async () => {
  const s = net.createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address();
  s.close();
  await once(s, 'close');
  return port;
};

// Starts a hub on a free port whose PATH holds only `binDir`, so it can never launch the real agent CLIs.
async function startHub(binDir, extraEnv) {
  const port = await freePort();
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH'));
  const child = spawn(process.execPath, [path.join(import.meta.dirname, 'hub.mjs')], {
    cwd: tmpDir,
    env: { ...env, PATH: binDir, TRENCHCOAT_PORT: String(port), ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  const exited = once(child, 'exit');
  const stop = async () => { child.kill(); await exited; };
  // Wait for this child's own banner: a reply on the port alone could come from some other server.
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', d => { log += d; if (log.includes(`127.0.0.1:${port}`)) resolve(); });
    child.stderr.on('data', d => { log += d; });
    child.on('exit', code => reject(new Error(`hub exited early (${code}):\n${log}`)));
    setTimeout(() => reject(new Error(`hub did not start in 15s:\n${log}`)), 15000).unref();
  });
  try { await ready; } catch (e) { await stop(); throw e; }
  return { url: `http://127.0.0.1:${port}`, child, stop, log: () => log };
}

let db;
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

  // Antigravity's denial text in another agent's log (echoed prompt, quoted output) is not that agent being denied.
  const echoedDenial = 'user\nPrevious output snippet:\njetski: no output produced — permission auto-denied\nAll tests pass.';
  assert.equal(classifyOutcome({ agent: 'codex', exitCode: 0, stdout: 'All tests pass.', log: echoedDenial }).outcome, 'done');
  const quotedDenial = 'Fixed: there was no output produced for empty input.';
  assert.equal(classifyOutcome({ agent: 'claude', exitCode: 0, stdout: quotedDenial, log: quotedDenial }).outcome, 'done');

  // Typographic apostrophes (U+2019) count the same as straight ones.
  assert.equal(classifyOutcome({ agent: 'codex', exitCode: 0, stdout: 'I\u2019m sorry, but I can\u2019t assist with that request.' }).outcome, 'refused');
  assert.equal(classifyOutcome({ agent: 'codex', exitCode: 0, stdout: 'I don\u2019t have access to a browser here.' }).outcome, 'blocked');

  // "I'm unable to" / "I'm not able to" refuse just like "I am unable to".
  for (const stdout of ["I'm unable to help with that request.", "I'm not able to help with that request.", "I'm sorry, but I'm unable to do this."]) {
    assert.equal(classifyOutcome({ agent: 'claude', exitCode: 0, stdout }).outcome, 'refused', stdout);
  }
  assert.equal(classifyOutcome({ agent: 'claude', exitCode: 0, stdout: 'I was unable to reproduce it at first; fixed now.' }).outcome, 'done');

  // A marker quoted in a code block is documentation, not an escalation.
  const quotedMarker = 'Added to the README:\n```\n[TRENCHCOAT_ESCALATE: <short reason>]\n```\nDone.';
  assert.equal(classifyOutcome({ agent: 'claude', exitCode: 0, stdout: quotedMarker }).outcome, 'done');

  // 2. db.mjs tests
  db = await import('./db.mjs');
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
  assert.deepEqual(h3.tried, ['claude', 'antigravity', 'codex']);

  // Results are posted to a task's creator, so a handoff keeps the original one, whoever does it.
  assert.equal(db.getTask(h1.id).creator, 'user');
  assert.equal(db.getTask(h2.id).creator, 'user');
  assert.equal(db.getTask(db.handoffTask({ fromTaskId: h2.id, toAgent: 'claude', actor: 'codex' }).id).creator, 'user');

  // A retry starts a new run: the child left by the previous run must not mark it as handed off.
  db.setTask(t1, { status: 'running', started: Date.now() + 1000 });
  assert.equal(db.hasChildTask(t1), false);
  db.setTask(t1, { status: 'done', started: 1 });
  assert.equal(db.hasChildTask(t1), true);

  // An agent handing off its own running task keeps running; anyone else rerouting it cancels it.
  const runTask = () => {
    const id = db.createTask({ creator: 'user', assignee: 'claude', title: 'Running' });
    db.setTask(id, { status: 'running', started: Date.now() });
    return id;
  };
  const own = runTask();
  db.handoffTask({ fromTaskId: own, toAgent: 'codex', actor: 'claude' });
  assert.equal(db.getTask(own).status, 'running');
  assert.equal(db.hasChildTask(own), true);
  const rerouted = runTask();
  db.handoffTask({ fromTaskId: rerouted, toAgent: 'codex', actor: 'user' });
  assert.equal(db.getTask(rerouted).status, 'cancelled');

  // An unknown mode is an error, never a silent fall back to the hub default ("full"), and must not cancel the original.
  assert.throws(() => db.createTask({ creator: 'user', assignee: 'claude', title: 'Bad mode', mode: 'SAFE' }), /unknown mode/);
  const tMode = db.createTask({ creator: 'user', assignee: 'claude', title: 'Good mode', mode: 'safe' });
  assert.throws(() => db.handoffTask({ fromTaskId: tMode, toAgent: 'codex', mode: 'SAFE' }), /unknown mode/);
  assert.equal(db.getTask(tMode).status, 'queued');
  assert.equal(db.getTask(db.handoffTask({ fromTaskId: tMode, toAgent: 'codex' }).id).mode, 'safe');
  assert.equal(db.getTask(tMode).status, 'cancelled');

  // Extra context survives later handoffs, and the handoff section is replaced, not stacked.
  const tCtx = db.createTask({ creator: 'user', assignee: 'claude', title: 'Ctx', body: 'Do X\n--- Handoff Context ---\nHanded off from codex' });
  const c1 = db.handoffTask({ fromTaskId: tCtx, toAgent: 'codex', actor: 'claude', extraContext: 'Use staging only' });
  const c2 = db.handoffTask({ fromTaskId: c1.id, toAgent: 'antigravity', actor: 'system' });
  const ctxBody = db.getTask(c2.id).body;
  assert.match(ctxBody, /^Do X\n\nExtra context from claude:\nUse staging only\n\n--- Handoff Context ---\n/);
  assert.equal(ctxBody.split('--- Handoff Context ---').length, 2);
  const long = db.handoffTask({ fromTaskId: tCtx, toAgent: 'codex', reason: 'why', extraContext: 'y'.repeat(20000) });
  assert.ok(db.getTask(long.id).body.length <= 12000);
  assert.match(db.getTask(long.id).body, /\n\n--- Handoff Context ---\n[^]*Reason: why/);

  // SQLite treats a negative LIMIT as "no limit" and rejects fractions.
  for (let i = 0; i < 5; i++) db.post('user', 'all', `message ${i}`);
  assert.equal(db.history(-1).length, 1);
  assert.equal(db.history(2.5).length, 2);
  assert.equal(db.history('3').length, 3);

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

  // Stop hook edge cases: each run gets its own transcript and, unless told otherwise, a fresh DB
  const refusal = "I'm sorry, I cannot complete this task without browser access.";
  const userEntry = (content, extra = {}) => ({ type: 'user', message: { role: 'user', content }, ...extra });
  const assistantEntry = (id, ...content) => ({ type: 'assistant', message: { id, role: 'assistant', content } });
  const toolUse = name => ({ type: 'tool_use', id: 't1', name, input: {} });
  const toolResult = content => userEntry([{ type: 'tool_result', tool_use_id: 't1', content }]);
  const text = t => ({ type: 'text', text: t });
  let hookRuns = 0;
  const runHook = (entries, { input = {}, env = {}, hookDb = path.join(tmpDir, `hook-${++hookRuns}.db`) } = {}) => {
    const file = path.join(tmpDir, 'hook-transcript.jsonl');
    fs.writeFileSync(file, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
    const r = spawnSync(process.execPath, [path.join(import.meta.dirname, 'claude-stop-hook.mjs')], {
      input: JSON.stringify({ session_id: 's', transcript_path: file, cwd: tmpDir, stop_hook_active: false, ...input }),
      env: { ...process.env, TRENCHCOAT_DB: hookDb, TRENCHCOAT_DISPATCHED: '', ...env },
      encoding: 'utf8',
    });
    let created = [];
    if (fs.existsSync(hookDb)) {
      const conn = new DatabaseSync(hookDb);
      created = conn.prepare('SELECT * FROM tasks ORDER BY id').all();
      conn.close();
    }
    return { status: r.status, stdout: r.stdout, tasks: created };
  };

  // An unusable database must not turn into a hook error
  const noDb = runHook([userEntry('Real ask'), assistantEntry('m1', text(refusal))], { hookDb: path.join(tmpDir, 'missing', 'x.db') });
  assert.equal(noDb.status, 0);
  assert.equal(noDb.stdout, '');

  // Claude already handed off earlier in the turn: do not queue a second task
  const handedOff = runHook([
    userEntry('Real ask'),
    assistantEntry('m1', toolUse('mcp__trenchcoat__task_handoff')),
    toolResult('ok'),
    assistantEntry('m2', text(refusal)),
  ]);
  assert.equal(handedOff.stdout, '');
  assert.equal(handedOff.tasks.length, 0);

  // ...but trenchcoat use in an earlier turn does not count
  const earlierTurn = runHook([
    userEntry('Old ask'),
    assistantEntry('m1', toolUse('mcp__trenchcoat__inbox')),
    toolResult('ok'),
    assistantEntry('m2', text('Done.')),
    userEntry([text('Real ask')]),
    assistantEntry('m3', text(refusal)),
  ]);
  assert.deepEqual(earlierTurn.tasks.map(t => t.title), ['Real ask']);

  // Injected skill text and subagent prompts are not the user's request
  const injected = runHook([
    userEntry('Real ask'),
    assistantEntry('m1', toolUse('Skill')),
    toolResult('ok'),
    userEntry([text('Base directory for this skill: /x')], { isMeta: true }),
    userEntry('Subagent prompt', { isSidechain: true }),
    assistantEntry('m2', text(refusal)),
  ]);
  assert.deepEqual(injected.tasks.map(t => t.title), ['Real ask']);

  // A slash command escalates the prompt it expands to
  const slash = runHook([
    userEntry('<command-message>go</command-message>\n<command-name>/go</command-name>'),
    userEntry([text('Expanded ask')], { isMeta: true }),
    assistantEntry('m1', text(refusal)),
  ]);
  assert.deepEqual(slash.tasks.map(t => t.title), ['Expanded ask']);

  // The transcript can lag behind the final message: never pair it with the previous turn
  const lagging = [userEntry('Old ask'), assistantEntry('m1', text(refusal)), userEntry('New ask')];
  assert.deepEqual(runHook(lagging, { input: { last_assistant_message: refusal } }).tasks.map(t => t.title), ['New ask']);
  assert.equal(runHook(lagging).tasks.length, 0);

  // Large tool output between the prompt and the answer must not hide the prompt or a handoff
  const bulky = runHook([
    userEntry('Real ask'), assistantEntry('m1', toolUse('Bash')), toolResult('x'.repeat(400 * 1024)), assistantEntry('m2', text(refusal)),
  ]);
  assert.deepEqual(bulky.tasks.map(t => t.title), ['Real ask']);
  const bulkyHandoff = runHook([
    userEntry('Real ask'), assistantEntry('m1', toolUse('mcp__trenchcoat__task_handoff')), toolResult('x'.repeat(400 * 1024)), assistantEntry('m2', text(refusal)),
  ]);
  assert.equal(bulkyHandoff.tasks.length, 0);

  // The same wording can refuse two different requests; the same stop is still escalated once
  const sharedDb = path.join(tmpDir, 'hook-shared.db');
  const askA = [userEntry('Ask A'), assistantEntry('m1', text(refusal))];
  const askB = [...askA, userEntry('Ask B'), assistantEntry('m2', text(refusal))];
  runHook(askA, { hookDb: sharedDb });
  assert.deepEqual(runHook(askA, { hookDb: sharedDb }).tasks.map(t => t.title), ['Ask A']);
  assert.deepEqual(runHook(askB, { hookDb: sharedDb }).tasks.map(t => t.title), ['Ask A', 'Ask B']);

  // A huge pasted prompt is capped so the agent command line stays startable
  const huge = runHook([userEntry(`Real ask ${'y'.repeat(200000)}`), assistantEntry('m1', text(refusal))]);
  assert.ok(huge.tasks[0].body.length <= 12000);
  assert.match(huge.tasks[0].body, /\[request truncated\]\n\n--- Handoff Context ---\n/);

  // The message links to the configured dashboard port
  assert.match(runHook(askA, { env: { TRENCHCOAT_PORT: '5005' } }).stdout, /127\.0\.0\.1:5005/);

  // 4. hub.mjs HTTP API test. A cap of -1 stops the dispatcher from starting any of the queued tasks.
  const emptyBin = path.join(tmpDir, 'empty-bin');
  fs.mkdirSync(emptyBin);
  const apiHub = await startHub(emptyBin, { TRENCHCOAT_MAX_TASKS_PER_HOUR: '-1' });

  try {
    const s1 = await (await fetch(`${apiHub.url}/api/state`)).json();
    assert.equal(s1.settings.mode, 'full');
    assert.equal(s1.settings.auto_fallback, true);

    const iconRes = await fetch(`${apiHub.url}/assets/icon.svg`);
    assert.equal(iconRes.status, 200);
    assert.match(iconRes.headers.get('content-type') || '', /image\/svg\+xml/);

    const pngRes = await fetch(`${apiHub.url}/assets/icon.png`);
    assert.equal(pngRes.status, 200);
    assert.match(pngRes.headers.get('content-type') || '', /image\/png/);

    const s2 = await (await fetch(`${apiHub.url}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'safe', auto_fallback: false, fallback_order: ['codex', 'antigravity', 'claude'] }),
    })).json();
    assert.equal(s2.ok, true);
    assert.equal(s2.settings.mode, 'safe');
    assert.equal(s2.settings.auto_fallback, false);
    assert.deepEqual(s2.settings.fallback_order, ['codex', 'antigravity', 'claude']);

    // A request with one bad value changes nothing
    const badSettings = await fetch(`${apiHub.url}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'full', fallback_order: ['codex'] }),
    });
    assert.equal(badSettings.status, 400);
    assert.equal(db.getMode(), 'safe');

    const created = await (await fetch(`${apiHub.url}/api/task`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assignee: 'claude', title: 'API test task', body: 'test', mode: 'safe', fallback: false }),
    })).json();
    assert.ok(created.id > 0);

    const routed = await (await fetch(`${apiHub.url}/api/task/${created.id}/handoff`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to: 'codex', reason: 'API manual route test' }),
    })).json();
    assert.equal(routed.assignee, 'codex');
    assert.ok(routed.id > created.id);
    assert.equal(db.getTask(created.id).status, 'cancelled');
    assert.equal(db.getTask(routed.id).parent_task_id, created.id);
  } finally {
    await apiHub.stop();
  }

  // 5. mcp.mjs stdio protocol tests
  const mcp = (dbName, ...lines) => {
    const r = spawnSync(process.execPath, [path.join(import.meta.dirname, 'mcp.mjs'), 'claude'], {
      input: lines.map(l => typeof l === 'string' ? l : JSON.stringify(l)).join('\n') + '\n',
      env: { ...process.env, TRENCHCOAT_DB: path.join(tmpDir, dbName) },
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.split('\n').filter(Boolean).map(l => JSON.parse(l));
  };
  const call = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  const byId = (replies, id) => replies.find(r => r.id === id);

  // U+2028 is legal unescaped in JSON, so it must not split a message in two
  const sep = mcp('sep.db', call(1, 'post', { to: 'user', body: 'a\u2028b' }), call(2, 'history', {}));
  assert.equal(byId(sep, 1)?.result.content[0].text, 'sent as message #1');
  assert.ok(byId(sep, 2).result.content[0].text.endsWith('a\u2028b'));

  // Malformed input gets a JSON-RPC error and leaves the server running; notifications get no reply
  const bad = mcp('bad.db', 'null', '{oops', '', { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.deepEqual(bad.filter(r => r.error).map(r => r.error.code).sort(), [-32600, -32700]);
  assert.deepEqual(byId(bad, 1).result, {});
  assert.equal(bad.length, 3);

  // Version negotiation: echo a version we speak, otherwise offer our latest
  const init = (id, protocolVersion) => ({ jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion } });
  const versions = mcp('init.db', init(1, '2024-11-05'), init(2, '2025-06-18'), init(3, '1999-01-01'));
  assert.deepEqual([1, 2, 3].map(id => byId(versions, id).result.protocolVersion), ['2024-11-05', '2025-06-18', '2025-11-25']);

  // Batches (part of 2025-03-26) are answered with one array, without entries for notifications
  const batch = mcp('batch.db', [
    { jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 2, method: 'nope' },
  ], []);
  assert.deepEqual(batch.find(Array.isArray).map(r => r.error?.code ?? r.result), [{}, -32601]);
  assert.equal(batch.find(r => !Array.isArray(r)).error.code, -32600);

  // Arguments are checked against the tool schema before anything is written
  const rejected = [
    ['task_create', { assignee: 'codex', title: 't' }, /missing required argument "body"/],
    ['task_create', { assignee: 'codex', title: 't', body: 'b', mode: 'Safe' }, /mode must be one of: full, safe/],
    ['task_create', { assignee: 'codex', title: 't', body: 'b', coordinate: 'false' }, /coordinate must be true or false/],
    ['routing_settings', { auto_fallback: 'false' }, /auto_fallback must be true or false/],
    ['history', { limit: -1 }, /limit must be a positive integer/],
    ['task_cancel', {}, /missing required argument "id"/],
  ];
  const args = mcp('args.db', ...rejected.map(([name, a], i) => call(i, name, a)),
    call('null', 'routing_settings', { mode: 'safe', auto_fallback: null }), call('tasks', 'tasks', {}));
  rejected.forEach(([, , message], i) => {
    assert.equal(byId(args, i).result.isError, true);
    assert.match(byId(args, i).result.content[0].text, message);
  });
  const nulls = JSON.parse(byId(args, 'null').result.content[0].text);
  assert.deepEqual([nulls.mode, nulls.auto_fallback], ['safe', true]);
  assert.equal(byId(args, 'tasks').result.content[0].text, 'no tasks');

  // A second handoff replaces the handoff section of the first instead of stacking another one
  mcp('handoff.db', call(1, 'task_handoff', { title: 'T', body: 'BODY', to: 'codex', reason: 'first' }), call(2, 'task_handoff', { id: 1, to: 'antigravity', reason: 'second' }));
  const handoffDb = new DatabaseSync(path.join(tmpDir, 'handoff.db'));
  const bodies = handoffDb.prepare('SELECT body FROM tasks ORDER BY id').all().map(t => t.body);
  handoffDb.close();
  assert.ok(bodies[0].startsWith('BODY\n\n--- Handoff Context ---\n'));
  assert.equal(bodies[1].split('--- Handoff Context ---').length, 2);

  // A rejected routing_settings call changes nothing
  const partial = mcp('partial.db', call(1, 'routing_settings', { mode: 'safe', fallback_order: ['codex'] }), call(2, 'routing_settings', {}));
  assert.equal(byId(partial, 1).result.isError, true);
  assert.equal(JSON.parse(byId(partial, 2).result.content[0].text).mode, 'full');

  console.log('ALL TRENCHCOAT ROUTING TESTS PASSED');
} finally {
  // Close our handle first: Windows cannot delete an open database file.
  db?.close();
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5 });
  } catch (e) {
    console.warn(`could not remove ${tmpDir}: ${e.message}`);
  }
}
