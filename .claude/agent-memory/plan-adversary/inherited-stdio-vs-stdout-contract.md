---
name: inherited-stdio-vs-stdout-contract
description: A new command that promises a machine-readable stdout line breaks it when it reuses a run-path helper that spawns with stdio "inherit" (ensureImage's docker pull/build)
metadata:
  type: feedback
---

When a plan adds a command whose contract is "one stdout line" (a check, a doctor, a status probe for automation), trace every helper it calls before that line for child processes spawned with `stdio: "inherit"`. Their output lands on the same stdout.

**Why:** 2026-12-12, slice 193 `--check-agent`. The plan reused `ensureImage` "the way a run does". `ensureImageSync`/`ensureImageAsync` (runner.ts) spawn `docker pull` and `docker build` with `stdio: "inherit"`. The default IMAGE_REF is the floating `:latest`, so the pull runs on every call and prints its progress and `Status:` lines to stdout before the promised single line. Unit tests mock spawn/ensureImage, so no test sees it. A run never cared because its stdout is human-facing.

**How to apply:** For any plan that promises a parseable stdout, list each spawn on the path and its stdio. Require either stderr routing for that command (stdio `["ignore", 2, 2]` or an option on the helper) or a contract that names a prefixed or last line. Also require one live run of the command whose stdout is captured and line-counted, not only mocked cases. Related: [[diagnosis-replaces-raw-error]].
