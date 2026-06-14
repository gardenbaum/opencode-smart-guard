# opencode-smart-guard

A "smart" auto-permission mode for opencode's `bash` tool. Mirrors Claude
Code's auto-accept behaviour: safe commands run silently, risky ones are
blocked or escalated — but the decision is made by a combination of regex
fast-paths **and** an LLM judge, not a static allowlist.

## Install

```sh
cd ~/code  # or wherever you keep projects
git clone https://github.com/gardenbaum/opencode-smart-guard.git
cd opencode-smart-guard
bun install
```

Then symlink (or copy) the plugin source into your opencode plugins dir:

```sh
ln -s "$(pwd)/src/smart-guard.ts" ~/.config/opencode/plugins/smart-guard.ts
ln -s "$(pwd)/commands/guard.md" ~/.config/opencode/commands/guard.md
```

Or add it as an npm package in your `opencode.jsonc`:

```jsonc
{ "plugin": ["opencode-smart-guard"] }
```

## What it does

Every `bash` tool call is classified through three tiers:

1. **Fast allow** — matches a safe-prefix regex (`ls`, `cat`, `git status`,
   `bun run`, …) → runs without further checks.
2. **Fast block** — matches a hard-deny regex (`rm -rf /`, `mkfs`, `sudo`,
   `curl | sh`, force-push to `main`/`master`, …) → tool is blocked.
3. **LLM judge** — anything ambiguous gets evaluated by a separate LLM
   session. The judge model is auto-discovered by scanning all configured
   providers and picking the model whose ID contains the earliest keyword
   from `OPENCODE_SMART_GUARD_PREFER`; ties keep the provider's own
   `models[]` order. Override with `OPENCODE_SMART_GUARD_MODEL`. The LLM
   returns `{ verdict: "allow" | "block" | "ask", reason }`.
4. **Cache** — verdicts are cached in-memory for 5 minutes keyed by exact
   command string. Repeated calls cost nothing.
5. **Recursion-safe** — the guard session is tracked by `sessionID`, so its
   own internal tool calls are not re-evaluated.

## Runtime toggle

State is read on every call from `~/.config/opencode/smart-guard.state`:

- File missing or content `on` → enabled
- Content `off` → disabled (commands pass through unmoderated)

Toggle from inside opencode with the slash command:

```
/guard
```

It flips the state file and the plugin shows a toast in the TUI confirming
the new state. The next `bash` call uses the new state.

## Configuration

All knobs are environment variables:

| Variable                          | Default                  | Description                                   |
| --------------------------------- | ------------------------ | --------------------------------------------- |
| `OPENCODE_SMART_GUARD`            | `1` (enabled)            | Set to `0` to disable the plugin              |
| `OPENCODE_SMART_GUARD_MODEL`      | auto (smallest available) | `providerID/modelID` override for the judge — warns on stderr if it doesn't match a configured model |
| `OPENCODE_SMART_GUARD_PREFER`     | `haiku,mini,nano,flash,small,lite` | Comma-separated tier keywords matched as **case-insensitive substrings** against model IDs. Lowest-index match wins; within a tie, the provider's own `models[]` order is preserved. Set to `""` to disable tier picking and fall back to the configured `data.default` per provider. Custom hints should be picked carefully — `PREFER="gpt"` would match every GPT model. |
| `OPENCODE_SMART_GUARD_TIMEOUT`    | `8000` ms                | LLM call timeout                              |
| `OPENCODE_SMART_GUARD_CACHE_TTL`  | `300000` ms (5 min)      | Cache entry lifetime                          |
| `OPENCODE_SMART_GUARD_FAIL`       | `block`                  | `block` or `allow` on LLM failure             |
| `OPENCODE_SMART_GUARD_VERBOSE`    | `0`                      | Set to `1` for debug logs in stderr           |

## Verdict semantics

- `allow` — tool runs, no prompt.
- `block` — `tool.execute.before` throws, the LLM sees the error and
  understands the command was rejected. You see the reason in the TUI.
- `ask` — also throws, but with a "NEEDS USER APPROVAL" message. Re-run
  the same command in chat to explicitly proceed.

## Development

```sh
bun install
bun run typecheck
```

The plugin is a single TypeScript file at `src/smart-guard.ts`. Edit it,
typecheck, and your next opencode session picks it up (the symlink
under `~/.config/opencode/plugins/` points to the source).

## Cost

Each ambiguous command = one extra LLM call (small/fast model). With
caching, repeated commands in the same session are free. On a typical
coding session expect 5–20 extra calls per hour.

## License

MIT
