---
name: diagnosis-replaces-raw-error
description: A friendlier diagnosis that replaces a raw error message drops evidence when that message is the only durable copy of something (Ralph's stderr tail lives only in the error text, so in history body/attempts)
metadata:
  type: feedback
---

When a plan adds a hook that rewrites an error message into a named diagnosis, check what the raw message carried and where else that content is persisted. Append the diagnosis to the raw text, or keep the raw text beside it. Do not replace the raw text.

**Why:** in Ralph the runner's non-zero-exit error is `docker run exited with N` followed by the last 40 stderr lines. The stage NDJSON log keeps only stdout lines that start with `{`, so that tail survives only in the error message, which becomes the history `body`/`attempts` and the `stage.retry` error. Slice codex-fail-fast (pass 2, 2026-12-12) planned to have a diagnosis replace that message. That would drop npm's `npm error code ...` lines behind an exit 78, and the launcher stack behind `Missing optional dependency`, from the only durable record.

**How to apply:** for every message-rewriting or summarising hook, name each sink of the old message (history, run log, markers, notify) and each other place its content is kept. If any sink is the only copy, require the plan to keep the raw text. Also check that a throw in the hook cannot escape an event listener or promise executor before settle, because that crashes the process or leaves the promise unsettled. Related: [[no-retry-classifier-mutable-actor]].
