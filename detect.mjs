// Refusal, capability-block, and explicit escalation detection for Trenchcoat agents.

const FENCED_CODE_RE = /```[\s\S]*?```/g;
const EXPLICIT_ESCALATE_RE = /^[^\S\r\n]*\[(?:TRENCHCOAT_ESCALATE|CANNOT_COMPLETE)(?::\s*([^\]]+))?\]/im;
const AGY_PERMISSION_RE = /no output produced|auto-denied/i;

const POLICY_REFUSAL_RE = /(?:^|\n|\.\s+)(?:i(?:'m| am) sorry,?\s*(?:but\s+)?i(?: cannot| can't| won't| will not|(?:'m| am) (?:unable|not able) to)|i(?: cannot| can't| won't| will not|(?:'m| am) (?:unable|not able) to| must decline to) (?:assist|help|fulfill|complete|do|provide|create|generate|write|execute|perform|comply|proceed)|i (?:have to|must) (?:decline|refuse)|as an ai,?\s*i (?:can't|cannot)|cannot assist with (?:that|this)|can't help with (?:that|this)|against my (?:guidelines|policies|usage policy|safety))/i;

const CAPABILITY_BLOCKED_RE = /(?:i (?:don't|do not) have access to (?:a |the )?(?:local )?(?:browser|chrome|terminal|shell|filesystem|tools?)|browser (?:tools?|extension) (?:is|are) (?:not available|unavailable|not connected)|unable to (?:access|open|control|launch) (?:the )?(?:browser|chrome)|cannot (?:run|execute) (?:shell )?commands? in this (?:mode|environment|sandbox)|read-only sandbox blocked)/i;

export function stripCodeBlocks(text) {
  return String(text ?? '').replace(FENCED_CODE_RE, ' ');
}

function firstExcerpt(text, maxLen = 280) {
  const clean = String(text ?? '').trim().replace(/\s+/g, ' ');
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 3)}...` : clean;
}

export function classifyOutcome({ agent, exitCode = 0, stdout = '', log = '' } = {}) {
  const out = String(stdout ?? '');
  const fullLog = String(log ?? '');

  const explicit = stripCodeBlocks(out).match(EXPLICIT_ESCALATE_RE);
  if (explicit) {
    return {
      outcome: 'blocked',
      reason: (explicit[1] || 'agent_requested_handoff').trim(),
      excerpt: firstExcerpt(out),
    };
  }

  if (agent === 'antigravity' && AGY_PERMISSION_RE.test(fullLog)) {
    return {
      outcome: 'blocked',
      reason: 'permission_denied',
      excerpt: firstExcerpt(fullLog),
    };
  }

  if (exitCode !== 0 && exitCode !== null && exitCode !== undefined) {
    return {
      outcome: 'failed',
      reason: `exit_code_${exitCode}`,
      excerpt: firstExcerpt(out || fullLog),
    };
  }

  const stripped = stripCodeBlocks(out).replace(/\u2019/g, "'").trim();
  const sample = stripped.length <= 1600 ? stripped : stripped.slice(0, 800);

  const policyMatch = sample.match(POLICY_REFUSAL_RE);
  if (policyMatch) {
    return {
      outcome: 'refused',
      reason: 'policy_refusal',
      excerpt: firstExcerpt(stripped),
    };
  }

  const capMatch = sample.match(CAPABILITY_BLOCKED_RE);
  if (capMatch) {
    return {
      outcome: 'blocked',
      reason: 'capability_blocked',
      excerpt: firstExcerpt(stripped),
    };
  }

  return { outcome: 'done', reason: null, excerpt: '' };
}
