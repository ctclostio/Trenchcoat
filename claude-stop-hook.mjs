#!/usr/bin/env node
// Claude Code Stop hook: detects refusals or capability blocks and escalates to Trenchcoat.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { classifyOutcome } from './detect.mjs';

function extractFromTranscript(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { assistantText: '', userPrompt: '', usedTrenchcoat: false };
  }
  const stat = fs.statSync(transcriptPath);
  const maxBytes = 256 * 1024;
  const start = Math.max(0, stat.size - maxBytes);
  const len = stat.size - start;
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(transcriptPath, 'r');
  try {
    fs.readSync(fd, buf, 0, len, start);
  } finally {
    fs.closeSync(fd);
  }

  const lines = buf.toString('utf8').split(/\r?\n/);
  if (start > 0) lines.shift(); // drop partial first line

  const entries = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try { entries.push(JSON.parse(line)); } catch {}
  }

  let lastAssistantIdx = -1;
  let lastMsgId = null;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e?.type === 'assistant' && e?.message?.role === 'assistant') {
      lastAssistantIdx = i;
      lastMsgId = e.message.id || null;
      break;
    }
  }

  let assistantParts = [];
  let usedTrenchcoat = false;
  let turnStartIdx = lastAssistantIdx;

  if (lastAssistantIdx >= 0) {
    const turnEntries = [];
    for (let i = lastAssistantIdx; i >= 0; i--) {
      const e = entries[i];
      if (e?.type === 'assistant' && e?.message?.role === 'assistant') {
        if (lastMsgId && e.message.id && e.message.id !== lastMsgId) break;
        turnEntries.unshift(e);
        turnStartIdx = i;
        if (!lastMsgId) break;
      } else if (e?.type === 'user' && typeof e?.message?.content === 'string') {
        break;
      }
    }
    for (const e of turnEntries) {
      const content = e?.message?.content;
      if (typeof content === 'string') {
        assistantParts.push(content);
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === 'text' && block.text) assistantParts.push(block.text);
          if (block?.type === 'tool_use' && String(block.name || '').startsWith('mcp__trenchcoat__')) {
            usedTrenchcoat = true;
          }
        }
      }
    }
  }

  let userPrompt = '';
  for (let i = Math.max(0, turnStartIdx - 1); i >= 0; i--) {
    const e = entries[i];
    if (e?.type !== 'user' || !e?.message) continue;
    const c = e.message.content;
    if (typeof c === 'string' && c.trim()) {
      userPrompt = c.trim();
      break;
    }
    if (Array.isArray(c)) {
      const texts = c.filter(b => b?.type === 'text' && b.text).map(b => b.text).join('\n').trim();
      if (texts) {
        userPrompt = texts;
        break;
      }
    }
  }

  return {
    assistantText: assistantParts.join('\n').trim(),
    userPrompt,
    usedTrenchcoat,
  };
}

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
      .update(`${data.session_id || ''}:${assistantText.slice(0, 500)}`)
      .digest('hex');
    if (hub.getSetting('last_hook_escalation', '') === hash) process.exit(0);
    hub.setSetting('last_hook_escalation', hash);

    const excerpt = assistantText.slice(0, 800);
    hub.post('claude', 'user', `Claude Code ${cls.outcome} (${cls.reason || 'blocked'}):\n${excerpt}`);

    if (hub.getHookAutoEscalate()) {
      const target = hub.nextFallbackAgent(['claude']) || hub.getFallbackOrder()[0];
      const titleSource = parsed.userPrompt || 'Escalated from Claude Code';
      const title = titleSource.split(/\r?\n/)[0].slice(0, 80) || 'Escalated from Claude Code';
      const body = [
        parsed.userPrompt ? `Original user request:\n${parsed.userPrompt}` : 'Original request was in the Claude Code session.',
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
        systemMessage: `Trenchcoat: Claude declined/blocked — auto-routed to ${target} as task #${id} (http://127.0.0.1:4747).`,
      }));
    } else {
      process.stdout.write(JSON.stringify({
        systemMessage: 'Trenchcoat: Claude declined/blocked — logged to board (enable Claude Hook in http://127.0.0.1:4747 to auto-route).',
      }));
    }
  } catch {
    // Never disrupt Claude Code on hook error.
  }
  process.exit(0);
});
