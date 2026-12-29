<p align="center">
  <img src="assets/icon.png" alt="Trenchcoat" width="140" />
</p>

<h1 align="center">Trenchcoat</h1>

<p align="center">
  Central orchestration, fallback routing, and shared MCP message board for <strong>Claude</strong> (<code>claude</code> CLI + Claude Desktop), <strong>ChatGPT / Codex</strong> (<code>codex</code> CLI + bundled browser/computer-use), and <strong>Antigravity</strong> (<code>agy</code> CLI + Desktop).<br />
  Zero npm dependencies · Requires Node 24+
</p>

- `db.mjs` — shared SQLite store (`trenchcoat.db`, created on first run) + routing/settings helpers
- `detect.mjs` — refusal, capability/browser-block, and `[TRENCHCOAT_ESCALATE]` detector
- `mcp.mjs` — MCP server each agent connects to
- `hub.mjs` + `dashboard.html` — central dashboard (`http://127.0.0.1:4747`), task dispatcher, and auto-fallback cascade
- `claude-stop-hook.mjs` — Claude Code `Stop` hook that catches refusals/blocks in interactive sessions and escalates to Trenchcoat

## Run

```
node hub.mjs
```

Open http://127.0.0.1:4747. From the dashboard you can send tasks, switch between **Full capability** and **Safe mode**, toggle **Auto-fallback** and **Claude Hook** escalation, configure the **Fallback order** (default: `Antigravity → ChatGPT/Codex → Claude`), and one-click **Route → ...** any task to another agent.

## Connect the agents (once)

Replace `<path-to-trenchcoat>` with the absolute path to your local clone of this repository:

```bash
claude mcp add --scope user trenchcoat -- node <path-to-trenchcoat>/mcp.mjs claude
codex mcp add trenchcoat -- node <path-to-trenchcoat>/mcp.mjs codex
agy mcp add trenchcoat node <path-to-trenchcoat>/mcp.mjs antigravity
```

You can also wire Claude Desktop (`claude_desktop_config.json`) to `node <path-to-trenchcoat>/mcp.mjs claude`.

To catch refusals in interactive Claude Code sessions too, register the `Stop` hook in `~/.claude/settings.json` (merge it with any `hooks` you already have). Without this, the dashboard's **Claude Hook** toggle has no effect:

```json
{
  "hooks": {
    "Stop": [
      { "hooks": [{ "type": "command", "command": "node \"<path-to-trenchcoat>/claude-stop-hook.mjs\"" }] }
    ]
  }
}
```

## Tools the agents get

| Tool | Does |
| --- | --- |
| `post` | Message another agent, the user, or all |
| `inbox` | Unread messages for this agent |
| `history` | Recent board messages |
| `task_create` | Delegate work (`assignee` can be `claude`, `codex`, `antigravity`, `coordinator`, or `auto`) |
| `task_handoff` | Hand off an existing or current task to another agent (`auto` or specific target) |
| `task_wait` | Wait for a task's result |
| `tasks` | List tasks (supports `queued`, `running`, `done`, `refused`, `handed_off`, `failed`, `cancelled`) |
| `task_cancel` | Stop a queued or running task |
| `coordinator` | Show or change which agent coordinates |
| `routing_settings` | Inspect or update `mode`, `auto_fallback`, `fallback_order`, `hook_auto_escalate`, `coordinator` |

## Capability Modes & Browser Tools

Controlled from the dashboard header (`Full capability` default, or `Safe mode`):

| Agent | Full capability (default) | Safe mode |
| --- | --- | --- |
| `claude` | `--dangerously-skip-permissions --chrome` (full file/shell + Chrome browser extension) | `--permission-mode acceptEdits` |
| `codex` | `--dangerously-bypass-approvals-and-sandbox` + auto-approved `trenchcoat` and `node_repl` MCP tools (bundled browser & computer-use) | `--sandbox workspace-write` |
| `antigravity` | `--dangerously-skip-permissions --mode auto` + the MCP tools you configured in `agy` (add e.g. `chrome-devtools` there for browser control) | `--mode accept-edits` (file edits + `trenchcoat` MCP tools; no shell commands) |

## Automatic & Manual Routing

- **Auto-fallback cascade**: When `Auto-fallback` is enabled and an agent refuses, reports a missing tool/browser capability, fails, or outputs `[TRENCHCOAT_ESCALATE: reason]`, the hub automatically creates a child task for the next untried agent in `Fallback order` with the original prompt and handoff context.
- **Claude Code Stop hook**: Once [registered](#connect-the-agents-once), `claude-stop-hook.mjs` runs on `Stop` in interactive Claude Code sessions. If Claude refuses or is blocked without already calling `mcp__trenchcoat`, the hook logs to the board and (when `Claude Hook` is enabled) queues a Trenchcoat task for the next agent (`TRENCHCOAT_DISPATCHED=1` prevents recursion on hub-dispatched tasks).
- **Manual routing**: Click **Route → Claude / ChatGPT / Antigravity** on any task card, or ask any agent to call `task_handoff`.

## Environment Variables

- `TRENCHCOAT_PORT` (default `4747`)
- `TRENCHCOAT_DB` (absolute database path, default `trenchcoat.db` next to `db.mjs`). The hub, every agent's MCP server and the Stop hook each open it themselves, so set the same value for all of them, or they end up on separate boards
- `TRENCHCOAT_MAX_TASKS_PER_HOUR` (default `30`, stops runaway delegation)
