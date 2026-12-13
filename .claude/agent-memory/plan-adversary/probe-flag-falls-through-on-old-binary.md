---
name: probe-flag-falls-through-on-old-binary
description: A new read-only/probe flag on a CLI whose parser pushes unknown args into positionals makes an older binary run the real command when the flag is appended to a normal argv
metadata:
  type: feedback
---

When a plan adds a "check"/"dry"/"probe" flag that ignores positionals, check what an OLDER binary does with the same argv. Ralph's cli-help pushes unknown flags into `rest`, so `ralph-ghafk 1 --check-agent` on an old Ralph parses `1` as iterations and starts a full AFK run (stage containers, commits, shared-volume updates) instead of a preflight.

**Why:** "Gates check `--help` first" protects only the consumers that follow the docs. A flag that tolerates positionals teaches the "append the flag to my launch argv" form, and that form flips from probe to real run on every version before the flag. Seen in slice 193 (codex-cli-preflight) review, 2026-12-13.

**How to apply:** For any new probe/no-op-style flag, ask the plan to (1) reject positionals with that flag (usage error), so the append form never gets written, (2) document only the bare form, and (3) state what an older binary does with the documented invocation. Related: [[guard-vs-own-leftovers]], [[inherited-stdio-vs-stdout-contract]].
