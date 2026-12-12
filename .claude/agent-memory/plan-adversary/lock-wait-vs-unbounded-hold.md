---
name: lock-wait-vs-unbounded-hold
description: A lock with a bounded wait ("give up after N s and carry on") is unsafe when the holder's critical section has no time bound; waiters then act on the state the holder is halfway through rewriting
metadata:
  type: feedback
---

When a plan adds a lock whose waiters time out and then proceed (skip the update, run what is installed, read the file anyway), check that the holder's critical section is bounded below that wait. Network calls inside the lock (npm, `codex update`, registry fetches) inherit tool defaults: npm's fetch-timeout is 5 min per request, with retries. One hung connection then holds the lock past the wait. The waiters proceed on a half-retired install and fail with the very error the lock was meant to prevent. They are retried, and each retry waits the full timeout again.

Also check the reverse: a lock taken only by starters does not protect long-running users of the same files. Stages already running keep executing from the shared prefix while the holder rewrites it.

**Why:** 2026-12-12 slice-182 codex-cli-self-heal pass 2. The design used `flock -w 600` around unbounded `codex update` and `npm install -g`. On a busy wait it printed "another stage held the lock" and then exec'd the CLI. Related: [[shared-volume-self-heal]], [[cache-volume-shadows-new-image]].

**How to apply:** For any lock with a wait timeout, require every command in the critical section to be bounded (for example `timeout` with its default process-group kill, not `--foreground`). The sum of those bounds must be below the wait. Also require the "could not get the lock" message to tell a timeout apart from other lock-tool failures, such as the tool missing (exit 127) or a bad fd.
