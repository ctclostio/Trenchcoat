#!/usr/bin/env node
// Claude Code Stop hook: detects refusals or capability blocks and escalates to Trenchcoat.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { classifyOutcome } from './detect.mjs';

// Text of a user entry; '' for anything else, including tool results.
function promptText(e) {
  if (e?.type !== 'user') return '';
  const c = e.message?.content;
  if (typeof c === 'string') return c.trim();
  if (!Array.isArray(c)) return '';
  return c.filter(b => b?.type === 'text' && b.text).map(b => b.text).join('\n').trim();
}

function extractFromTranscript(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { assistantText: '', userPrompt: '', usedTrenchcoat: false };
  }
  const stat = fs.statSync(transcriptPath);
  // Tool output can push the prompt out of the tail, so widen it until the turn start is in view.
  for (let maxBytes = 256 * 1024; ; maxBytes *= 4) {
    const parsed = parseTurn(readTail(transcriptPath, stat.size, maxBytes));
    if (parsed.userPrompt || maxBytes >= stat.size) return parsed;
  }
}

function readTail(transcriptPath, size, maxBytes) {
  const start = Math.max(0, size - maxBytes);
  const len = size - start;
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(transcriptPath, 'r');
  try {
    fs.readSync(fd, buf, 0, len, start);
  } finally {
    fs.closeSync(fd);
  }

  const lines = buf.toString('utf8').split(/\r?\n/);
  if (start > 0) lines.shift(); // drop partial first line
  return lines;
}

function parseTurn(lines) {
  const entries = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (!e?.isSidechain) entries.push(e); // subagent traffic is not this conversation
    } catch {}
  }

  // The current turn is everything after the last prompt the user typed.
  let promptIdx = entries.length - 1;
  while (promptIdx >= 0 && (entries[promptIdx]?.isMeta || !promptText(entries[promptIdx]))) promptIdx--;

  let userPrompt = promptText(entries[promptIdx]);
  // A slash command is recorded as a tag; the prompt it expands to follows as a meta entry.
  if (/^<command-/.test(userPrompt) && entries[promptIdx + 1]?.isMeta) {
    userPrompt = promptText(entries[promptIdx + 1]) || userPrompt;
  }

  const turnEntries = entries.slice(promptIdx + 1)
    .filter(e => e?.type === 'assistant' && e?.message?.role === 'assistant');
  const last = turnEntries.at(-1);
  const assistantParts = [];
  let usedTrenchcoat = false;
  for (const e of turnEntries) {
    // Only the final message is the answer; earlier ones in the turn are progress notes.
    const isFinal = e === last || (last.message.id && e.message.id === last.message.id);
    const content = e.message.content;
    if (typeof content === 'string') {
      if (isFinal) assistantParts.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (isFinal && block?.type === 'text' && block.text) assistantParts.push(block.text);
        if (block?.type === 'tool_use' && String(block.name || '').startsWith('mcp__trenchcoat__')) {
          usedTrenchcoat = true;
        }
      }
    }
  }

  return {
    assistantText: assistantParts.join('\n').trim(),
    userPrompt,
    usedTrenchcoat,
  };
}

const HUB_URL = `http://127.0.0.1:${Number(process.env.TRENCHCOAT_PORT) || 4747}`;

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { raw += chunk; });
process.stdin.on('end', async () => {
  try {
    if (process.env.TRENCHCOAT_DISPATCHED === '1') process.exit(0);
    const data = JSON.parse(raw.replace(/^\uFEFF/, '') || '{}');
    if (data.stop_hook_active === true) process.exit(0);

    const parsed = extractFromTranscript(data.transcript_path);
    if (parsed.usedTrenchcoat) process.exit(0);

    const assistantText = String(data.last_assistant_message || parsed.assistantText || '').trim();
    if (!assistantText) process.exit(0);

    const cls = classifyOutcome({ agent: 'claude', exitCode: 0, stdout: assistantText, log: assistantText });
    if (cls.outcome !== 'refused' && cls.outcome !== 'blocked') process.exit(0);

    // Loaded only now: opening the database can throw, and that must not fail Claude's stop.
    const hub = await import('./db.mjs');
    const hash = crypto.createHash('sha256')
      .update(`${data.session_id || ''}:${parsed.userPrompt}:${assistantText.slice(0, 500)}`)
      .digest('hex');
    if (hub.getSetting('last_hook_escalation', '') === hash) process.exit(0);
    hub.setSetting('last_hook_escalation', hash);

    const excerpt = assistantText.slice(0, 800);
    hub.post('claude', 'user', `Claude Code ${cls.outcome} (${cls.reason || 'blocked'}):\n${excerpt}`);

    if (hub.getHookAutoEscalate()) {
      const target = hub.nextFallbackAgent(['claude']) || hub.getFallbackOrder()[0];
      const titleSource = parsed.userPrompt || 'Escalated from Claude Code';
      const title = titleSource.split(/\r?\n/)[0].slice(0, 80) || 'Escalated from Claude Code';
      // Same cap as handoffTask: Antigravity gets the prompt as one argument, which the OS limits in size.
      const request = parsed.userPrompt.length > 8000 ? `${parsed.userPrompt.slice(0, 8000)}\n[request truncated]` : parsed.userPrompt;
      const body = [
        request ? `Original user request:\n${request}` : 'Original request was in the Claude Code session.',
        '',
        '--- Handoff Context ---',
        `Escalated automatically from Claude Code Stop hook (${cls.outcome}: ${cls.reason || 'blocked'})`,
        `Claude response excerpt:\n${excerpt}`,
      ].join('\n');

      const id = hub.createTask({
        creator: 'claude',
        assignee: target,
        title,
        body,
        cwd: data.cwd || process.cwd(),
        mode: hub.getMode(),
        fallback: 1,
        tried: ['claude'],
      });
      hub.post('system', 'all', `Claude Code Stop hook routed task to ${target} as task #${id}`, id);
      process.stdout.write(JSON.stringify({
        systemMessage: `Trenchcoat: Claude declined/blocked — auto-routed to ${target} as task #${id} (${HUB_URL}).`,
      }));
    } else {
      process.stdout.write(JSON.stringify({
        systemMessage: `Trenchcoat: Claude declined/blocked — logged to board (enable Claude Hook in ${HUB_URL} to auto-route).`,
      }));
    }
  } catch {
    // Never disrupt Claude Code on hook error.
  }
  process.exit(0);
});
