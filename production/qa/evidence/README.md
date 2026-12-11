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
