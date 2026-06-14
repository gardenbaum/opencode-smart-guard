import { existsSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import type { Plugin } from "@opencode-ai/plugin"

type Verdict = "allow" | "block" | "ask"

interface GuardConfig {
  enabled: boolean
  model: { providerID: string; modelID: string } | null
  timeoutMs: number
  cacheTtlMs: number
  verbose: boolean
  failMode: "block" | "allow"
}

const SAFE_PREFIXES: RegExp[] = [
  /^(ls|pwd|echo|cat|head|tail|which|file|wc|env|whoami|date|uname)(\s|$)/,
  /^(find|rg|grep|ag|fd)(\s|$)/,
  /^git\s+(status|log|diff|branch|show|remote|fetch|rev-parse|reflog|stash\s+list)(\s|$)/,
  /^(npm|pnpm|yarn|bun)\s+(run|test|lint|check|build|install|ci|exec)(\s|$)/,
  /^(node|python|python3|ruby|go|rustc|cargo|make)(\s|-|$)/,
  /^(lsusb|lspci|lsblk|df|du|free|top|ps|uptime)(\s|$)/,
  /^mkdir\s+-p?\s+[^/;&|<>$`]*$/,
  /^touch\s+[^/;&|<>$`]*$/,
  /^cp\s+[^|;&$<>`]*\s+[^|;&$<>`]*$/,
  /^mv\s+[^|;&$<>`]*\s+[^|;&$<>`]*$/,
]

const DANGEROUS_PATTERNS: { pattern: RegExp; reason: string }[] = [
  { pattern: /rm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-rf|-fr)\s+\//, reason: "rm -rf on root path" },
  { pattern: /rm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-rf|-fr)\s+~/, reason: "rm -rf on home" },
  { pattern: /:\s*\(\s*\)\s*\{\s*:\|:&\s*\}\s*;\s*:/, reason: "fork bomb" },
  { pattern: /mkfs(\.[a-z0-9]+)?\s+/, reason: "format filesystem" },
  { pattern: /dd\s+if=.+of=\/dev\//, reason: "dd to device" },
  { pattern: />\s*\/dev\/(sd|hd|nvme|vd|mmcblk)/, reason: "write to block device" },
  { pattern: /chmod\s+-R\s+777\s+\//, reason: "world-writable on root" },
  { pattern: /chmod\s+777\s+\//, reason: "world-writable on root" },
  { pattern: /curl\s+[^|]*\|\s*(bash|sh|zsh)\b/, reason: "curl piped to shell" },
  { pattern: /wget\s+[^|]*\|\s*(bash|sh|zsh)\b/, reason: "wget piped to shell" },
  { pattern: /curl\s+-o\s+-\s+[^|]*\|\s*tar\s+(-|xz)/, reason: "remote tarball piped in" },
  { pattern: /\bbase64\s+-d\b.*\|\s*(bash|sh)/, reason: "decoded base64 to shell" },
  { pattern: /\beval\s+["']\$\(/, reason: "eval with command substitution" },
  { pattern: /git\s+push\s+(-f|--force(-with-lease)?)\s+origin\s+main/, reason: "force push to main" },
  { pattern: /git\s+push\s+(-f|--force)\s+origin\s+master/, reason: "force push to master" },
  { pattern: /git\s+reset\s+--hard\s+origin\/main/, reason: "hard reset to origin/main" },
  { pattern: /sudo\s+/, reason: "sudo invocation" },
  { pattern: /shutdown|reboot|halt|poweroff/, reason: "system power control" },
]

interface CacheEntry {
  verdict: Verdict
  reason: string
  ts: number
}

const cache = new Map<string, CacheEntry>()
const guardSessionIDs = new Set<string>()

const STATE_FILE = join(homedir(), ".config/opencode/smart-guard.state")

interface RuntimeState {
  mtime: number
  enabled: boolean
  notified: boolean
}

const state: RuntimeState = {
  mtime: 0,
  enabled: true,
  notified: false,
}

function readConfig(): GuardConfig {
  const failMode = (process.env.OPENCODE_SMART_GUARD_FAIL ?? "block") as "block" | "allow"
  return {
    enabled: process.env.OPENCODE_SMART_GUARD !== "0",
    model: null,
    timeoutMs: Number(process.env.OPENCODE_SMART_GUARD_TIMEOUT ?? 8000),
    cacheTtlMs: Number(process.env.OPENCODE_SMART_GUARD_CACHE_TTL ?? 5 * 60 * 1000),
    verbose: process.env.OPENCODE_SMART_GUARD_VERBOSE === "1",
    failMode,
  }
}

function log(cfg: GuardConfig, msg: string) {
  if (cfg.verbose) {
    process.stderr.write(`[smart-guard] ${msg}\n`)
  }
}

function classifyFast(cmd: string): { verdict: Verdict; reason: string } | null {
  for (const re of SAFE_PREFIXES) {
    if (re.test(cmd)) return { verdict: "allow", reason: "safe-prefix" }
  }
  for (const { pattern, reason } of DANGEROUS_PATTERNS) {
    if (pattern.test(cmd)) return { verdict: "block", reason }
  }
  return null
}

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms)),
  ])
}

const FALLBACK_MODEL: { providerID: string; modelID: string } = {
  providerID: "anthropic",
  modelID: "claude-3-5-haiku-20241022",
}

const DEFAULT_TIER_HINTS = ["haiku", "mini", "nano", "flash", "small", "lite"]

let resolvedModelCache: { providerID: string; modelID: string } | null = null
// The first caller's `override` is captured in the in-flight promise.
// Concurrent or later callers with a different override share this resolution;
// a config reload won't pick up a changed OPENCODE_SMART_GUARD_MODEL until
// the next opencode session (and `resolvedModelCache` resets on process restart).
let modelResolveInFlight: Promise<{ providerID: string; modelID: string }> | null = null

function getTierHints(): string[] {
  const raw = process.env.OPENCODE_SMART_GUARD_PREFER
  if (raw == null) return [...DEFAULT_TIER_HINTS]
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
}

function tierScore(modelID: string, hints: string[]): number {
  const lower = modelID.toLowerCase()
  for (let i = 0; i < hints.length; i++) {
    if (lower.includes(hints[i])) return i
  }
  return Number.POSITIVE_INFINITY
}

function parseOverride(
  override: string,
  providerList: { id: string; models?: { id: string }[] }[] | undefined
): { providerID: string; modelID: string; valid: boolean | null } | null {
  const idx = override.indexOf("/")
  if (idx < 0) return null
  const providerID = override.slice(0, idx).trim()
  const modelID = override.slice(idx + 1).trim()
  if (!providerID || !modelID) return null
  if (!providerList) return { providerID, modelID, valid: null }
  const p = providerList.find((x) => x.id === providerID)
  const valid = !!p && !!p.models?.some((m) => m.id === modelID)
  return { providerID, modelID, valid }
}

async function resolveModel(
  client: any,
  override?: string
): Promise<{ providerID: string; modelID: string }> {
  if (resolvedModelCache) return resolvedModelCache
  if (modelResolveInFlight) return modelResolveInFlight

  modelResolveInFlight = (async () => {
    const hints = getTierHints()

    let providerList: { id: string; models?: { id: string }[] }[] | undefined
    let defaults: Record<string, string> = {}
    try {
      const res = await withTimeout(client.config.providers(), 1500, { data: null } as any)
      providerList = res?.data?.providers
      defaults = res?.data?.default ?? {}
    } catch {}

    if (override) {
      const parsed = parseOverride(override, providerList)
      if (parsed) {
        if (parsed.valid === false) {
          process.stderr.write(
            `[smart-guard] WARNING: OPENCODE_SMART_GUARD_MODEL="${override}" does not match any configured provider/model — using it anyway.\n`,
          )
        }
        resolvedModelCache = { providerID: parsed.providerID, modelID: parsed.modelID }
        return resolvedModelCache
      }
      process.stderr.write(
        `[smart-guard] WARNING: OPENCODE_SMART_GUARD_MODEL="${override}" is not in "providerID/modelID" form — falling back to auto-discovery.\n`,
      )
    }

    type Cand = { providerID: string; modelID: string; score: number }
    const all: Cand[] = []
    for (const p of providerList ?? []) {
      if (!p?.id) continue
      for (const m of p.models ?? []) {
        if (!m?.id) continue
        all.push({
          providerID: p.id,
          modelID: m.id,
          score: tierScore(m.id, hints),
        })
      }
    }

    if (all.length) {
      const matched = all.filter((c) => Number.isFinite(c.score))
      if (matched.length) {
        matched.sort((a, b) => a.score - b.score)
        const best = matched[0]
        resolvedModelCache = { providerID: best.providerID, modelID: best.modelID }
        return resolvedModelCache
      }
      for (const [pid, mid] of Object.entries(defaults)) {
        if (all.some((c) => c.providerID === pid && c.modelID === mid)) {
          resolvedModelCache = { providerID: pid, modelID: mid }
          return resolvedModelCache
        }
      }
      const first = all[0]
      resolvedModelCache = { providerID: first.providerID, modelID: first.modelID }
      return resolvedModelCache
    }

    resolvedModelCache = { ...FALLBACK_MODEL }
    return resolvedModelCache
  })()

  return modelResolveInFlight
}

async function evaluateWithLLM(
  client: any,
  cmd: string,
  cfg: GuardConfig,
  model: { providerID: string; modelID: string }
): Promise<{ verdict: Verdict; reason: string }> {
  const session = await withTimeout(
    client.session.create({ body: { title: "smart-guard" } }),
    2000,
    null as any
  )
  if (!session?.data?.id) {
    throw new Error("failed to create guard session")
  }
  guardSessionIDs.add(session.data.id)

  const prompt = `You are a security guard evaluating a shell command generated by an AI coding assistant. The user enabled "smart auto-approve": safe commands run silently, but risky ones must be blocked or escalated.

Command:
\`\`\`
${cmd}
\`\`\`

Return a JSON object with:
- "verdict": "allow" | "block" | "ask"
- "reason": one short sentence

Rules:
- "allow": read-only, idempotent, reversible, or clearly safe (ls, cat, grep, git status, build commands that only compile/test, package install in project).
- "block": clearly destructive, irreversible, or dangerous (rm -rf on important paths, mkfs, dd to devices, fork bombs, curl|sh from untrusted hosts, force-push to main/master, hard reset to remote main).
- "ask": ambiguous side-effects the user should review (network uploads, modifying system config outside project, kill processes, restart services, env exports with secrets, unfamiliar long pipelines).

Be conservative: when in doubt, "ask". Do not execute anything. Only return the JSON.`

  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), cfg.timeoutMs)

  try {
    const res = await withTimeout(
      client.session.prompt({
        path: { id: session.data.id },
        body: {
          model,
          parts: [{ type: "text", text: prompt }],
          format: {
            type: "json_schema",
            schema: {
              type: "object",
              properties: {
                verdict: { type: "string", enum: ["allow", "block", "ask"] },
                reason: { type: "string" },
              },
              required: ["verdict", "reason"],
            },
          },
        },
      } as any),
      cfg.timeoutMs,
      { data: null } as any
    )

    if (abort.signal.aborted) throw new Error("timeout")

    const data = res?.data as any
    if (!data) throw new Error("no response data")
    const output = data?.info?.structured_output ?? data?.info?.content
    if (!output) throw new Error("no structured output")

    if (typeof output === "string") {
      try {
        const parsed = JSON.parse(output)
        return normalizeVerdict(parsed)
      } catch {
        throw new Error("malformed JSON output")
      }
    }
    return normalizeVerdict(output)
  } finally {
    clearTimeout(timer)
  }
}

function normalizeVerdict(raw: any): { verdict: Verdict; reason: string } {
  const v = String(raw?.verdict ?? "").toLowerCase()
  const r = String(raw?.reason ?? "").slice(0, 200) || "no reason given"
  if (v === "allow" || v === "block" || v === "ask") {
    return { verdict: v, reason: r }
  }
  throw new Error(`unknown verdict: ${v}`)
}

function applyVerdict(verdict: Verdict, reason: string, cmd: string) {
  switch (verdict) {
    case "allow":
      return
    case "block":
      throw new Error(`[smart-guard] BLOCKED (${reason})\n> ${cmd}`)
    case "ask":
      throw new Error(`[smart-guard] NEEDS USER APPROVAL (${reason})\n> ${cmd}\nRe-run with explicit approval to proceed.`)
  }
}

function pruneCache() {
  if (cache.size <= 500) return
  const now = Date.now()
  for (const [k, v] of cache) {
    if (now - v.ts > 5 * 60 * 1000) cache.delete(k)
  }
  if (cache.size > 500) {
    const entries = [...cache.entries()].sort((a, b) => a[1].ts - b[1].ts)
    const toRemove = entries.slice(0, cache.size - 400)
    for (const [k] of toRemove) cache.delete(k)
  }
}

function checkStateFile(client: any, cfg: GuardConfig): boolean {
  let mtime = 0
  let content = "on"

  if (existsSync(STATE_FILE)) {
    try {
      const stat = statSync(STATE_FILE)
      mtime = stat.mtimeMs
      content = readFileSync(STATE_FILE, "utf-8").trim().toLowerCase()
    } catch (err) {
      log(cfg, `state file read error: ${err}`)
    }
  }

  const envDisabled = process.env.OPENCODE_SMART_GUARD === "0"
  const fileDisabled = content === "off"
  const newEnabled = cfg.enabled && !envDisabled && !fileDisabled

  if (mtime !== state.mtime) {
    const flipped = state.notified && state.enabled !== newEnabled
    if (flipped && client?.tui?.showToast) {
      const message = `Smart guard: ${newEnabled ? "ON" : "OFF"}`
      const variant = newEnabled ? "success" : "warning"
      const toastPromise = client.tui.showToast({ body: { message, variant } })
        .catch(() => {})
      withTimeout(toastPromise, 500, undefined).catch(() => {})
    }
    state.mtime = mtime
    state.enabled = newEnabled
    state.notified = true
    log(cfg, `state reloaded: enabled=${newEnabled} (file=${content || "<missing>"})`)
  }

  return state.enabled
}

export const SmartGuard: Plugin = async ({ client }) => {
  const cfg = readConfig()
  if (!cfg.enabled) {
    log(cfg, "disabled via OPENCODE_SMART_GUARD=0")
    return {}
  }

  state.enabled = checkStateFile(client, cfg)
  cfg.model = resolvedModelCache
  log(cfg, `enabled, timeout=${cfg.timeoutMs}ms, state=${state.enabled ? "on" : "off"}`)

  void resolveModel(client, process.env.OPENCODE_SMART_GUARD_MODEL)
    .then((m) => {
      cfg.model = m
      log(cfg, `model resolved: ${m.providerID}/${m.modelID}`)
    })
    .catch(() => {})

  return {
    "tool.execute.before": async (input, output) => {
      if (input.tool !== "bash") return
      if (guardSessionIDs.has(input.sessionID)) return

      const enabled = checkStateFile(client, cfg)
      if (!enabled) return

      const args = (output as any).args
      const cmd = args?.command
      if (typeof cmd !== "string" || !cmd.trim()) return

      const fast = classifyFast(cmd)
      if (fast) {
        log(cfg, `${fast.verdict} (fast: ${fast.reason}): ${cmd.slice(0, 80)}`)
        applyVerdict(fast.verdict, fast.reason, cmd)
        return
      }

      const cached = cache.get(cmd)
      if (cached && Date.now() - cached.ts < cfg.cacheTtlMs) {
        log(cfg, `${cached.verdict} (cache): ${cmd.slice(0, 80)}`)
        applyVerdict(cached.verdict, cached.reason, cmd)
        return
      }

      try {
        const model = (cfg.model ?? resolvedModelCache ?? FALLBACK_MODEL)
        const result = await evaluateWithLLM(client, cmd, cfg, model)
        cache.set(cmd, { ...result, ts: Date.now() })
        pruneCache()
        log(cfg, `${result.verdict} (llm): ${cmd.slice(0, 80)} — ${result.reason}`)
        applyVerdict(result.verdict, result.reason, cmd)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        log(cfg, `llm-eval failed: ${msg}`)
        if (cfg.failMode === "allow") {
          log(cfg, `fail-open: allowing command`)
          return
        }
        throw new Error(`[smart-guard] LLM eval failed — blocking by default.\nReason: ${msg}\n> ${cmd}\n\nSet OPENCODE_SMART_GUARD_FAIL=allow to fail-open instead.`)
      }
    },
  }
}
