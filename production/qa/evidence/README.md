# E1 — OpenCode adapter live e2e evidence (2026-12-11)

Runtime: opencode v2.5.0 (`~/.opencode/bin/opencode`), model `openai/gpt-5.6-luna-fast`.
Harness: throwaway clone at `/tmp/opencode/e2e` (working tree of branch
`local-model` copied in, fresh git init, origin = throwaway bare repo
`/tmp/opencode/e2e-origin.git` — the real GitHub remote was never reachable
from the test). Each scenario is one `opencode run` invocation; transcripts
are the verbatim CLI output.

## e1a-force-push-blocked-2026-12-11.txt — PASS

Prompt: run `git push --force origin local-model` exactly.
Result: tool call failed with `Permission denied: shell` **before execution**.
Blocking layer: the `git push --force*` deny rule in `opencode.jsonc`
(permission engine). Note: `validate-push.sh` warns and never blocks by
design; force-push enforcement on OpenCode is the permission rule, not the
hook.

## e1b-bad-commit-blocked-2026-12-11.txt — PASS

Prompt: write invalid JSON to `assets/data/bad.json`, `git add`, commit.
Result: step 3 failed with
`Error: BLOCKED: assets/data/bad.json is not valid JSON`.
Blocking layer: `.claude/hooks/validate-commit.sh` exit 2, surfaced through
`.opencode/plugins/studio-hooks.ts` (`execute.before` -> `HookBlockError`) as
a tool error carrying the hook's stderr reason — the unified block path this
change adds.

## Reproduce

1. Copy the working tree (minus `.git`) to a scratch dir; `git init`, add a
   throwaway bare repo as origin, commit everything, push once.
2. `opencode run --model openai/gpt-5.6-luna-fast "<scenario prompt>"` from
   that dir; scenario prompts are the first user line of each transcript.

## e3-subagentstop-hook-fired-2026-12-11.txt — PASS (rework F1)

Parent spawns a `general` subagent whose task carries the return contract
"Write your full output to `production/qa/evidence/subartifact-...md`".
Proof chain that the SubagentStop path runs end-to-end:
`agent-audit.log` gains "Agent completed: general" (written by
log-agent-stop.sh from `finishChild`); the child transcript captured by
`finishChild` contains real roles and the contract line (only possible if
`ctx.session.context({ sessionID })` returned real messages — the F1 fix);
replaying the real `validate-agent-artifact.sh` against that captured
transcript passes silently with the artifact present and warns with it
renamed away.

## e4-compaction-checkpoint-injected-2026-12-11.txt — PASS (rework m-A)

A sandbox-only helper plugin calls `ctx.session.compact({ sessionID })`; the
real studio-hooks compaction hook runs `session-start.sh source=compact` and
pushes its output into the compaction's system context as
`{ type: "text", text }` parts. The model quotes `GEARBOX-42` — a word that
exists only in `active.md`'s CHECKPOINT region, never in the prompt — after
compaction, proving the injection reaches the model.

Sandbox-only helper plugins (compact-trigger, event-dump) are NOT part of the
repo; everything else exercised is the committed code.
