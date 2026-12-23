#!/usr/bin/env node
// Trenchcoat hub: dashboard + dispatcher. Run: node hub.mjs  ->  http://127.0.0.1:4747
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import * as hub from './db.mjs';
import { classifyOutcome } from './detect.mjs';

const PORT = Number(process.env.TRENCHCOAT_PORT) || 4747;
// Cost guard: agents can create tasks for each other, so cap how many the hub will start per hour.
const MAX_PER_HOUR = Number(process.env.TRENCHCOAT_MAX_TASKS_PER_HOUR) || 30;

// How each agent is woken for a task, keyed by mode ('full' or 'safe').
function buildRunner(t, textPrompt) {
  const mode = t.mode === 'safe' ? 'safe' : 'full';
  if (t.assignee === 'claude') {
    return mode === 'full'
      ? { cmd: 'claude', args: ['-p', '--dangerously-skip-permissions', '--chrome', '--allowedTools', 'mcp__trenchcoat'], stdin: textPrompt }
      : { cmd: 'claude', args: ['-p', '--permission-mode', 'acceptEdits', '--allowedTools', 'mcp__trenchcoat'], stdin: textPrompt };
  }
  if (t.assignee === 'codex') {
    return mode === 'full'
      ? {
          cmd: 'codex',
          args: [
            'exec', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox',
            '-c', 'mcp_servers.trenchcoat.default_tools_approval_mode="approve"',
            '-c', 'mcp_servers.node_repl.default_tools_approval_mode="approve"',
            '-',
          ],
          stdin: textPrompt,
        }
      : {
          cmd: 'codex',
          args: ['exec', '--skip-git-repo-check', '--sandbox', 'workspace-write',
            '-c', 'mcp_servers.trenchcoat.default_tools_approval_mode="approve"',
            // Codex does not pass its own environment on to MCP servers; mcp.mjs needs this to keep subtasks safe.
            '-c', `mcp_servers.trenchcoat.env.TRENCHCOAT_TASK_ID="${t.id}"`, '-'],
          stdin: textPrompt,
        };
  }
  if (t.assignee === 'antigravity') {
    return mode === 'full'
      ? { cmd: 'agy', args: ['--dangerously-skip-permissions', '--mode', 'auto', '-p', textPrompt] }
      : { cmd: 'agy', args: ['--mode', 'accept-edits', '--settings', '{"permissions":{"allow":["mcp(trenchcoat/*)"]}}', '-p', textPrompt] };
  }
  throw new Error(`unknown assignee: ${t.assignee}`);
}

const LIMITS = {
  full: {
    claude: 'Full capability mode: you can read/edit files, run shell commands, use MCP tools, and drive the local Chrome browser (--chrome).',
    codex: 'Full capability mode (ChatGPT / Codex): you have unrestricted file/shell access plus bundled browser & computer-use tools (node_repl / cua_repl) and MCP tools.',
    antigravity: 'Full capability mode: you can read/edit files, run shell commands, and use all configured CLI & MCP tools.',
  },
  safe: {
    claude: 'Safe mode: you can read and edit files in the working folder; most shell commands are denied.',
    codex: 'Safe mode: your sandbox is workspace-write/read-only depending on host policy. If blocked from writing, put the full content in your final answer or hand off.',
    antigravity: 'Safe mode: you can read and edit files in the working folder. Do NOT run shell commands: one attempt ends your run with no output.',
  },
};

function teamSummary(mode) {
  const m = mode === 'safe' ? 'safe' : 'full';
  return hub.AGENTS.map(a => `- ${a}: ${LIMITS[m][a]}`).join('\n');
}

const prompt = t => {
  const mode = t.mode === 'safe' ? 'safe' : 'full';
  return `You are "${t.assignee}", one of three AI agents (${hub.AGENTS.join(', ')}) sharing the Trenchcoat hub with a human user.

Task #${t.id} from ${t.creator}: ${t.title}

${t.body}

Use the trenchcoat MCP tools: inbox (messages for you), post (talk to another agent or the user), history (the shared board), task_handoff (route this task to another agent).
${LIMITS[mode][t.assignee]}
If you refuse, lack a required tool/browser capability, or cannot complete this task, either call task_handoff(id=${t.id}, to="auto", reason="...") or begin your reply with [TRENCHCOAT_ESCALATE: <short reason>].
${t.coordinate ? `You are the COORDINATOR for this task: split it into subtasks, delegate them to the other agents with task_create (they see only what you write in the task), follow each with task_wait, steer with post or task_cancel, then merge the results. Capabilities in ${mode} mode:\n${teamSummary(mode)}\n` : ''}Your final answer is recorded as the task result and sent to ${hub.replyTo(t)}.`;
};

const running = new Map(); // agent -> { id, child, out, log }
let capWarned = false;

// Stops an agent and everything it started. Off Windows each agent leads its own process group (see detached below).
function kill(child) {
  if (process.platform === 'win32') return spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  try { process.kill(-child.pid); } catch {} // already gone
}

function start(t) {
  const { cmd, args, stdin } = buildRunner(t, prompt(t));
  const cwd = t.cwd && fs.existsSync(t.cwd) ? t.cwd : process.cwd();
  const env = { ...process.env, TRENCHCOAT_DISPATCHED: '1', TRENCHCOAT_TASK_ID: String(t.id) };
  const r = { id: t.id, child: null, out: '', log: '' };
  running.set(t.assignee, r);

  const finish = (code, note) => {
    if (running.get(t.assignee) !== r) return;
    running.delete(t.assignee);

    const cls = classifyOutcome({ agent: t.assignee, exitCode: code, stdout: r.out, log: r.log || note });
    const status = cls.outcome === 'done' ? 'done' : cls.outcome === 'refused' ? 'refused' : 'failed';
    const result = ((cls.outcome === 'done' && r.out.trim()) || r.out.trim() || r.log.trim() || note || `exit code ${code}`).slice(-20000);
    // One transaction: a cancel or handoff from another process lands before it or finds the task finished.
    hub.tx(() => record(cls, status, result));
  };

  const record = (cls, status, result) => {
    const current = hub.getTask(t.id);
    if (current?.status === 'queued') return; // cancelled and retried while this run was being stopped
    // Checked first: rerouting a running task also cancels it, so that dispatch() stops the agent.
    if (hub.hasChildTask(t.id)) {
      const result = (r.out.trim() || r.log.trim() || 'handed off by agent').slice(-20000);
      hub.setTask(t.id, { status: 'handed_off', result, failure_reason: r.routedByUser ? 'user_routed' : 'agent_handed_off', finished: Date.now() });
      console.log(`task #${t.id} (${t.assignee}) handed_off`);
      return;
    }

    if (current?.status === 'cancelled') {
      const result = (r.out.trim() || r.log.trim() || 'cancelled').slice(-20000);
      hub.setTask(t.id, { status: 'cancelled', result, finished: Date.now() });
      hub.post(t.assignee, hub.replyTo(t), `Task #${t.id} "${t.title}" cancelled:\n${result.slice(-4000)}`, t.id);
      console.log(`task #${t.id} (${t.assignee}) cancelled`);
      return;
    }

    hub.setTask(t.id, { status, result, failure_reason: cls.reason, finished: Date.now() });
    hub.post(t.assignee, hub.replyTo(t), `Task #${t.id} "${t.title}" ${status}${cls.reason ? ` (${cls.reason})` : ''}:\n${result.slice(-4000)}`, t.id);
    console.log(`task #${t.id} (${t.assignee}) ${status}${cls.reason ? ` [${cls.reason}]` : ''}`);

    if (cls.outcome !== 'done' && t.fallback && hub.getAutoFallback()) {
      const res = hub.handoffTask({
        fromTaskId: t.id,
        toAgent: 'auto',
        actor: 'system',
        reason: `${t.assignee} ${cls.outcome}${cls.reason ? ` (${cls.reason})` : ''}`,
      });
      if (res.exhausted) {
        hub.post('system', 'user', `Task #${t.id} "${t.title}" failed/refused across all agents (${res.tried.join(' -> ')}).`, t.id);
      }
    }
  };

  // spawn() throws rather than emitting 'error' for some failures, e.g. cwd is a file or the prompt is too long for argv.
  let child;
  try {
    child = r.child = spawn(cmd, args, { cwd, env, windowsHide: true, detached: process.platform !== 'win32' });
  } catch (e) {
    return finish(1, `could not start ${cmd}: ${e.message}`);
  }
  child.on('error', e => finish(1, `could not start ${cmd}: ${e.message}`));
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', d => { r.out += d; r.log += d; });
  child.stderr.on('data', d => { r.log += d; });
  child.stdin.on('error', () => {});
  child.stdin.end(stdin ?? '');
  child.on('close', code => finish(code ?? 1, `exit code ${code}`));
  // 'close' waits for every holder of the output pipes. A server the agent left in the background keeps them open for good.
  child.on('exit', code => setTimeout(finish, 2000, code ?? 1, `exit code ${code}`));
  console.log(`task #${t.id} -> ${t.assignee} [${t.mode || 'full'}]: ${t.title}`);
}

function dispatch() {
  for (const r of running.values()) if (hub.getTask(r.id)?.status !== 'running') kill(r.child);
  for (const agent of hub.AGENTS) {
    if (running.has(agent)) continue;
    const t = hub.nextQueued(agent);
    if (!t) continue;
    if (hub.startedSince(Date.now() - 3600e3) >= MAX_PER_HOUR) {
      if (!capWarned) hub.post('system', 'all', `Hourly cap of ${MAX_PER_HOUR} task runs reached; queued tasks wait. Raise TRENCHCOAT_MAX_TASKS_PER_HOUR to change it.`);
      capWarned = true;
      return;
    }
    capWarned = false;
    if (hub.claimTask(t.id)) start(t);
  }
}

const state = () => {
  const settings = hub.getAllSettings();
  return {
    coordinator: settings.coordinator,
    settings,
    messages: hub.history(300),
    tasks: hub.tasks().map(t => ({ ...t, live: [...running.values()].find(r => r.id === t.id)?.log.slice(-3000) })),
    agents: hub.AGENTS.map(name => ({
      name,
      last_seen: hub.agents().find(a => a.name === name)?.last_seen ?? null,
      running: running.get(name)?.id ?? null,
    })),
  };
};

const json = (res, code, obj) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
};

const readBody = req => new Promise((resolve, reject) => {
  let s = '';
  req.setEncoding('utf8');
  req.on('data', d => { if (s.length > 1e6) return; s += d; if (s.length > 1e6) reject(new Error('body too large')); });
  req.on('end', () => resolve(s));
  req.on('error', reject);
});

const server = http.createServer(async (req, res) => {
  // Local only: refuse other hosts (DNS rebinding) and other sites' pages (CSRF) - this API can start agents.
  const hosts = [`127.0.0.1:${PORT}`, `localhost:${PORT}`];
  const { origin } = req.headers;
  if (!hosts.includes(req.headers.host) || (origin && !hosts.some(h => origin === `http://${h}`)))
    return json(res, 403, { error: 'forbidden' });

  try {
    const { pathname } = new URL(req.url, 'http://x');
    if (req.method === 'GET' && pathname === '/') {
      // No framing: a click on the dashboard can start agents, so another site must not overlay it.
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY', 'content-security-policy': "frame-ancestors 'none'" });
      return res.end(fs.readFileSync(path.join(import.meta.dirname, 'dashboard.html')));
    }
    if (req.method === 'GET' && (pathname === '/assets/icon.svg' || pathname === '/favicon.ico')) {
      const iconPath = path.join(import.meta.dirname, 'assets', 'icon.svg');
      if (fs.existsSync(iconPath)) {
        res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=3600' });
        return res.end(fs.readFileSync(iconPath));
      }
    }
    if (req.method === 'GET' && pathname === '/assets/icon.png') {
      const iconPath = path.join(import.meta.dirname, 'assets', 'icon.png');
      if (fs.existsSync(iconPath)) {
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=3600' });
        return res.end(fs.readFileSync(iconPath));
      }
    }
    if (req.method === 'GET' && pathname === '/api/state') return json(res, 200, state());
    if (req.method === 'POST') {
      if (!/^application\/json/.test(req.headers['content-type'] ?? '')) return json(res, 415, { error: 'send application/json' });
      const body = JSON.parse(await readBody(req) || '{}');
      if (pathname === '/api/post') return json(res, 200, { id: hub.post('user', body.to, body.body) });
      if (pathname === '/api/coordinator') { hub.setCoordinator(body.agent); return json(res, 200, { ok: true, settings: hub.getAllSettings() }); }
      if (pathname === '/api/settings') {
        hub.tx(() => { // a rejected value must not leave the others applied
          if (body.coordinator !== undefined) hub.setCoordinator(body.coordinator);
          if (body.mode !== undefined) hub.setMode(body.mode);
          if (body.auto_fallback !== undefined) hub.setAutoFallback(Boolean(body.auto_fallback));
          if (body.fallback_order !== undefined) hub.setFallbackOrder(body.fallback_order);
          if (body.hook_auto_escalate !== undefined) hub.setHookAutoEscalate(Boolean(body.hook_auto_escalate));
        });
        return json(res, 200, { ok: true, settings: hub.getAllSettings() });
      }
      if (pathname === '/api/task') return json(res, 200, { id: hub.createTask({ ...body, creator: 'user' }) });

      const hm = pathname.match(/^\/api\/task\/(\d+)\/handoff$/);
      if (hm) {
        const result = hub.handoffTask({
          fromTaskId: Number(hm[1]),
          toAgent: body.to || 'auto',
          actor: 'user',
          reason: body.reason || 'Routed by user from dashboard',
          extraContext: body.extraContext || '',
          mode: body.mode || null,
        });
        if (result.exhausted) return json(res, 409, { error: `All agents already tried (${result.tried.join(' -> ')})`, ...result });
        for (const r of running.values()) if (r.id === Number(hm[1])) r.routedByUser = true;
        return json(res, 200, result);
      }

      const m = pathname.match(/^\/api\/task\/(\d+)\/(cancel|retry)$/);
      if (m && m[2] === 'cancel') return json(res, 200, { ok: hub.cancelTask(m[1]) });
      if (m) {
        const t = hub.getTask(m[1]);
        if (!t || ['queued', 'running'].includes(t.status)) return json(res, 409, { error: 'task is not finished' });
        hub.setTask(t.id, { status: 'queued', result: null, failure_reason: null, started: null, finished: null });
        return json(res, 200, { ok: true });
      }
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    json(res, 400, { error: e.message });
  }
});

// Only after listen succeeds: a second hub started by mistake must not fail the tasks of the one already running.
server.listen(PORT, '127.0.0.1', () => {
  hub.failOrphans();
  console.log(`Trenchcoat hub: http://127.0.0.1:${PORT}`);
  setInterval(dispatch, 1000);
});
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'])
  process.on(sig, () => { for (const r of running.values()) kill(r.child); process.exit(0); });
