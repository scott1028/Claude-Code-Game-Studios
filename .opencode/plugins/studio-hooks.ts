// studio-hooks.ts — run the repo's Claude Code shell hooks (.claude/hooks/*.sh)
// under OpenCode by synthesizing the Claude hook payload on stdin.
//
// Mapping (modeled on .claude/settings.json's hook wiring; not a full mirror —
// see .claude/docs/opencode-compat.md "Hook parity limits"):
//   PreToolUse Bash        -> validate-commit, validate-push
//   PreToolUse Write|Edit  -> validate-registry, validate-write
//   PreToolUse Read        -> validate-read
//   PostToolUse Write|Edit -> validate-assets, validate-skill-change (advisory)
//   SessionStart           -> session-start, detect-gaps, log-instructions (first prompt per session; logged only — no injection channel exists at session start)
//   PreCompact             -> pre-compact + session-start(source=compact), pushed into the compaction's system context so the checkpoint survives
//   Stop                   -> session-stop (async, on idle; the idle event exists in the v2.5.0 schema but its runtime firing has not been observed — see compat doc)
//   SubagentStart          -> log-agent (on subagent tool call)
//   SubagentStop           -> log-agent-stop + validate-agent-artifact on the child session's execution.succeeded/failed event — V2 subagents run in the background, so execute.after fires at spawn while the child is still running and can never see its output
//   Notification           -> notify (fire-and-forget on permission evaluate)
//
// Blocking: a hook exiting 2 (or answering permissionDecision=deny) throws a
// HookBlockError from execute.before, so the model sees the hook's reason as
// the tool error. Only HookBlockError propagates; any other failure is logged
// and never blocks (fail-open contract). PostToolUse and SubagentStop cannot
// block on OpenCode — a deny there is logged as a warning instead.
//
// Advisory channel: a hook's systemMessage / additionalContext has no OpenCode
// event of its own, so it is appended to the tool result content the model
// reads — directly for PostToolUse hooks, stashed by call id from PreToolUse
// ones and drained when the same call completes.

import { Plugin } from "@opencode/plugin"
import { spawn, spawnSync } from "node:child_process"
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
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

// A hook decision that must block (exit 2 / permissionDecision=deny). Callers
// discriminate with `instanceof HookBlockError` — never by message wording,
// which hooks are free to rephrase.
class HookBlockError extends Error {
  constructor(readonly script: string, reason: string) {
    super(reason)
    this.name = "HookBlockError"
  }
}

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

// Claude's exit-code-2 / permissionDecision contract -> HookBlockError.
// Returns advisory lines (systemMessage / additionalContext) for the caller
// to surface; other non-zero exits are logged, not surfaced.
function interpret(
  script: string,
  res: { code: number | null; out: string; err: string },
): string[] {
  if (res.code === 2) throw new HookBlockError(script, res.err.trim() || `${script}: blocked by studio hook`)
  if (res.code !== 0 && res.code !== null) {
    console.error(`studio-hooks: ${script} exited ${res.code}: ${res.err.slice(0, 400)}`)
    return []
  }
  const line = res.out.trim()
  if (!line.startsWith("{")) return []
  let j: any
  try {
    j = JSON.parse(line)
  } catch {
    return [] // not hook JSON after all
  }
  const hso = j?.hookSpecificOutput ?? {}
  if (hso.permissionDecision === "deny")
    throw new HookBlockError(script, hso.permissionDecisionReason || `${script}: denied`)
  const advisories: string[] = []
  if (j.systemMessage) advisories.push(String(j.systemMessage))
  if (hso.additionalContext) advisories.push(String(hso.additionalContext))
  return advisories
}

// Append advisory text to a tool result so the model sees it. Result shape
// varies by tool; mutate whichever content channel exists.
function injectAdvisory(event: any, lines: string[]): void {
  if (!lines.length) return
  const text = lines.map((l) => `[studio-hooks] ${l}`).join("\n")
  try {
    const result = event?.result
    if (Array.isArray(result?.content)) result.content.push({ type: "text", text })
    else if (typeof result?.output === "string") result.output += `\n${text}`
    else console.log(`studio-hooks: advisory (no result channel): ${text.slice(0, 400)}`)
  } catch (e) {
    console.error(`studio-hooks: advisory injection failed: ${e}`)
  }
}

// Best-effort Claude-format transcript JSONL for scripts that read a
// transcript path (validate-agent-artifact.sh reads agent_transcript_path).
// v2.5.0 context() elements are { type: "user"|"assistant", text?, content? }:
// the role lives on `type`, and user messages carry top-level `text` with no
// content array — reading only role/content produced all-empty user lines.
function messageRole(m: any): string {
  return String(m?.type ?? m?.role ?? m?.info?.role ?? "user")
}

function messageText(m: any): string {
  const parts = Array.isArray(m?.content) ? m.content : Array.isArray(m?.parts) ? m.parts : []
  const fromParts = parts.map((p: any) => (typeof p === "string" ? p : p?.text ?? "")).join("")
  return fromParts || (typeof m?.text === "string" ? m.text : "")
}

function writeTranscript(messages: readonly any[]): string | undefined {
  try {
    const dir = mkdtempSync(join(tmpdir(), "studio-hooks-"))
    const file = join(dir, "transcript.jsonl")
    const lines = messages.map((m) => {
      const role = messageRole(m)
      const text = messageText(m)
      return JSON.stringify({ type: role, message: { role, content: [{ type: "text", text }] }, text })
    })
    writeFileSync(file, lines.join("\n") + "\n")
    return file
  } catch {
    return undefined
  }
}

// Last assistant text from a ctx.session.context() message list; the element
// shape varies by version, so walk it defensively and fall back to "".
function lastAssistantText(context: any): string {
  try {
    const messages: any[] = Array.isArray(context) ? context : (context?.messages ?? [])
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (messageRole(m) !== "assistant") continue
      const text = messageText(m)
      if (text) return text
    }
  } catch {
    /* advisory only */
  }
  return ""
}

export default Plugin.define({
  id: "studio-hooks",
  async setup(ctx) {
    const root = (ctx.location as any)?.project?.canonical ?? ctx.location.directory
    // Startup sweep for transcript dirs leaked by crashed runs; only >24 h
    // old, so a hook still reading a fresh one can never race with this.
    try {
      const cutoff = Date.now() - 86_400_000
      for (const d of readdirSync(tmpdir())) {
        if (!d.startsWith("studio-hooks-")) continue
        const full = join(tmpdir(), d)
        try {
          if (statSync(full).mtimeMs < cutoff) rmSync(full, { recursive: true, force: true })
        } catch {
          /* best effort */
        }
      }
    } catch {
      /* tmpdir unreadable; nothing to clean */
    }
    const startedSessions = new Set<string>()
    // Eviction policy for the call/child maps below (m-E): entries are dropped
    // after STALE_MS or when the map passes MAX_TRACKED (oldest first), so a
    // lost execute.after or a swallowed terminal event cannot grow them for
    // the life of the server. Sweep runs on each tool call, cheap because it
    // no-ops under SWEEP_FLOOR entries.
    const STALE_MS = 10 * 60_000
    const MAX_TRACKED = 500
    const SWEEP_FLOOR = 64
    const sweep = <T extends { ts: number }>(m: Map<string, T>) => {
      if (m.size < SWEEP_FLOOR) return
      const cutoff = Date.now() - STALE_MS
      for (const [k, v] of m) if (v.ts < cutoff) m.delete(k)
      while (m.size > MAX_TRACKED) m.delete(m.keys().next().value as string)
    }
    // PreToolUse advisories keyed by tool call id, drained by execute.after.
    const pendingAdvisories = new Map<string, { lines: string[]; ts: number }>()
    // Background child sessions spawned through the subagent tool, awaiting
    // their execution.succeeded/failed event (SubagentStop equivalent).
    const runningChildren = new Map<string, { agent?: string; callId: string; ts: number }>()
    // Every child session id ever seen, kept after completion (bounded): a
    // child's idle events must never fire session-stop.sh.
    const childSids = new Set<string>()

    // SessionStart equivalent: once per session, on its first prompt. Output
    // has no injection channel before the model's first turn; it is logged
    // only (see opencode-compat.md "Hook parity limits").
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

    // PreToolUse equivalents. Only a HookBlockError may propagate; any other
    // failure logs and lets the tool run (fail-open contract).
    await ctx.tool.hook("execute.before", (event: any) => {
      sweep(pendingAdvisories)
      const advisories: string[] = []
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
          for (const s of ["validate-commit.sh", "validate-push.sh"]) advisories.push(...interpret(s, runHook(root, s, base)))
        } else if (WRITE_TOOLS.has(tool)) {
          for (const s of ["validate-registry.sh", "validate-write.sh"]) advisories.push(...interpret(s, runHook(root, s, base)))
        } else if (tool === "read") {
          advisories.push(...interpret("validate-read.sh", runHook(root, "validate-read.sh", base)))
        } else if (SUBAGENT_TOOLS.has(tool)) {
          const agent = event.input?.subagent_type ?? event.input?.agent ?? event.input?.name
          runHookAsync(root, "log-agent.sh", {
            hook_event_name: "SubagentStart",
            session_id: sid,
            agent_type: agent,
            agent_id: String(event.id ?? ""),
            cwd: root,
          })
        }
      } catch (e) {
        if (e instanceof HookBlockError) throw e
        console.error(`studio-hooks: execute.before failed (running tool anyway): ${e}`)
      }
      if (advisories.length && event.id) pendingAdvisories.set(String(event.id), { lines: advisories, ts: Date.now() })
    })

    // PostToolUse equivalents. OpenCode fires this after the call settled; it
    // cannot block, so a hook denial here is logged as a warning. Runs only on
    // completed calls; stashed PreToolUse advisories are injected either way.
    await ctx.tool.hook("execute.after", async (event: any) => {
      sweep(pendingAdvisories)
      sweep(runningChildren)
      const callId = String(event.id ?? "")
      const stashedEntry = pendingAdvisories.get(callId)
      if (stashedEntry) pendingAdvisories.delete(callId)
      const stashed = stashedEntry?.lines

      // SubagentStop anchor: the spawn returns while the child is still
      // running; remember its session id and let the lifecycle event below
      // fire when it actually finishes.
      if (SUBAGENT_TOOLS.has(String(event.tool ?? ""))) {
        const childSid = event.result?.metadata?.sessionID
        if (typeof childSid === "string" && childSid) {
          runningChildren.set(childSid, {
            agent: event.input?.subagent_type ?? event.input?.agent ?? event.input?.name,
            callId,
            ts: Date.now(),
          })
          childSids.add(childSid)
          while (childSids.size > MAX_TRACKED) childSids.delete(childSids.values().next().value as string)
        }
        injectAdvisory(event, stashed ?? [])
        return
      }

      if (event.status !== "completed") {
        injectAdvisory(event, stashed ?? [])
        return
      }
      const tool = String(event.tool ?? "")
      if (!WRITE_TOOLS.has(tool)) {
        injectAdvisory(event, stashed ?? [])
        return
      }
      try {
        const payload = {
          hook_event_name: "PostToolUse",
          session_id: event.sessionID ?? "opencode",
          cwd: root,
          tool_name: claudeToolName(tool) ?? tool,
          tool_input: claudeToolInput(tool, event.input),
        }
        const advisories = [...(stashed ?? [])]
        for (const s of ["validate-assets.sh", "validate-skill-change.sh"]) {
          try {
            advisories.push(...interpret(s, runHook(root, s, payload)))
          } catch (e) {
            if (e instanceof HookBlockError) console.error(`studio-hooks: ${e.script} denied a completed write (PostToolUse cannot block): ${e.message}`)
            else throw e
          }
        }
        injectAdvisory(event, advisories)
      } catch (e) {
        console.error(`studio-hooks: execute.after failed: ${e}`)
        injectAdvisory(event, stashed ?? [])
      }
    })

    // PreCompact equivalent. pre-compact.sh logs the compaction; OpenCode
    // never re-fires SessionStart(source=compact) the way Claude Code does, so
    // the session checkpoint would reach no one after a compaction — push it
    // into the compaction's system context as { type:"text", text } parts
    // (injection proof: production/qa/evidence/, compaction scenario).
    await ctx.session.hook("compaction", (event: any) => {
      const sid = event.sessionID ?? "opencode"
      try {
        const payload = {
          hook_event_name: "PreCompact",
          trigger: "auto",
          session_id: sid,
          cwd: root,
          transcript_path: writeTranscript(event.messages ?? []),
        }
        for (const line of interpret("pre-compact.sh", runHook(root, "pre-compact.sh", payload))) {
          pushSystemContext(event, line)
        }
      } catch (e) {
        if (e instanceof HookBlockError) console.error(`studio-hooks: ${e.script} denied compaction (cannot block here): ${e.message}`)
        else console.error(`studio-hooks: pre-compact failed: ${e}`)
      }
      try {
        const r = runHook(root, "session-start.sh", {
          hook_event_name: "SessionStart",
          session_id: sid,
          source: "compact",
          cwd: root,
        })
        if (r.out.trim()) pushSystemContext(event, r.out.trim().slice(0, 8_000))
      } catch (e) {
        console.error(`studio-hooks: compact checkpoint injection failed: ${e}`)
      }
    })

    // Notification equivalent: fire-and-forget, off the critical path.
    // permission.evaluate can fire several times per prompt; one notify.sh
    // per session per window is enough (throttle keyed by session so a busy
    // session cannot mute notifications for the others).
    const lastNotifyAt = new Map<string, number>()
    await ctx.permission.hook("evaluate", (event: any) => {
      const key = String(event.sessionID ?? "global")
      const now = Date.now()
      if (now - (lastNotifyAt.get(key) ?? 0) < 2_000) return
      lastNotifyAt.set(key, now)
      for (const [k, t] of lastNotifyAt) if (now - t >= 2_000) lastNotifyAt.delete(k)
      runHookAsync(root, "notify.sh", {
        hook_event_name: "Notification",
        notification_type: "permission_prompt",
        message: `${event.action ?? ""} ${JSON.stringify(event.resources ?? [])}`.trim(),
        cwd: root,
      })
    })

    // SubagentStop + Stop equivalents on session lifecycle events.
    // TODO(studio-hooks parity): validate-agent-artifact cannot block a
    // finished background subagent — OpenCode exposes no synchronous stop
    // hook — so its reason is logged as a warning. See
    // .claude/docs/opencode-compat.md "Hook parity limits".
    const finishChild = async (childSid: string, run: { agent?: string; callId: string }) => {
      try {
        let context: any
        try {
          // Object-form argument — the server signature is context({ sessionID })
          // (positional throws a SchemaError, which used to leave every child
          // transcript empty and validate-agent-artifact silently inert).
          context = await (ctx.session as any).context?.({ sessionID: childSid })
        } catch {
          /* belt-and-suspenders: send what we have */
        }
        const messages: any[] = Array.isArray(context) ? context : (context?.messages ?? [])
        const transcriptPath = writeTranscript(messages)
        const payload: any = {
          hook_event_name: "SubagentStop",
          // NOTE(id asymmetry, m-D): SubagentStart fires on the PARENT session
          // with the parent's tool-call id; SubagentStop fires when the CHILD
          // session finishes, so session_id is the child's and agent_id is the
          // parent call id recorded at spawn. Claude Code keys both on the
          // agent run; there is no shared id to reconcile them by here.
          session_id: childSid,
          cwd: root,
          agent_type: run.agent,
          agent_id: run.callId,
          last_assistant_message: lastAssistantText(context).slice(0, 20_000),
        }
        // Only present when readable: the hook treats a named-but-empty path
        // as a broken artifact contract and warns on it.
        if (transcriptPath) payload.agent_transcript_path = transcriptPath
        runHookAsync(root, "log-agent-stop.sh", payload)
        try {
          for (const line of interpret("validate-agent-artifact.sh", runHook(root, "validate-agent-artifact.sh", payload))) {
            console.log(`studio-hooks: validate-agent-artifact: ${line.slice(0, 600)}`)
          }
        } catch (e) {
          if (e instanceof HookBlockError) console.error(`studio-hooks: validate-agent-artifact flagged ${run.agent ?? "subagent"} (advisory only): ${e.message}`)
          else throw e
        }
      } catch (e) {
        console.error(`studio-hooks: subagent-stop failed: ${e}`)
      }
    }

    const controller = new AbortController()
    void (async () => {
      const seenIdle = new Set<string>()
      for await (const ev of ctx.event.subscribe({ signal: controller.signal })) {
        try {
          // Event payloads carry their fields under `data` in v2.5.0
          // (`properties` is the older shape; kept as fallback). Reading only
          // `properties` left sessionID undefined on every event, so no child
          // ever matched and SubagentStop silently never fired.
          const p: any = (ev as any).data ?? (ev as any).properties ?? {}
          // Renew tracked children on any of their events (N16): a child
          // still emitting events is working, not leaked — pure time-based
          // eviction would drop it mid-run and its terminal event would then
          // be ignored. Tradeoff: the MAX_TRACKED cap can still evict the
          // oldest children under extreme (>500) concurrent spawns; STALE_MS
          // only applies to children that went completely silent.
          if (runningChildren.size && p.sessionID) {
            const tracked = runningChildren.get(p.sessionID)
            if (tracked) tracked.ts = Date.now()
          }
          const type = String(ev.type)
          // Terminal events only. The vocabulary also carries
          // session.execution.started / .interrupted; treating `started` as a
          // finish would run finishChild while the child is still running and
          // drop it from the map, so the real terminal event gets ignored.
          if (
            (type.endsWith("session.execution.succeeded") || type.endsWith("session.execution.failed")) &&
            runningChildren.has(p.sessionID)
          ) {
            finishChild(p.sessionID, runningChildren.get(p.sessionID)!)
            runningChildren.delete(p.sessionID)
            continue
          }
          if (!type.includes("idle")) continue
          const sid = p.sessionID ?? (ev as any).sessionID
          // A child session going idle is not the user's session stopping;
          // session-stop.sh must fire once per top-level session only.
          if (!sid || seenIdle.has(sid) || childSids.has(sid)) continue
          seenIdle.add(sid)
          let transcriptPath: string | undefined
          try {
            const context = await (ctx.session as any).context?.({ sessionID: sid })
            transcriptPath = writeTranscript(Array.isArray(context) ? context : (context?.messages ?? []))
          } catch {
            /* Stop payload stays valid without a transcript */
          }
          runHookAsync(root, "session-stop.sh", {
            hook_event_name: "Stop",
            session_id: sid,
            cwd: root,
            ...(transcriptPath ? { transcript_path: transcriptPath } : {}),
          })
        } catch (e) {
          console.error(`studio-hooks: lifecycle hook failed: ${e}`)
        }
      }
    })()

    return () => controller.abort()
  },
})

function pushSystemContext(event: any, text: string): void {
  if (!text) return
  // Parts shape per the compaction event docs ({ type, text }), not a bare
  // string — see production/qa/evidence/ for the injection proof.
  if (Array.isArray(event?.system)) event.system.push({ type: "text", text })
  else console.log(`studio-hooks: compaction context (no system channel): ${text.slice(0, 300)}`)
}
