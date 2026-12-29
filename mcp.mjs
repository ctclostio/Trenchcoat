#!/usr/bin/env node
// Trenchcoat MCP server (stdio). Each agent runs its own copy: node mcp.mjs <claude|codex|antigravity>
import * as hub from './db.mjs';

const me = process.argv[2];
if (!hub.AGENTS.includes(me)) {
  console.error(`usage: node mcp.mjs <${hub.AGENTS.join('|')}>`);
  process.exit(1);
}

// The hub names the task in the environment of the agents it starts. One working on a safe task must not get
// full access back by delegating, so its tasks stay safe.
const inSafeTask = () => hub.getTask(process.env.TRENCHCOAT_TASK_ID ?? 0)?.mode === 'safe';
const allowedMode = mode => {
  if (!inSafeTask()) return mode;
  if (mode === 'full') throw new Error('your task runs in safe mode, so you cannot use or set full mode');
  return 'safe';
};

const time = ts => new Date(ts).toLocaleTimeString();
const fmtMsg = m => `#${m.id} [${time(m.ts)}] ${m.sender} -> ${m.recipient}${m.task_id ? ` (task #${m.task_id})` : ''}: ${m.body}`;
const fmtTask = (t, full) => `#${t.id} [${t.status}${t.failure_reason ? `:${t.failure_reason}` : ''}] ${t.assignee} <- ${t.creator}: ${t.title}` +
  (full && t.body ? `\n${t.body}` : '') + (full && t.result ? `\n--- result ---\n${t.result}` : '');
const DONE = ['done', 'failed', 'cancelled', 'refused', 'handed_off'];
const str = (description, extra) => ({ type: 'string', description, ...extra });

const tools = {
  post: {
    description: 'Post a message on the shared board to another agent, the human user, or everyone.',
    props: { to: str('Recipient', { enum: hub.PARTIES }), body: str('Message text') },
    required: ['to', 'body'],
    run: a => `sent as message #${hub.post(me, a.to, a.body)}`,
  },
  inbox: {
    description: 'Read unread messages addressed to you or to all (marks them read). Check at the start of work and before finishing.',
    props: {},
    run: () => hub.inbox(me).map(fmtMsg).join('\n') || 'no new messages',
  },
  history: {
    description: 'Show the most recent messages on the shared board, whoever they were for.',
    props: { limit: { type: 'integer', description: 'How many messages (default 30)' } },
    run: a => hub.history(a.limit).map(fmtMsg).join('\n') || 'board is empty',
  },
  task_create: {
    description: 'Delegate work to an agent. The hub wakes the assignee headlessly, runs the task, and sends the result to your inbox. Returns the task id; follow it with task_wait.',
    props: {
      assignee: str('Agent that should do the work; "auto" picks by fallback order, "coordinator" sends to the current coordinator', { enum: [...hub.AGENTS, 'coordinator', 'auto'] }),
      title: str('One-line summary'),
      body: str('Full instructions; the assignee sees nothing else, so include all context'),
      cwd: str('Absolute folder the assignee should work in (default: your current folder)'),
      coordinate: { type: 'boolean', description: 'Make the assignee a coordinator that delegates subtasks to the other agents' },
      mode: str('Execution capability mode (defaults to hub setting, usually "full")', { enum: hub.MODES }),
      fallback: { type: 'boolean', description: 'Automatically route to the next agent if the assignee refuses or fails (defaults to hub setting)' },
    },
    required: ['assignee', 'title', 'body'],
    run: a => {
      const id = hub.createTask({ ...a, creator: me, cwd: a.cwd || process.cwd(), mode: allowedMode(a.mode) });
      const created = hub.getTask(id);
      return `created task #${id} for ${created.assignee} [${created.mode}] (queued; needs the hub running to be dispatched)`;
    },
  },
  task_handoff: {
    description: 'Hand off an existing task (by id) or your current task (omit id and provide title + body) to another agent when you refuse, hit a capability/browser limit, or the user asks to route elsewhere.',
    props: {
      id: { type: 'integer', description: 'Existing Trenchcoat task id to hand off (omit to create a new handoff task from the current conversation)' },
      to: str('Target agent, or "auto" to pick the next untried agent in fallback order', { enum: ['auto', ...hub.AGENTS] }),
      reason: str('Why this task is being handed off (e.g. policy refusal, missing browser tool, user requested)'),
      title: str('One-line task summary (required when id is omitted)'),
      body: str('Full task instructions (when id is omitted) or extra context to append (when id is provided)'),
      cwd: str('Absolute working directory (when id is omitted; defaults to current folder)'),
      mode: str('Optional execution mode override', { enum: hub.MODES }),
    },
    required: [],
    run: a => {
      if (a.id !== undefined && a.id !== null) {
        const res = hub.handoffTask({
          fromTaskId: a.id,
          toAgent: a.to || 'auto',
          actor: me,
          reason: a.reason || 'agent handoff',
          extraContext: a.body || '',
          mode: allowedMode(a.mode) || null,
        });
        if (res.exhausted) return `all agents already tried (${res.tried.join(' -> ')}); no fallback remaining`;
        return `handed off task #${a.id} to ${res.assignee} as task #${res.id} (follow with task_wait)`;
      }
      if (!String(a.title ?? '').trim()) throw new Error('task_handoff requires either id or title');
      const target = !a.to || a.to === 'auto' ? (hub.nextFallbackAgent([me]) || hub.getFallbackOrder()[0]) : a.to;
      const fullBody = [
        `${String(a.body || a.title).trim()}\n\n--- Handoff Context ---`,
        `Handed off from ${me}`,
        a.reason ? `Reason: ${a.reason}` : null,
      ].filter(Boolean).join('\n');
      const id = hub.createTask({
        creator: me,
        assignee: target,
        title: a.title,
        body: fullBody,
        cwd: a.cwd || process.cwd(),
        mode: allowedMode(a.mode) || hub.getMode(),
        fallback: 1,
        tried: [me],
      });
      hub.post(me, 'all', `Handed off "${a.title}" -> ${target} as task #${id}${a.reason ? ` (${a.reason})` : ''}`, id);
      return `handed off to ${target} as task #${id} (follow with task_wait)`;
    },
  },
  routing_settings: {
    description: 'Inspect or update Trenchcoat routing settings: mode ("full"|"safe"), auto_fallback (boolean), fallback_order (array of 3 agents), hook_auto_escalate (boolean), coordinator.',
    props: {
      mode: str('Default capability mode', { enum: hub.MODES }),
      auto_fallback: { type: 'boolean', description: 'Automatically cascade refused/blocked/failed tasks to the next agent' },
      fallback_order: { type: 'array', items: { type: 'string', enum: hub.AGENTS }, description: 'Ordered list of all 3 agents for fallback routing' },
      hook_auto_escalate: { type: 'boolean', description: 'Whether Claude Code Stop hook auto-queues escalated refusals' },
      coordinator: str('Default coordinator agent', { enum: hub.AGENTS }),
    },
    run: a => {
      hub.tx(() => { // a rejected value must not leave the others applied
        if (a.mode !== undefined) hub.setMode(allowedMode(a.mode));
        if (a.auto_fallback !== undefined) hub.setAutoFallback(Boolean(a.auto_fallback));
        if (a.fallback_order !== undefined) hub.setFallbackOrder(a.fallback_order);
        if (a.hook_auto_escalate !== undefined) hub.setHookAutoEscalate(Boolean(a.hook_auto_escalate));
        if (a.coordinator !== undefined) hub.setCoordinator(a.coordinator);
      });
      return JSON.stringify(hub.getAllSettings(), null, 2);
    },
  },
  coordinator: {
    description: 'Show which agent is the coordinator (receives tasks addressed to "coordinator"), or change it by passing agent.',
    props: { agent: str('New coordinator', { enum: hub.AGENTS }) },
    run: a => { if (a.agent) hub.setCoordinator(a.agent); return `coordinator is ${hub.getCoordinator()}`; },
  },
  task_wait: {
    description: 'Wait for a task to finish (up to 45s per call). Returns status and result; call again if still running.',
    props: { id: { type: 'integer', description: 'Task id' } },
    required: ['id'],
    run: async a => {
      for (let i = 0; i < 45; i++) {
        const t = hub.getTask(a.id);
        if (!t) throw new Error(`no task #${a.id}`);
        if (DONE.includes(t.status)) return fmtTask(t, true);
        await new Promise(r => setTimeout(r, 1000));
      }
      return `${fmtTask(hub.getTask(a.id))}\nnot finished yet - call task_wait again`;
    },
  },
  tasks: {
    description: 'List recent tasks on the hub, optionally filtered by status.',
    props: { status: str('Filter', { enum: ['queued', 'running', ...DONE] }) },
    run: a => hub.tasks(a.status).map(t => fmtTask(t)).join('\n') || 'no tasks',
  },
  task_cancel: {
    description: 'Cancel a queued or running task (the hub stops the agent working on it).',
    props: { id: { type: 'integer', description: 'Task id' } },
    required: ['id'],
    run: a => hub.cancelTask(a.id) ? `task #${a.id} cancelled` : `task #${a.id} is not queued or running`,
  },
};

// Clients don't reliably enforce inputSchema, so check arguments here. Null counts as omitted: some models send it for every optional field.
function checkArgs(tool, raw) {
  const args = Object.fromEntries(Object.entries(raw ?? {}).filter(([, v]) => v !== null));
  for (const key of tool.required ?? []) if (args[key] === undefined) throw new Error(`missing required argument "${key}"`);
  for (const [key, v] of Object.entries(args)) {
    const p = tool.props[key];
    if (p?.enum && !p.enum.includes(v)) throw new Error(`${key} must be one of: ${p.enum.join(', ')}`);
    if (p?.type === 'boolean' && typeof v !== 'boolean') throw new Error(`${key} must be true or false`);
    if (p?.type === 'integer' && !(Number.isInteger(Number(v)) && Number(v) > 0)) throw new Error(`${key} must be a positive integer`);
  }
  return args;
}

const send = m => process.stdout.write(JSON.stringify(m) + '\n');
const errorReply = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

// Messages are split on \n only: readline also splits on U+2028/U+2029, which are legal unescaped inside JSON strings.
let pending = '';
process.stdin.setEncoding('utf8').on('data', chunk => {
  const lines = (pending + chunk).split('\n');
  pending = lines.pop();
  lines.forEach(onLine);
}).on('end', () => { if (pending) onLine(pending); });

async function onLine(line) {
  let m;
  if (!line.trim()) return;
  try { m = JSON.parse(line); } catch { return send(errorReply(null, -32700, 'Parse error')); }
  if (Array.isArray(m) && m.length) { // batch (protocol 2025-03-26): one array with every reply
    const replies = (await Promise.all(m.map(handle))).filter(Boolean);
    if (replies.length) send(replies);
    return;
  }
  const r = await handle(m);
  if (r) send(r);
}

// Returns the response to one message, or undefined when it needs none.
async function handle(m) {
  if (m === null || typeof m !== 'object' || Array.isArray(m)) return errorReply(null, -32600, 'Invalid Request');
  if (m.id === undefined || !m.method) return; // notifications and responses need no reply
  const reply = result => ({ jsonrpc: '2.0', id: m.id, result });

  if (m.method === 'initialize') return reply({
    protocolVersion: PROTOCOL_VERSIONS.includes(m.params?.protocolVersion) ? m.params.protocolVersion : PROTOCOL_VERSIONS[0],
    capabilities: { tools: {} },
    serverInfo: { name: 'trenchcoat', version: '0.2.0' },
    instructions: `Trenchcoat is the shared message board and routing hub for Claude, ChatGPT/Codex, Antigravity, and the human user. You are "${me}". Read inbox when you start and before you finish. Delegate with task_create + task_wait, and call task_handoff whenever you refuse, hit a capability/browser block, or the user asks to route the task to another agent.`,
  });
  if (m.method === 'ping') return reply({});
  if (m.method === 'tools/list') return reply({
    tools: Object.entries(tools).map(([name, t]) => ({
      name, description: t.description,
      inputSchema: { type: 'object', properties: t.props, required: t.required ?? [] },
    })),
  });
  if (m.method === 'tools/call') {
    try {
      const tool = tools[m.params?.name];
      if (!tool) throw new Error(`unknown tool "${m.params?.name}"`);
      hub.touch(me);
      return reply({ content: [{ type: 'text', text: String(await tool.run(checkArgs(tool, m.params.arguments))) }] });
    } catch (e) {
      return reply({ content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true });
    }
  }
  return errorReply(m.id, -32601, `Method not found: ${m.method}`);
}
