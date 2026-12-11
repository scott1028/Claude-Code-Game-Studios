# OpenCode Compatibility Notes

Loaded by OpenCode only (via `opencode.jsonc` → `instructions`). `.claude/`
remains the source of truth for skills, agents, hooks and docs; this file maps
Claude Code mechanisms onto their OpenCode equivalents. When a skill, agent or
doc in this repo names one of the following, use the OpenCode column.

| Written as | On OpenCode use |
|---|---|
| `AskUserQuestion` tool | the `question` tool; if unavailable, list options numbered and end your turn |
| Task tool / Agent tool (spawn a subagent) | the `subagent` tool — studio agents are generated into `.opencode/agents/` |
| `TodoWrite` | plan mode, or a plain numbered checklist in the reply |
| `WebSearch` / `WebFetch` | `websearch` / `webfetch` |
| Read / Write / Edit / Bash / Glob / Grep | same tools, lowercase: read / write / edit / bash / glob / grep |

Rules:

- **Model tiers do not apply.** Ignore any `model: sonnet|opus|haiku` mention;
  always run on the current session model. Tier routing is a Claude Code
  feature and has no OpenCode equivalent here.
- **`$ARGUMENTS`** in a SKILL.md body means "the arguments the user passed
  with the command". `.opencode/commands/*.md` thin shells inject them as
  prompt text.
- **Skill file paths** are repo-relative (`.claude/skills/<name>/...`). Skill
  bootstrap lines stay anchored on `${CLAUDE_SKILL_DIR}` because that is the
  only form proven to work in Claude Code from the repo root, a subdirectory,
  and a Bash-less preloading agent (see `config-resolution.md`) — do not
  rewrite them to plain relative paths. OpenCode does **not** expand
  `${CLAUDE_SKILL_DIR}`: if a skill's injected config block is missing or the
  command surfaces unresolved, run the same helper from the repo root instead
  (`bash .claude/hooks/yaml-helper.sh resolve_config --keys …`); if even that
  fails, fall back to the documented defaults.
- **Generated files are regenerated wholesale.** `gen-opencode-agents.sh` and
  `gen-opencode-commands.sh` delete their own previous output (matched by the
  provenance comment inside each file) before writing, so renamed or removed
  source agents/skills leave no ghosts. Never hand-edit `.opencode/agents/` or
  `.opencode/commands/`.
- **Agent tool allowlists are carried as permission rules.** A source agent's
  `tools:` frontmatter becomes a deny-all base plus one allow per mapped action
  in the generated agent file; OpenCode actions with no Claude Code counterpart
  (`question`, `skill`, …) keep the project default.

## Security posture (permissions)

`opencode.jsonc` denies are an **ordered wildcard list over the action's
resource** (for shell: matched against the full command string), last match
wins, and **anything no rule matches is allowed — fail-open**. The deny list is
a representative subset of `.claude/settings.json`'s (~130 rules) for Linux/macOS
hosts; PowerShell variants, exotic flag spellings and mid-string tricks (e.g.
`git -c … push`) are not fully covered, and an unlisted variant **will run**.
Two matching notes that bite:

- Shell denies are matched **per subcommand**: the scanner splits compound
  commands (`a && b`, `a; b`) and tests each part against the rules — so a
  chained `… && rm -rf …` is denied by `rm -rf *` (observed), and a pattern
  can hit inside one subcommand's quoted argument (observed: a commit message
  mentioning `reset --hard` tripped `git *reset *--hard*`). What still slips
  through: forms the scanner does not parse into a matching subcommand, e.g.
  `bash -c 'rm -rf …'`.
- Path resources differ: `**/.env*` did NOT deny a repo-root `.env` (verified)
  — root-level `.env*` is denied separately; the same applies to `*.uasset` /
  `*.umap`.
- The blocking safety checks that must not depend on pattern coverage live in
  hooks: commit-message/data validation (`validate-commit.sh`) and push
  warnings run through `.opencode/plugins/studio-hooks.ts` on every shell call.

Treat the deny list as friction against accidents, not a sandbox.

## Hook parity limits

`.opencode/plugins/studio-hooks.ts` runs the Claude Code hooks, but OpenCode's
event model cannot mirror it exactly. What differs, honestly:

- **Blocking works only before a tool call** (`execute.before`). A hook that
  exits 2 or answers `permissionDecision=deny` there fails the tool call with
  the hook's reason. PostToolUse and SubagentStop fire after the fact — a deny
  there is logged as a warning, never enforced (OpenCode exposes no synchronous
  stop hook). TODO: revisit if OpenCode adds one.
- **Advisory output rides on tool results.** A hook's `systemMessage` /
  `additionalContext` has no dedicated channel, so it is appended to the tool
  result content the model reads. SessionStart output has no such anchor — it
  is logged to the server console only.
- **Compaction checkpoint.** Claude Code re-fires SessionStart with
  source `compact` after a compaction; OpenCode does not, so the plugin runs
  `session-start.sh source=compact` itself and pushes the result into the
  compaction's system context — the session checkpoint in
  `production/session-state/active.md` therefore survives compaction.
- **SubagentStop is event-based.** V2 subagents run in the background; the tool
  call returns while the child is still running, so `log-agent-stop.sh` and
  `validate-agent-artifact.sh` run on the child session's
  execution.succeeded/failed lifecycle event instead of the tool call (event
  fields live under `event.data` in v2.5.0; proof:
  `production/qa/evidence/e3-subagentstop-hook-fired-2026-12-11.txt`).
- **Stop is idle-based and currently inert.** `session-stop.sh` fires on a
  session `idle` event; the idle event exists in the v2.5.0 schema but its
  runtime firing has not been observed (full event dump during subagent +
  compaction runs showed no idle among the emitted types), so it does not
  fire today. The wiring stays for when it lands; child-session events are
  excluded from it regardless.
- **Hooks behave the same otherwise.** The write/read/commit/push validators run
  through `.opencode/plugins/studio-hooks.ts`; a blocked action surfaces as a
  tool error carrying the hook's reason.
- **Session checkpoint convention is unchanged:** after any compaction or new
  session, read `production/session-state/active.md` first.
