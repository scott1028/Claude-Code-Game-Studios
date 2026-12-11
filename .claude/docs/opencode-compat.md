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
- **Skill file paths** are repo-relative (`.claude/skills/<name>/...`). The
  `${CLAUDE_SKILL_DIR}` placeholder is Claude Code only; do not expect it to
  expand here.
- **Hooks behave the same.** The write/read/commit/push validators run through
  `.opencode/plugins/studio-hooks.ts`; a blocked action surfaces as a tool
  error carrying the hook's reason.
- **Session checkpoint convention is unchanged:** after any compaction or new
  session, read `production/session-state/active.md` first.
