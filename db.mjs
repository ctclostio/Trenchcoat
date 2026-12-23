// Shared store: one SQLite file used by every agent's MCP server and by the hub.
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

export const AGENTS = ['claude', 'codex', 'antigravity'];
export const PARTIES = ['all', 'user', ...AGENTS];
export const MODES = ['full', 'safe'];
export const DEFAULT_FALLBACK_ORDER = ['antigravity', 'codex', 'claude'];

const db = new DatabaseSync(process.env.TRENCHCOAT_DB || path.join(import.meta.dirname, 'trenchcoat.db'));
db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, ts INTEGER, sender TEXT, recipient TEXT, body TEXT, task_id INTEGER);
CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY, ts INTEGER, creator TEXT, assignee TEXT, title TEXT, body TEXT, cwd TEXT,
  coordinate INTEGER DEFAULT 0, status TEXT DEFAULT 'queued', result TEXT, started INTEGER, finished INTEGER);
CREATE TABLE IF NOT EXISTS agents(name TEXT PRIMARY KEY, last_seen INTEGER, cursor INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);`);

function addCol(table, def) {
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${def}`);
  } catch (e) {
    if (!/duplicate column name/i.test(e.message)) throw e;
  }
}

addCol('tasks', "mode TEXT DEFAULT 'full'");
addCol('tasks', 'fallback INTEGER DEFAULT 1');
addCol('tasks', "tried TEXT DEFAULT '[]'");
addCol('tasks', 'parent_task_id INTEGER DEFAULT NULL');
addCol('tasks', 'failure_reason TEXT DEFAULT NULL');

const all = (sql, ...a) => db.prepare(sql).all(...a);
const run = (sql, ...a) => db.prepare(sql).run(...a);

// Releases the database file. Only needed by code that deletes it afterwards (tests; Windows locks open files).
export const close = () => db.close();

// Runs fn as one write transaction: other processes wait for it and see all of it or none. Nested calls join the outer one.
export function tx(fn) {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw e;
  }
}

export function post(sender, recipient, body, taskId = null) {
  if (!PARTIES.includes(recipient)) throw new Error(`unknown recipient "${recipient}" (use ${PARTIES.join(', ')})`);
  if (!String(body ?? '').trim()) throw new Error('empty message');
  return Number(run('INSERT INTO messages(ts,sender,recipient,body,task_id) VALUES(?,?,?,?,?)',
    Date.now(), sender, recipient, String(body), taskId).lastInsertRowid);
}

export function touch(agent) {
  run('INSERT INTO agents(name,last_seen) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET last_seen=excluded.last_seen', agent, Date.now());
}

// Unread messages addressed to `agent` (or to all, except its own); advances the agent's read cursor.
// One transaction, because an agent's sessions share the cursor.
export const inbox = agent => tx(() => {
  touch(agent);
  const cursor = all('SELECT cursor FROM agents WHERE name=?', agent)[0].cursor;
  const rows = all("SELECT * FROM messages WHERE id>? AND (recipient=? OR (recipient='all' AND sender<>?)) ORDER BY id", cursor, agent, agent);
  if (rows.length) run('UPDATE agents SET cursor=? WHERE name=?', rows.at(-1).id, agent);
  return rows;
});

export const history = (limit = 30) =>
  all('SELECT * FROM (SELECT * FROM messages ORDER BY id DESC LIMIT ?) ORDER BY id', Math.min(Math.max(Math.trunc(limit) || 30, 1), 500));

export const agents = () => all('SELECT name, last_seen FROM agents');

export const getSetting = (key, def = null) => all('SELECT value FROM settings WHERE key=?', key)[0]?.value ?? def;
export function setSetting(key, val) {
  run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, String(val));
}

// True for the first caller only: false if the setting already has this value.
export const claimSetting = (key, val) =>
  run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<>excluded.value', key, String(val)).changes > 0;

// The agent that tasks addressed to "coordinator" go to. Change it from the dashboard or the coordinator tool.
export const getCoordinator = () => getSetting('coordinator', 'claude');
export function setCoordinator(agent) {
  if (!AGENTS.includes(agent)) throw new Error(`unknown agent "${agent}" (use ${AGENTS.join(', ')})`);
  setSetting('coordinator', agent);
}

export const getMode = () => {
  const m = getSetting('mode', 'full');
  return MODES.includes(m) ? m : 'full';
};
export function setMode(mode) {
  if (!MODES.includes(mode)) throw new Error(`unknown mode "${mode}" (use ${MODES.join(', ')})`);
  setSetting('mode', mode);
}

export const getAutoFallback = () => getSetting('auto_fallback', '1') !== '0';
export function setAutoFallback(enabled) {
  setSetting('auto_fallback', enabled ? '1' : '0');
}

export function getFallbackOrder() {
  const raw = getSetting('fallback_order', null);
  if (!raw) return [...DEFAULT_FALLBACK_ORDER];
  try {
    const arr = JSON.parse(raw);
    if (Array.isArray(arr) && arr.length === AGENTS.length && AGENTS.every(a => arr.includes(a))) {
      return arr;
    }
  } catch {}
  return [...DEFAULT_FALLBACK_ORDER];
}
export function setFallbackOrder(arr) {
  if (!Array.isArray(arr) || arr.length !== AGENTS.length || new Set(arr).size !== AGENTS.length || !AGENTS.every(a => arr.includes(a))) {
    throw new Error(`fallback_order must contain all agents uniquely (${AGENTS.join(', ')})`);
  }
  setSetting('fallback_order', JSON.stringify(arr));
}

export const getHookAutoEscalate = () => getSetting('hook_auto_escalate', '1') !== '0';
export function setHookAutoEscalate(enabled) {
  setSetting('hook_auto_escalate', enabled ? '1' : '0');
}

export const getAllSettings = () => ({
  coordinator: getCoordinator(),
  mode: getMode(),
  auto_fallback: getAutoFallback(),
  fallback_order: getFallbackOrder(),
  hook_auto_escalate: getHookAutoEscalate(),
});

export function parseTried(task) {
  if (!task?.tried) return [];
  try {
    const arr = JSON.parse(task.tried);
    return Array.isArray(arr) ? [...new Set(arr.filter(a => AGENTS.includes(a)))] : [];
  } catch {
    return [];
  }
}

export function nextFallbackAgent(triedArray = []) {
  const tried = new Set(triedArray);
  return getFallbackOrder().find(a => !tried.has(a)) ?? null;
}

// Whether the task was handed off during its current run; children from before a retry don't count.
export const hasChildTask = parentTaskId =>
  all('SELECT 1 AS found FROM tasks c JOIN tasks p ON p.id=c.parent_task_id WHERE p.id=? AND c.ts>=COALESCE(p.started,0) LIMIT 1',
    Number(parentTaskId)).length > 0;

export function createTask({
  creator,
  assignee,
  title,
  body = '',
  cwd = null,
  coordinate = false,
  mode = null,
  fallback = null,
  tried = null,
  parent_task_id = null,
}) {
  const triedArr = Array.isArray(tried) ? [...new Set(tried.filter(a => AGENTS.includes(a)))] : [];
  if (assignee === 'auto') assignee = nextFallbackAgent(triedArr) || getFallbackOrder()[0];
  if (assignee === 'coordinator') [assignee, coordinate] = [getCoordinator(), true];
  if (!AGENTS.includes(assignee)) throw new Error(`unknown assignee "${assignee}" (use ${AGENTS.join(', ')}, coordinator, auto)`);
  if (!String(title ?? '').trim()) throw new Error('task needs a title');
  if (mode && !MODES.includes(mode)) throw new Error(`unknown mode "${mode}" (use ${MODES.join(', ')})`);
  const resolvedMode = mode || getMode();
  const resolvedFallback = fallback === null || fallback === undefined ? (getAutoFallback() ? 1 : 0) : (fallback ? 1 : 0);
  return Number(run(
    'INSERT INTO tasks(ts,creator,assignee,title,body,cwd,coordinate,mode,fallback,tried,parent_task_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    Date.now(),
    creator,
    assignee,
    String(title),
    String(body),
    cwd || null,
    coordinate ? 1 : 0,
    resolvedMode,
    resolvedFallback,
    JSON.stringify(triedArr),
    parent_task_id ? Number(parent_task_id) : null
  ).lastInsertRowid);
}

// Who gets a task's result. Older auto-fallback rows have creator 'system', which has no inbox.
export const replyTo = task => (PARTIES.includes(task.creator) ? task.creator : 'user');

export const getTask = id => all('SELECT * FROM tasks WHERE id=?', Number(id))[0];
export const tasks = (status) => status
  ? all('SELECT * FROM tasks WHERE status=? ORDER BY id DESC LIMIT 50', status)
  : all('SELECT * FROM tasks ORDER BY id DESC LIMIT 50');
export const nextQueued = agent => all("SELECT * FROM tasks WHERE assignee=? AND status='queued' ORDER BY id LIMIT 1", agent)[0];
export const startedSince = ts => all('SELECT COUNT(*) n FROM tasks WHERE started>=?', ts)[0].n;

// Moves a queued task to running; false if it was cancelled or taken since it was read.
export const claimTask = id =>
  run("UPDATE tasks SET status='running', started=?, result=NULL, failure_reason=NULL WHERE id=? AND status='queued'", Date.now(), Number(id)).changes > 0;

// `fields` keys come from our own code, never from callers.
export function setTask(id, fields) {
  const keys = Object.keys(fields);
  run(`UPDATE tasks SET ${keys.map(k => `${k}=?`).join(',')} WHERE id=?`, ...keys.map(k => fields[k]), Number(id));
}

// Marks a queued/running task cancelled; the hub kills the process if one is running.
export const cancelTask = id =>
  run("UPDATE tasks SET status='cancelled', finished=? WHERE id=? AND status IN ('queued','running')", Date.now(), Number(id)).changes > 0;

// Only for a hub that is the one in charge: fails what an earlier hub left running and tells whoever asked for it.
export const failOrphans = () => tx(() => {
  const result = 'hub restarted while this task was running';
  for (const t of all("SELECT * FROM tasks WHERE status='running'")) {
    setTask(t.id, { status: 'failed', result, finished: Date.now() });
    post('system', replyTo(t), `Task #${t.id} "${t.title}" failed: ${result}`, t.id);
  }
});

function stripHandoffSection(body) {
  const idx = String(body ?? '').indexOf('\n--- Handoff Context ---\n'); // older handoffs have no blank line before it
  return (idx >= 0 ? String(body).slice(0, idx) : String(body ?? '')).trim();
}

// One transaction, so the original is never left cancelled without its replacement.
export const handoffTask = opts => tx(() => handoff(opts));

function handoff({ fromTaskId, toAgent = 'auto', actor = 'user', reason = '', extraContext = '', mode = null }) {
  const orig = getTask(fromTaskId);
  if (!orig) throw new Error(`no task #${fromTaskId}`);

  const tried = [...new Set([...parseTried(orig), orig.assignee])];
  const target = !toAgent || toAgent === 'auto' ? nextFallbackAgent(tried) : toAgent;
  if (!target) return { exhausted: true, tried };
  if (!AGENTS.includes(target)) throw new Error(`unknown target agent "${target}" (use ${AGENTS.join(', ')}, auto)`);
  if (target === orig.assignee && actor === 'system') return { exhausted: true, tried };

  const baseBody = stripHandoffSection(orig.body);
  // Kept out of the handoff section: that is replaced on the next handoff, and these are instructions for the task.
  const extra = extraContext ? `\n\nExtra context from ${actor}:\n${extraContext}` : '';
  const prevSnippet = String(orig.result || '').trim().slice(-1500);
  const contextLines = [
    `Previous agents tried: ${tried.join(' -> ')}`,
    `Handed off from task #${orig.id} (${orig.assignee}) by ${actor}`,
    reason ? `Reason: ${reason}` : null,
    prevSnippet ? `Previous output snippet:\n${prevSnippet}` : null,
  ].filter(Boolean).join('\n');

  const section = `\n\n--- Handoff Context ---\n${contextLines}`;
  let newBody = `${baseBody}${extra}${section}`;
  if (newBody.length > 12000) {
    newBody = `${baseBody.slice(0, 8000)}${extra}`.slice(0, 9500) + section.slice(0, 2500);
  }

  const newId = createTask({
    creator: orig.creator, // the result goes to whoever asked for the work, not to whoever rerouted it
    assignee: target,
    title: orig.title,
    body: newBody,
    cwd: orig.cwd,
    coordinate: Boolean(orig.coordinate),
    mode: mode || orig.mode || getMode(),
    fallback: orig.fallback,
    tried,
    parent_task_id: orig.id,
  });
  // An agent handing off the task it is running is not cancelled, which would kill it: the hub marks it handed_off when it exits.
  const ownRun = orig.status === 'running' && actor === orig.assignee && target !== actor;
  if (['queued', 'running'].includes(orig.status) && !ownRun) cancelTask(orig.id);

  const reasonNote = reason ? ` (${reason})` : '';
  post(actor === 'system' ? 'system' : actor, 'all', `Routed task #${orig.id} (${orig.assignee}) -> ${target} as task #${newId}${reasonNote}`, newId);

  return { id: newId, assignee: target, tried, exhausted: false };
}
