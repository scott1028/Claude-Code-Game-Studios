// studio-hooks.ts — run the repo's Claude Code shell hooks (.claude/hooks/*.sh)
// under OpenCode by synthesizing the Claude hook payload on stdin.
//
// Mapping (mirrors .claude/settings.json):
//   PreToolUse Bash        -> validate-commit, validate-push
//   PreToolUse Write|Edit  -> validate-registry, validate-write
//   PreToolUse Read        -> validate-read
//   PostToolUse Write|Edit -> validate-assets, validate-skill-change
//   SessionStart           -> session-start, detect-gaps, log-instructions (first prompt per session)
//   PreCompact             -> pre-compact
//   Stop                   -> session-stop (async, on idle)
//   SubagentStart/Stop     -> log-agent / log-agent-stop + validate-agent-artifact
//   Notification           -> notify (fire-and-forget on permission evaluate)
//
// Blocking: a hook exiting 2 (or answering permissionDecision=deny) throws from
// execute.before, so the model sees the hook's reason as the tool error. Any
// other hook failure is logged and never blocks — hooks must not break sessions.

import { Plugin } from "@opencode/plugin"
import { spawn, spawnSync } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const TIMEOUTS: Record<string, number> = {
  "session-start.sh": 20_000,
  "detect-gaps.sh": 10_000,
  "log-instructions.sh": 10_000,
  "validate-commit.sh": 15_000,
  "validate-push.sh": 10_000,
  "validate-registry.sh": 15_000,
  "validate-write.sh": 15_000,
  "validate-read.sh": 10_000,
  "validate-assets.sh": 10_000,
  "validate-skill-change.sh": 5_000,
  "pre-compact.sh": 10_000,
  "session-stop.sh": 10_000,
  "log-agent.sh": 5_000,
  "log-agent-stop.sh": 5_000,
  "validate-agent-artifact.sh": 10_000,
  "notify.sh": 10_000,
}

const WRITE_TOOLS = new Set(["write", "edit", "patch", "multiedit"])
const BASH_TOOLS = new Set(["bash", "shell"])
const SUBAGENT_TOOLS = new Set(["subagent", "task"])

// Claude tool_name per opencode tool id; unmapped tools get no hooks.
function claudeToolName(tool: string): string | undefined {
  if (BASH_TOOLS.has(tool)) return "Bash"
  if (WRITE_TOOLS.has(tool)) return tool === "write" ? "Write" : "Edit"
  if (tool === "read") return "Read"
  return undefined
}

// opencode tool input -> Claude tool_input shape. Defensive: key names vary by
// version; hook-input.sh tolerates missing fields.
function claudeToolInput(tool: string, input: any): any {
  if (!input || typeof input !== "object") return {}
  const path = input.path ?? input.filePath ?? input.file ?? input.target
  if (BASH_TOOLS.has(tool)) return { command: String(input.command ?? "") }
  if (tool === "write") return { file_path: path, content: String(input.content ?? "") }
  if (WRITE_TOOLS.has(tool)) {
    const first = Array.isArray(input.edits) ? input.edits[0] : undefined
    return {
      file_path: path,
      old_string: input.oldString ?? input.old_string ?? first?.oldText ?? first?.old_string ?? "",
      new_string: input.newString ?? input.new_string ?? first?.newText ?? first?.new_string ?? "",
      replace_all: Boolean(input.replaceAll ?? input.replace_all ?? false),
    }
  }
  if (tool === "read")
    return { file_path: path, offset: input.offset, limit: input.limit }
  return input
}

function runHook(
  root: string,
  script: string,
  payload: any,
): { code: number | null; out: string; err: string } {
  const res = spawnSync("bash", [join(root, ".claude", "hooks", script)], {
    cwd: root,
    input: JSON.stringify(payload),
    encoding: "utf8",
    timeout: TIMEOUTS[script] ?? 10_000,
    env: { ...process.env, CLAUDE_PROJECT_DIR: root },
  })
  return { code: res.status, out: res.stdout ?? "", err: res.stderr ?? "" }
}

function runHookAsync(root: string, script: string, payload: any): void {
  try {
    const child = spawn("bash", [join(root, ".claude", "hooks", script)], {
      cwd: root,
      env: { ...process.env, CLAUDE_PROJECT_DIR: root },
      stdio: ["pipe", "ignore", "ignore"],
    })
    child.on("error", () => {})
    child.stdin.end(JSON.stringify(payload))
    setTimeout(() => child.kill(), TIMEOUTS[script] ?? 10_000).unref()
  } catch {
    /* never block the session on a logging hook */
  }
}

// Claude's exit-code-2 / permissionDecision contract -> throw to block.
function interpret(script: string, res: { code: number | null; out: string; err: string }): void {
  if (res.code === 2) throw new Error(res.err.trim() || `${script}: blocked by studio hook`)
  if (res.code !== 0 && res.code !== null) {
    console.error(`studio-hooks: ${script} exited ${res.code}: ${res.err.slice(0, 400)}`)
    return
  }
  const line = res.out.trim()
  if (!line.startsWith("{")) return
  try {
    const j = JSON.parse(line)
    const hso = j?.hookSpecificOutput ?? {}
    if (hso.permissionDecision === "deny")
      throw new Error(hso.permissionDecisionReason || `${script}: denied`)
    if (j.systemMessage) console.log(`studio-hooks: ${script}: ${String(j.systemMessage).slice(0, 400)}`)
  } catch (e) {
    if (e instanceof Error && e.message !== line && !String((e as any)?.message).startsWith("Unexpected")) throw e
  }
}

// Best-effort Claude-format transcript JSONL for scripts that read transcript_path.
function writeTranscript(messages: readonly any[]): string | undefined {
  try {
    const dir = mkdtempSync(join(tmpdir(), "studio-hooks-"))
    const file = join(dir, "transcript.jsonl")
    const lines = messages.map((m) => {
      const role = m?.role ?? m?.info?.role ?? "user"
      const parts = Array.isArray(m?.content) ? m.content : []
      const text = parts
        .map((p: any) => (typeof p === "string" ? p : p?.text ?? ""))
        .join("")
      return JSON.stringify({ type: role, message: { role, content: [{ type: "text", text }] }, text })
    })
    writeFileSync(file, lines.join("\n") + "\n")
    return file
  } catch {
    return undefined
  }
}

function extractText(result: any): string {
  try {
    if (typeof result === "string") return result
    const c = result?.content
    if (Array.isArray(c)) return c.map((p: any) => (typeof p === "string" ? p : p?.text ?? "")).join("")
    return String(result?.output ?? result?.text ?? "")
  } catch {
    return ""
  }
}

export default Plugin.define({
  id: "studio-hooks",
  async setup(ctx) {
    const root = (ctx.location as any)?.project?.canonical ?? ctx.location.directory
    const startedSessions = new Set<string>()

    // SessionStart equivalent: once per session, on its first prompt.
    await ctx.session.hook("prompt", (event) => {
      const sid = event.sessionID
      if (!sid || startedSessions.has(sid)) return
      startedSessions.add(sid)
      try {
        const payload = {
          hook_event_name: "SessionStart",
          session_id: sid,
          source: "startup",
          cwd: root,
        }
        for (const s of ["session-start.sh", "detect-gaps.sh", "log-instructions.sh"]) {
          const r = runHook(root, s, payload)
          if (r.out.trim()) console.log(`studio-hooks: ${s}: ${r.out.trim().slice(0, 600)}`)
        }
      } catch (e) {
        console.error(`studio-hooks: session-start failed: ${e}`)
      }
    })

    // PreToolUse equivalents.
    await ctx.tool.hook("execute.before", (event: any) => {
      try {
        const sid = event.sessionID ?? "opencode"
        const tool = String(event.tool ?? "")
        const base = {
          hook_event_name: "PreToolUse",
          session_id: sid,
          cwd: root,
          tool_name: claudeToolName(tool) ?? tool,
          tool_input: claudeToolInput(tool, event.input),
        }
        if (BASH_TOOLS.has(tool)) {
          for (const s of ["validate-commit.sh", "validate-push.sh"]) interpret(s, runHook(root, s, base))
        } else if (WRITE_TOOLS.has(tool)) {
          for (const s of ["validate-registry.sh", "validate-write.sh"]) interpret(s, runHook(root, s, base))
        } else if (tool === "read") {
          interpret("validate-read.sh", runHook(root, "validate-read.sh", base))
        } else if (SUBAGENT_TOOLS.has(tool)) {
          const agent = event.input?.subagent_type ?? event.input?.agent ?? event.input?.name
          runHookAsync(root, "log-agent.sh", {
            hook_event_name: "SubagentStart",
            session_id: sid,
            agent_type: agent,
            agent_id: String(event.callID ?? ""),
            cwd: root,
          })
        }
      } catch (e) {
        if (e instanceof Error && e.message.startsWith("studio-hooks")) throw e
        throw e // blocking decisions from interpret() must propagate
      }
    })

    // PostToolUse equivalents.
    await ctx.tool.hook("execute.after", async (event: any) => {
      try {
        const tool = String(event.tool ?? "")
        if (!WRITE_TOOLS.has(tool) && !SUBAGENT_TOOLS.has(tool)) return
        const sid = event.sessionID ?? "opencode"
        if (WRITE_TOOLS.has(tool)) {
          const payload = {
            hook_event_name: "PostToolUse",
            session_id: sid,
            cwd: root,
            tool_name: claudeToolName(tool) ?? tool,
            tool_input: claudeToolInput(tool, event.input),
          }
          for (const s of ["validate-assets.sh", "validate-skill-change.sh"]) interpret(s, runHook(root, s, payload))
        } else {
          const agent = event.input?.subagent_type ?? event.input?.agent ?? event.input?.name
          const last = extractText(event.result)
          const payload = {
            hook_event_name: "SubagentStop",
            session_id: sid,
            cwd: root,
            agent_type: agent,
            agent_id: String(event.callID ?? ""),
            last_assistant_message: last.slice(0, 20_000),
          }
          runHookAsync(root, "log-agent-stop.sh", payload)
          interpret("validate-agent-artifact.sh", runHook(root, "validate-agent-artifact.sh", payload))
        }
      } catch (e) {
        if (e instanceof Error && e.message.includes("blocked")) throw e
        console.error(`studio-hooks: execute.after failed: ${e}`)
      }
    })

    // PreCompact equivalent.
    await ctx.session.hook("compaction", (event: any) => {
      try {
        const payload = {
          hook_event_name: "PreCompact",
          trigger: "auto",
          session_id: event.sessionID ?? "opencode",
          cwd: root,
          transcript_path: writeTranscript(event.messages ?? []),
        }
        interpret("pre-compact.sh", runHook(root, "pre-compact.sh", payload))
      } catch (e) {
        if (e instanceof Error && e.message.includes("blocked")) throw e
        console.error(`studio-hooks: pre-compact failed: ${e}`)
      }
    })

    // Notification equivalent: fire-and-forget, off the critical path.
    await ctx.permission.hook("evaluate", (event: any) => {
      runHookAsync(root, "notify.sh", {
        hook_event_name: "Notification",
        notification_type: "permission_prompt",
        message: `${event.action ?? ""} ${JSON.stringify(event.resources ?? [])}`.trim(),
        cwd: root,
      })
    })

    // Stop equivalent: async checkpoint on idle.
    const controller = new AbortController()
    void (async () => {
      const seenIdle = new Set<string>()
      for await (const ev of ctx.event.subscribe({ signal: controller.signal })) {
        try {
          if (!String(ev.type).includes("idle")) continue
          const sid = (ev as any).properties?.sessionID ?? (ev as any).sessionID
          if (!sid) continue
          seenIdle.add(sid)
          runHookAsync(root, "session-stop.sh", { session_id: sid, cwd: root })
        } catch (e) {
          console.error(`studio-hooks: idle hook failed: ${e}`)
        }
      }
    })()

    return () => controller.abort()
  },
})
