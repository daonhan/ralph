# Plan-adversary memory

- [Guards vs the harness's own leftovers](guard-vs-own-leftovers.md) — a new "refuse if X exists" check must be run against every path where the harness itself leaves X behind
- [Seq advanced after fsync](seq-after-fsync-poisons-log.md) — a write that lands but whose fsync throws duplicates seq; "warn and continue" then hides every later record from readers
- [Path strings as match keys](path-string-match-keys.md) — docker labels/filters keyed on host paths miss on Windows case, subst, WSL /mnt; key on IDs the shared files already carry
- [Escaped-literal site sweeps](escaped-literal-site-sweeps.md) — literal grep for a pin/default misses regex-escaped test copies (`/0\.154\.0/`); grep both forms
- [Cache volume shadows new image](cache-volume-shadows-new-image.md) — new image doesn't reach a non-empty ralph-*-cli volume; failed update runs the stale CLI
- [Self-heal on a shared volume](shared-volume-self-heal.md) — rm -rf repair in a host-wide volume races other stages; "CLI starts" misses blocked updates
- [Lock wait vs unbounded hold](lock-wait-vs-unbounded-hold.md) — waiters that time out and proceed need a holder bounded below the wait; else they act on half-written state
- [No-retry classifier vs mutable actor](no-retry-classifier-mutable-actor.md) — fail-fast rule keyed on error text misfires when a per-attempt update changes the CLI between attempts
- [Diagnosis replaces raw error](diagnosis-replaces-raw-error.md) — rewriting an error into a diagnosis drops the stderr tail whose only durable copy is that message; append, fence hook throws
- [Inherited stdio vs stdout contract](inherited-stdio-vs-stdout-contract.md) — a "one stdout line" command reusing ensureImage leaks `docker pull` (stdio inherit) onto stdout
- [Probe flag falls through on old binary](probe-flag-falls-through-on-old-binary.md) — parser puts unknown flags in positionals; `bin 1 --check-x` on an old version runs the real command
- Check executable verification recipes against actual interfaces and import-time configuration; plausible snippets can fail before testing the feature or exercise a different target than the evidence names.
