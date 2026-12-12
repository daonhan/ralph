---
name: no-retry-classifier-mutable-actor
description: A fail-fast / no-retry classifier keyed on error text alone misfires when a per-attempt setup step (update, repair) changes the actor between attempts; same error is deterministic in one mode, healed by the next attempt in another
metadata:
  type: feedback
---

A "deterministic failure, do not retry" rule must prove that everything that produced the error is fixed across attempts, not only the request config. In Ralph, every Codex attempt re-runs the setup script, whose `codex update` can change the CLI version between attempts; a model 400 ("not supported" / "requires a newer version of Codex") is deterministic with `RALPH_CODEX_UPDATE=0` but can heal on the next attempt when this attempt's update failed (`codex update ... || true`) or was skipped (busy lock).

**Why:** slice codex-fail-fast (plan review 2026-12-12) argued "every attempt sends the same model" as its killer assumption, while the evidence showed the refusal depends on the CLI version. The plan already exempted the busy-lock path for its missing-dependency rule but not for the model rule.

**How to apply:** for each no-retry rule, list what the next attempt re-runs before the failing call (setup scripts, updates, repairs, other stages on a shared volume, see [[shared-volume-self-heal]]). Require positive evidence in this attempt's own output that none of them can change the outcome (for example the update-off mode, or a line the setup step prints only after it completed). Absence of a "skipped" line is not that evidence. Two more tells (pass 2): the error's own remedy text says "rerun in a few minutes" or "once the registry answers", so an external service is the mutable actor; and a path that runs unlocked writes on a shared volume (an unopenable lock, an image without flock) makes "CLI does not start" transient, because another stage's install may still be in flight.
