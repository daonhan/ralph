# PRD: the Codex setup script heals a broken CLI volume

> Slice ID: `codex-cli-self-heal` · 2026-12-12 · Slice 182 ([issue #182](https://github.com/daonhan/ralph/issues/182), [issue #183](https://github.com/daonhan/ralph/issues/183)). Part 1 of the owner's three-part request of 2026-12-12; selected and planned unattended by a slice-cycle loop.

## Problem

Every isolated Codex stage runs one setup script inside the sandbox before `codex exec`:

```
mkdir -p "$CODEX_HOME"; codex update 1>&2 || true; <copy creds>; exec "$0" "$@"
```

The CLI it runs lives in the host-wide named volume `ralph-codex-cli`, mounted over the agent-owned npm prefix `/home/agent/.npm-global`. In a consumer repo on 2026-12-02 one reviewer stage ran `codex update` 3.5 minutes after `@openai/codex@0.173.0` was published. The volume was rewritten with the 0.173.0 JavaScript launcher and no native package (`lib/node_modules/@openai/codex/node_modules/@openai/` empty, 36K in all). From then on every Codex stage died about 3 minutes in, before any model call:

```
Error: Missing optional dependency @openai/codex-linux-x64. Reinstall Codex: npm install -g @openai/codex@latest
```

It never healed, for three reasons:

1. `codex update` is a subcommand of the native binary. With the binary missing, the launcher throws before the update can run, `|| true` hides that, and `exec` then fails the same way.
2. Docker seeds a named volume from the image only while the volume is empty, so a newer image never reaches it.
3. Nothing checks the CLI after the update, and npm replaces the working install in place.

How npm came to install the launcher without its platform package is not proven. The timestamps fit a registry that had not yet listed the platform tarball, but no npm log survives. Plan-time probes found a second route to the same state: an `npm install -g` killed halfway leaves the launcher throwing the same error and a retired `@openai/.codex-*` directory that makes every later `npm install -g` fail `ENOTEMPTY`.

Each such stage is also retried three times (5 s, 30 s, 120 s) and the run moves on to the next iteration. That cost is part 2's.

## Outcome

- A stage whose volume holds a CLI that does not start repairs it before `exec`: it removes the package and its bin link and reinstalls it with npm, which needs no native binary.
- A `codex update` that leaves a working CLI unable to start is rolled back in the same stage to the version that started before it, when the registry answers. Otherwise the next stage that takes the lock repairs it.
- npm's retired `.codex-*` directories left by a killed install are removed before the update, so a CLI that still starts is not stuck at its version.
- A CLI that still does not start ends the stage with exit code 78 and one stderr line that names the volume, the version tried, npm's exit code and the remedy. That stage never execs a CLI that did not start.
- Every stage that runs this change on an image with `flock` and a `timeout` that takes `-k`, and can open the lock file, serialises its update and repair on a kernel lock in the volume, so two such stages never run npm or `rm -rf` in the same prefix at once. Stages that take no lock are listed under Risks.
- `RALPH_CODEX_UPDATE=0` is unchanged: no update, no volume mount, the image's copy.

## User stories

1. As an operator whose `ralph-codex-cli` volume holds a launcher without its native package, my next Codex stage repairs the volume and runs, and stderr shows `ralph: repaired the Codex CLI in volume ralph-codex-cli: codex-cli <version>`.
2. As an operator whose `codex update` left a CLI that does not start, the same stage reinstalls the version that ran before and says `ralph: codex update left the Codex CLI in volume ralph-codex-cli unable to start; rolled back to codex-cli <version>`, so the failed update is reported on every stage instead of hidden.
3. As an operator whose earlier stage was killed mid-update, the next stage clears npm's leftover directory and updates normally.
4. As an operator offline or behind a registry outage, a stage that cannot repair the CLI fails at once with exit 78 and one line: `ralph: the Codex CLI in volume ralph-codex-cli does not start after npm install -g @openai/codex@<version> (npm exit <n>); rerun once the npm registry answers, or remove the volume when no Ralph run uses it: docker volume rm ralph-codex-cli`. It does not start a broken CLI.
5. As an operator who hits a release still publishing its platform package (npm exits 0 but the CLI does not start), the line says `(npm exit 0: the release may still be publishing its platform package); rerun in a few minutes`.
6. As an operator running several loops of this Ralph on one host, two stages that start together update one after the other, never at once in the same prefix. A stage that waits 600 s for the lock touches nothing, says `ralph: could not take the Codex CLI update lock in volume ralph-codex-cli within 600 s; this stage skips the update`, and runs the installed CLI.
7. As an operator on an older or custom image without `NPM_CONFIG_PREFIX`, `flock` or a `timeout` that takes `-k`, my stages keep today's plain `codex update 1>&2 || true`.
8. As a reader of README, ARCHITECTURE, SECURITY and CONTEXT, the docs describe the check, the repair, the rollback, the lock, the `ralph:` lines and exit 78, and the troubleshooting section names `Missing optional dependency @openai/codex-linux-x64` (or `-linux-arm64`).

## Implementation decisions

- Only `codexSetupScript()` in the Codex adapter changes. The guarded step runs when updates are on, inside `if [ -n "$NPM_CONFIG_PREFIX" ] && command -v flock >/dev/null && timeout -k 1 1 true >/dev/null 2>&1`, so a `timeout` that rejects `-k` fails the gate. Otherwise the plain update stays. The loop, the runner and `render.ts` do not change, so no agent-name branch appears outside `packages/core/src/agents/`.
- The lock is `flock -w 600` on `$NPM_CONFIG_PREFIX/.ralph-codex-update.lock`, held through file descriptor 9 for a `{ …; } 9>>file` group. The kernel drops it when the stage ends, killed or not, so no stale lock is possible. The group closes descriptor 9 before `exec`.
- Under the lock, in order: remove `@openai/.codex-*`; record `prev` from `codex --version` minus its `codex-cli ` prefix, empty when that check fails; run `timeout -k 10 240 codex update 1>&2 || true` only when `prev` is non-empty; check `codex --version`. If the check fails: `want` is `prev` when it starts with a digit, else `latest`; remove `@openai/codex` and `bin/codex`; run `timeout -k 10 240 npm install -g "@openai/codex@$want" 1>&2`; check again. A second failure prints the exit-78 line and exits 78. A success prints the rolled-back line when `prev` was set, else the repaired line.
- Each npm step is cut at 240 s plus 10 s to die, and each `--version` check at 10 s plus 5 s. With both cuts and three checks, the timed steps hold the lock for 545 s at most (the `rm -rf` removals are not timed), under the 600 s a waiter allows. npm's own defaults would not bound it: `fetch-timeout` 300000 ms with `fetch-retries` 2.
- Exit 78 is reserved for "Codex CLI unrepairable". No other source in `packages/core/src` or `apps/cli` exits 78. Part 2 classifies on exit 78 together with the `ralph:` line, because Codex itself exiting 78 is not ruled out.
- All npm and update output goes to stderr. stdout stays the JSONL the runner decodes. The runner shows the last 40 stderr lines on a non-zero exit, so the exit-78 line reaches the host.
- The adapter's comment that every later stage "costs a version check" is corrected: npm's download cache is not in the volume, so every stage's update downloads the release again.
- Commit type `fix(core)`. release-please owns the version.

## Testing decisions

- Red first. The literal setup-script pin in the Codex adapter tests changes first, together with the new bash cases. They fail against today's script and pass against the new one.
- A new Linux-only `describe` runs the real `codexSetupScript()` under `bash -c` with a from-scratch environment. A stub `codex` sits in `$PREFIX/bin`, so the repair's `rm -rf` removes it and only the stub `npm` puts it back. The stubs log whether they ran without the lock. Stub `flock` and `timeout` stand in for a busy lock and a cut step or check. Eighteen cases: update works; update fails but the CLI works; leftover cleared; launcher throws, so latest is reinstalled; launcher prints and exits 1, so latest is reinstalled; `--version` cut at 10 s, so latest is reinstalled; update breaks the CLI, so it is rolled back; update cut at 240 s, so it is rolled back; registry down, so exit 78; reinstall cut at 240 s, so exit 78 with `npm install -g ran past 240 s`; registry lagging, so exit 78 with the `npm exit 0` hint; the reinstalled CLI's `--version` cut at 10 s, so exit 78; lock busy, so nothing is touched; lock file cannot be opened, so it is named and the plain update runs; no prefix, so the plain update runs; no `flock`, so the plain update runs and no lock file is made; no `timeout`, so the plain update runs; a `timeout` that rejects `-k`, so the plain update runs. Each case asserts the exit status, the exact stdout, the stub call log and the npm log.
- The environment never inherits the sandbox's own `NPM_CONFIG_PREFIX`, which holds a real Codex install.
- The suite skips off Linux. The script needs `flock` and `timeout`, and `bash` on a Windows PATH may be WSL's.
- Prior art: the existing Codex adapter tests pin the setup-script literal and the update-off argv.
- Docker, the real npm registry and the repro volume are REVIEW's (see Notes). The sandbox has no docker CLI.

## Exclusions

- Claude's `claude update 1>&2 || true` on `ralph-claude-home` has the same shape. It is not changed here.
- Part 2: no retry classifier, no stop on exit 78 or on HTTP 400 `model_not_found`, no CLI version in the model-400 message. Until it lands, the loop still retries an exit-78 stage three times.
- Part 3: no preflight that runs the sandbox CLI, no `CODEX_VERSION` pin bump, no image change, so no `pnpm smoke:image`.
- No memory of a release that never starts. Each stage tries the update again and rolls back again, saying so each time.
- No persistent npm cache, no release-age cooldown, no stage-and-swap install.
- No change to the host volume `ralph-codex-cli` on this host. See Risks.
- No edits to historical records: other PRDs and plans, `docs/superpowers`, `docs/reviews`, CHANGELOGs.

## Dependencies

- `flock` (util-linux) and `timeout` (coreutils) in the sandbox image. Both are present in `daonhan/ralph-sandbox:latest`, and pg17 builds from it.
- The npm registry for the repair. Offline, the stage ends with exit 78.

## Risks

- **The owner's volume.** `ralph-codex-cli` is a fixed name. The first Codex stage that runs this code repairs that volume in place. On this host the owner has not yet decided what to do with the broken volume, so no Ralph Codex stage runs from this branch, or in later cycles of this loop, until the owner decides. BUILD and every repair round run on the claude agent. The live proof uses throwaway copies of the reproduction volume `ralph-codex-cli-repro-20261212`, which stays unchanged. Installing the release repairs `ralph-codex-cli` on its first Codex stage; to keep it as evidence, copy it first.
- **Stages that take no lock.** A Ralph release without this change takes no lock, and neither does a custom image that sets `NPM_CONFIG_PREFIX` but has no `flock` or no `timeout` that takes `-k`, nor a stage that cannot open the lock file: all run the plain `codex update` into the volume. Such an update can race a locked stage, and this script's `rm -rf .codex-*` can remove the directory that unlocked npm is using. The next locked stage repairs what that leaves. Upgrade every Ralph install on a host together. The shipped image and pg17, which builds from it, have `flock` and `timeout`.
- **Stages already running.** The lock serialises stages that are starting. A stage already in `codex exec` keeps using the prefix while another stage updates it, as it does today.
- **A release that never starts.** Every stage pays one update and one reinstall under the host-wide lock, about 80-100 s, and prints the rolled-back line, until a newer release works.
- **Cost.** Every stage already downloads the release on update: 46 s and 60 s measured in two fresh containers on a current CLI. The guarded step adds a few `codex --version` checks and, with concurrent stages, a wait for the lock. An unrepairable stage spends one npm attempt, up to 250 s, before exit 78, then three retries until part 2.
- **A hung or slow `codex --version`.** Each check is cut at 10 s plus 5 s, so the timed steps still hold the lock at most 545 s, under the 600 s wait; the `rm -rf` removals are not timed. A cut check counts as a CLI that does not start, so a CLI whose `--version` takes longer than 10 s can be reinstalled although it works. A hang was not seen in any probe.

## Rollback

Revert the merge. Nothing persisted changes. The lock file left in the volume is empty, and nothing reads it once the change is gone. `RALPH_CODEX_UPDATE=0` skips the guarded step meanwhile.

## Unresolved assumptions

These were decided unattended and are for the owner to confirm:

- The 600 s lock wait, the 240 s cut per npm step and exit code 78.
- Rolling back to the version that started, with no memory of the release that failed.
- A stage that cannot get the lock runs the installed CLI and does not fail.
- Correcting the adapter comment on the per-stage cost, a false sentence in the block this slice edits.

The cause of the 2026-12-02 break is inferred, not proven. The repair does not depend on it.

## Notes

### Plan-time evidence (2026-12-12, `daonhan/ralph-sandbox:latest`)

- The reproduction volume: `package.json` version `0.173.0`; `node_modules/@openai/` empty; `codex --version` throws `Missing optional dependency @openai/codex-linux-x64`, exit 1.
- A throwaway copy repaired by `npm install -g @openai/codex@latest`: `codex-cli 0.177.3`, exit 0, 39 s.
- A killed install: `timeout -s KILL 25 npm install -g @openai/codex@0.176.0` on a working copy left the CLI throwing the same error and a 400M `@openai/.codex-3VTs2Vhq`. A plain `npm install -g @openai/codex@latest` then failed `ENOTEMPTY: directory not empty, rename … -> …/.codex-3VTs2Vhq`, exit 217. After removing `@openai/codex`, `@openai/.codex-*` and `bin/codex` it succeeded, `0.177.3`.
- `codex update` on a current CLI: 4 s when run twice in one container; 46 s and 60 s in two fresh containers, because npm's cache is `/home/agent/.npm`, outside the volume. From 0.156.1 to 0.177.3: 44 s.
- `flock` is `/usr/bin/flock` (util-linux 2.38.1) and `timeout` is `/usr/bin/timeout` (coreutils 9.1). npm 10.9.9 defaults: `fetch-timeout` 300000, `fetch-retries` 2, `fetch-retry-maxtimeout` 60000.
- Lock across containers: with the volume mounted at `/home/agent/.npm-global` in two containers, A held `flock` on a file there and B's `flock -n` was refused. `docker kill` of A at about 6 s let B's `flock -w 60` take the lock 5 s after B started waiting.
- A redirect that cannot open its file skips the whole `{ …; }` group, prints bash's error and continues. So the step first opens the lock file on its own: when that fails (a directory, or a file the `agent` user cannot write, at that path), it prints one `ralph:` line naming the file and runs the plain update. The runner does not chown the Codex volume; docker seeds it from the image, owned by `agent`.
- Live proof of the repair logic, without the lock-timeout branch and the two cuts that came later, on two throwaway copies of the repro volume. The recipe matches `buildCodexArgs`: `--entrypoint bash`, `-e CODEX_HOME=/home/agent/.codex`, `-c "<script>" codex --version`. Copy A, online: before, the throw; the script exited 0, stdout `codex-cli 0.177.3`, last stderr line `ralph: repaired the Codex CLI in volume ralph-codex-cli: codex-cli 0.177.3`; after, `codex-cli 0.177.3`. Copy B, `--network none`: exit 78, empty stdout, the exit-78 line last. Both throwaways were removed, and the repro still reads `0.173.0` with an empty `@openai/`. REVIEW reruns this on the built branch.

### Property census

Each row is a property a case title or this PRD claims, the inputs it ranges over, and what pins it. The strips are single-term mutations of the dictated `codex.ts`, each run against the 12 bash cases in the sandbox image on 2026-12-12: 35 strips, all 35 red.

| Property                                                         | Inputs                                                                                                     | Pinned by                                                                                                                            |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| stdout is only what the exec'd CLI prints                        | every path that runs `codex update`, `codex --version`, `npm`, or prints a `ralph:` line                   | exact `stdout` in all 12 cases; strips of each `1>&2`, `>/dev/null` and `>&2` red (M10, M12, M16, M23a-d, M24)                       |
| the CLI is exec'd with the lock released                         | update, rollback, repair, busy and plain paths                                                             | the stub logs `exec locked`; strip M26 (descriptor 9 kept open through `exec`) red, 5 cases                                          |
| a stage that holds the lock never execs a CLI that did not start | the check after the update; the check after the reinstall                                                  | registry down, registry lagging and reinstall cut: no `exec` call, exit 78; M20a, M21 red                                            |
| a CLI that starts is never reinstalled                           | update works; update fails; leftover cleared                                                               | the npm log is empty; M11a red                                                                                                       |
| the rollback reinstalls the version that started                 | `prev` with its `codex-cli ` prefix; `prev` empty                                                          | rollback and update-cut cases (`@0.156.1`), launcher-throws case (`@latest`); M7, M13a, M13b red                                     |
| a killed install's leftover does not block the update            | a `.codex-*` directory with a CLI that starts                                                              | leftover case; M6 red                                                                                                                |
| each npm step is cut                                             | `codex update`; `npm install -g`                                                                           | update-cut and reinstall-cut cases; M9, M15 red                                                                                      |
| the timed steps hold the lock for at most 545 s                  | two cuts of 240 s plus 10 s, up to three `--version` checks of 10 s plus 5 s and two untimed `rm -rf`      | arithmetic, 545 s of timed steps against 600 s; not unit-testable, REVIEW's live copy C shows a waiter proceeding once a holder ends |
| a busy lock touches nothing                                      | leftover, package, bin link, update, npm                                                                   | busy case: leftover kept, state unchanged, calls only `exec`, npm log empty; M4 red                                                  |
| the wait is bounded                                              | `flock -w 600`                                                                                             | busy case (its stub fails only the `-w` wait); M5 red                                                                                |
| an image without prefix, `flock` or `timeout` keeps plain update | no `NPM_CONFIG_PREFIX`; no `flock`; no `timeout`                                                           | the three plain-update cases, the no-`flock` one also asserting no lock file; M1, M2, M25 red                                        |
| the exit-78 line names npm's exit and the matching remedy        | npm exit 0; npm exit 1; `timeout` exit 124 at the 240 s cut, named `npm install -g ran past 240 s`         | lagging, registry-down and reinstall-cut cases; M17, M18, M19 red                                                                    |
| the repair line says which repair ran                            | `prev` set (rolled back); `prev` empty (repaired)                                                          | rollback and launcher-throws cases; M22a, M22b red                                                                                   |
| every stage that changes the volume takes the lock               | this change with `flock`, `timeout` and a lock file it opens; without one; an older Ralph; a stage in exec | holds for the first member only. The other three take no lock, as today; recorded under Risks and in the Outcome's wording           |
| a stage killed under the lock leaves a state the next one heals  | killed during the update; during the reinstall; between the `rm -rf` and npm                               | the kernel releases the lock (cross-container probe); the next stage clears leftovers and reinstalls `latest`, since `prev` is empty |

### Plan-adversary review

- **Pass 1: `fix-first`, effective `fix-first`.**
  - C1, a repair that deletes files in a shared volume with no lock: verified and folded. The `flock` group and the cross-container probe above.
  - W1, a leftover `.codex-*` blocks every later update while the CLI still starts: verified by the killed-install probe, folded with its case.
  - W2, tests that could reach the sandbox's real install: verified, folded. The tests build their environment from scratch, and the guarded step runs only with `NPM_CONFIG_PREFIX` set. npm reads the prefix from the environment, so `--prefix` is not passed.
  - W3, repair tests that could pass vacuously: folded. The stub CLI sits in `$PREFIX/bin`, and each case asserts the exact stdout, the npm log and the exec marker.
  - W4, the unrepairable line naming the wrong fix first: folded. Rerun first, volume removal second.
  - W5, "never lets an update replace a working CLI" overclaimed: folded as the Outcome's same-stage or next-stage wording.
  - W6, costs: folded. Exit 78 is reserved, and the costs are in Risks.
  - W7, a live-proof recipe that would re-exec the script: folded and executed above.
  - S1 (no update when `prev` is empty), S3 (docs sites), S4 (Claude non-goal), S5 (Linux-only suite): folded. S2, a strict version pattern: partly folded as a digit-led check with a quoted npm spec.
- **Pass 2: `fix-first`, effective `go`, no Criticals.**
  - W1, the lock wait bounded but the hold not: verified (npm defaults above), folded. Both npm steps are cut at 240 s, and two cases pin the cuts.
  - W2, a missing `flock` reported as a busy lock: verified, folded. The guarded step needs `command -v flock`, with a case.
  - W3, a rollback reported as "repaired": folded. The rolled-back line is distinct; remembering the bad release is an exclusion.
  - W4, the owner's volume: folded into Risks.
  - S1, the cost claim and the stage-and-swap wording: verified by the fresh-container probe. The cost is corrected in Risks and in the adapter comment.
  - S2, the exit-78 hint when npm exits 0: folded, with a case.
  - S4, what `--version` proves: folded into the adapter comment.
  - S6, `-linux-arm64` in troubleshooting: folded into the docs brief. S7, the `--print-config` line "on before every stage, cached in volume": still true, kept.
  - S8, part 2 classifying on exit 78 plus the `ralph:` line: recorded in Implementation decisions.
  - Declined, decided unattended, owner to confirm: S3, printing the trigger line, because the trace's last line is `Node.js v22.23.3` and names nothing; S5, gating on the exact volume path, because the stub tests need a temporary prefix; S9, re-checking `--version` before the `rm -rf`, because no probe saw a transient failure.
  - Residue accepted: an unopenable lock file, older Ralph installs on the host (Risks), and part 2's retries. The runner does not chown the Codex volume (docker seeds it from the image, owned by `agent`), so a stage that cannot open the lock file names it in one `ralph:` line and runs the plain update.
- New failure mode: a lock whose waiters time out and carry on needs every command it guards to be cut short of the wait, or the waiters act on the half-written state the lock hides. Recorded in `.claude/agent-memory/plan-adversary/`.
