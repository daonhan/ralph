# PRD: a Codex failure no retry can fix ends the run and names its cause

> Slice ID: `codex-fail-fast` · 2026-12-12 · Slice 188 ([issue #188](https://github.com/daonhan/ralph/issues/188), [issue #189](https://github.com/daonhan/ralph/issues/189)). Part 2 of the owner's three-part request of 2026-12-12; selected and planned unattended by a slice-cycle loop. Part 1 shipped as slice 182 ([PRD](codex-cli-self-heal.md)).

## Problem

Ralph wraps every stage in `withRetries`: three more attempts after 5 s, 30 s and 120 s. When the last attempt fails too, `loop.ts` writes a failed entry, abandons that iteration and starts the next one. A run of N iterations therefore makes up to 4 × N attempts on a failure that every attempt repeats. Each Codex attempt also runs the setup script first, and with updates on that script downloads the release again (46-60 s measured in slice 182).

Three Codex failures behave that way:

1. **The setup script cannot repair the CLI.** Since slice 182 a stage whose CLI does not start reinstalls it, and exits 78 with one line when npm cannot: `ralph: the Codex CLI in volume ralph-codex-cli does not start after npm install -g @openai/codex@<version> (npm exit <n>); …`. The loop retries that exit three times and then moves to the next iteration, exactly as it did before the repair existed.
2. **The CLI does not start and nothing repairs it.** With `RALPH_CODEX_UPDATE=0` the stage runs the image's copy and no repair step. If that copy throws `Missing optional dependency @openai/codex-linux-x64`, every attempt throws it.
3. **The server refuses the model.** In a consumer repo on 2026-12-12 an isolated Codex stage failed with the envelope `{"status":400,"error":{"message":"The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.","code":"model_not_found","subreason":"model_not_in_accessible_catalog"}}`. The image's CLI 0.156.1 is refused that model and a current CLI 0.177.3 accepts it (plan-time probes, below). Nothing in the failure says which CLI ran or whether its update ran, so the operator cannot tell a stale CLI from an account that cannot use the model.

Whether a failure repeats depends on more than its text. Each attempt reruns the setup script, whose `codex update` can change the CLI between attempts, and the npm registry can come back. A failure is permanent only when this attempt's own output shows that nothing the next attempt reruns can change it.

## Outcome

- An agent adapter can name the cause of a failed attempt and mark it final. A final failure is not retried: no backoff, no further attempt, no later stage and no later iteration. The run ends `failed` with exit code 1, one failed history entry and the stage-log marker `[failure] iteration <i> stage <name> failed and stops the run after <k> retries: <message>`.
- The named cause is one `ralph:` line placed before the runner's own message, which keeps the stderr tail. The tail stays in the history entry, the only durable copy of it.
- A cause that a later attempt could still change is named and retried as today.
- The Codex adapter marks these final:
  - exit 78 with the setup script's `does not start` line, when npm exited non-zero or ran past 240 s;
  - `Missing optional dependency @openai/codex-<platform>` when updates are off;
  - a model refusal when updates are off, or when this attempt's `codex update` exited 0, or when this attempt repaired the CLI from npm's `latest`.
- The Codex adapter names but retries:
  - exit 78 when npm exited 0, because the release may still be publishing and the line says to rerun in a few minutes;
  - `Missing optional dependency` when updates are on, because another stage's install or the next attempt's repair can change it;
  - a model refusal after an update that failed, was cut, was skipped on a busy lock, ran without the lock, was rolled back or did not run, and a refusal from a stage that printed no version.
- The model-refusal line names the model, the HTTP status and code when the envelope gives them, the server's message, the CLI version this stage reported, and the update mode and outcome. It ends `the CLI may predate this model, or the account cannot use it.`
- Before `exec`, the Codex setup script prints one line with the CLI version on every path that did not already print it in the repaired or rolled-back line. That includes the update-off path.
- The Claude adapter has no diagnosis, so Claude stages behave as today. Every other failure behaves as today.

## User stories

1. As an operator whose Codex stage exits 78 because the registry is down, the run ends at that stage with exit 1, and the failed entry starts with the setup script's line followed by npm's output.
2. As an operator who hits a release still publishing its platform package, the stage names it and is retried, so the 5 s, 30 s and 120 s waits give the release time to finish.
3. As an operator running `RALPH_CODEX_UPDATE=0` on an image whose CLI does not start, the run ends at the first attempt with `ralph: the image's Codex CLI does not start (Missing optional dependency @openai/codex-linux-x64) and RALPH_CODEX_UPDATE=0 runs it without a repair; pull a current sandbox image or rebuild a custom one`.
4. As an operator whose volume CLI does not start after the setup step, the stage names the volume and the remedy, and is retried.
5. As an operator whose model is refused, the failed entry starts with, for example, `ralph: Codex refused the model gpt-6.2-sol (HTTP 400 model_not_found): The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account. This stage ran codex-cli 0.156.1 with updates off (RALPH_CODEX_UPDATE=0); the CLI may predate this model, or the account cannot use it.` The run ends there.
6. As an operator whose model is refused after a `codex update` that exited 0, the run ends there. After an update that failed or was skipped, the stage is retried, because the next attempt's update can bring a CLI that accepts the model.
7. As an operator reading the stage's stderr, I see `ralph: Codex CLI in volume ralph-codex-cli: codex-cli <version> (codex update <outcome>)` or `ralph: Codex CLI from the image (RALPH_CODEX_UPDATE=0): codex-cli <version>` before the CLI runs.
8. As a provider author, I can implement an optional `diagnoseFailure` on my adapter without touching the loop or the runner.
9. As a reader of README, ARCHITECTURE and CONTRIBUTING, the docs say which failures end the run, what the version lines mean, and that a run no longer always moves on after a failed stage.

## Implementation decisions

- **`retry.ts`.** A new exported `NoRetryError extends Error`. `withRetries` breaks out of its loop when the error is a `NoRetryError`, before `onAttempt` and before any wait, and rethrows it.
- **`agents/types.ts`.** `AgentFailure` is `{ source: "decoder" | "exit"; exitCode: number | null; message: string; stderrTail: readonly string[] }`. `AgentDiagnosis` is `{ message: string; final: boolean }`. `AgentAdapter` gains an optional `diagnoseFailure?(failure)`. `agents/index.ts` re-exports both types.
- **`runner.ts`.** `streamDocker` takes `StreamOptions`, which is `RunStageOptions` plus an optional `diagnoseFailure` function. `runStage` passes `(failure) => adapter.diagnoseFailure?.(failure)`. Both reject paths build their error through one `failure(source, exitCode, message)` helper:
  - the decoder path passes `("decoder", null, decoded.failure)`;
  - the exit path passes `("exit", code, "docker run exited with <code>\n<tail>")`;
  - the helper calls the hook inside `try`. A throw counts as no diagnosis, because a throw inside a stream listener would end the process with no `run.ended`;
  - no diagnosis gives today's `Error(message)`. A diagnosis gives `"<diagnosis>\n<message>"`, as a `NoRetryError` when final and an `Error` otherwise.
- **`loop.ts`.** The catch after `withRetries` reads `stops = err instanceof NoRetryError`. The marker and the console line say `failed and stops the run after <attemptErrors.length> retries` instead of `failed after <maxRetries> retries`. The entry is recorded as today, with `retries` and `attempts` from `attemptErrors`. Then `completedIterations = i` and `return endRun(history, "failed")`. No new `await`, no run-log schema change and no new event type: the cause travels in the entry's `body`, as every failure does today. `ralph-afk`/`ralph-ghafk` exit 1 for `failed`, unchanged.
- **`agents/codex.ts`: `diagnoseCodexFailure`.** It is exported and set as the Codex adapter's `diagnoseFailure`. Rules, in order:
  - exit source, exit code 78, and a tail line starting `ralph: the Codex CLI in volume ralph-codex-cli does not start`: that line is the message; final unless it contains `(npm exit 0:`;
  - exit source and a tail line containing `Missing optional dependency @openai/codex-`: with updates off, the image line above, final; with updates on, `ralph: the Codex CLI in volume ralph-codex-cli does not start (Missing optional dependency <pkg>); a retry may repair it, and if it does not, remove the volume when no Ralph run uses it: docker volume rm ralph-codex-cli`, not final;
  - decoder source and a refusal: the message, or `error.message` from a JSON envelope parsed inside `try`, matches `The '<model>' model is not supported` or `The '<model>' model requires a newer version of Codex`, or the envelope's `error.code` is `model_not_found`. Final when updates are off or the last `ralph:` tail line that carries `codex-cli <digit>…` is the repaired line or ends `(codex update exit 0)`;
  - anything else: no diagnosis.
- **`agents/codex.ts`: setup script.** The guarded step records the update's exit as `upd="not run"` and `upd="exit $?"` instead of discarding it with `|| true`. When the post-update check passes, it prints `ralph: Codex CLI in volume ralph-codex-cli: $v (codex update $upd)`. The busy-lock branch and the unopenable-lock branch each add an unlocked, read-only `timeout -k 5 10 codex --version` that prints the same line with `(codex update skipped: the lock stayed busy)` or `(codex update ran without the lock)`, and print nothing when that check fails. With updates off, the script prints `ralph: Codex CLI from the image (RALPH_CODEX_UPDATE=0): $v` the same way. `CODEX_UPDATE_STEP`, the plain path for images without the prefix, `flock` or `timeout -k`, stays byte for byte today's and prints no version.
- Provider differences stay in `packages/core/src/agents/`. The loop and the runner know only `NoRetryError` and an optional adapter hook. `render.ts` does not change.
- Commit type `fix(core)`. release-please owns the version.

## Testing decisions

- Red first in each file. The plan's blocks were cut from the files they ran in at plan time.
- `retry.test.ts`: a `NoRetryError` is rethrown after one call, with no `sleep` and no `onAttempt`.
- `loop.test.ts`: a final failure in a 2-iteration run calls `runStage` once and writes the stop marker, a failed `1/2` entry whose body keeps the raw text, and a `--- ended · 1/2 iterations · failed` footer. The run log holds `run.started`, `stage.started`, `stage.completed` and `run.ended` (`failed`, `completedIterations: 1`), with no `stage.retry`. A retried `Error` followed by a `NoRetryError` calls `runStage` twice and records `retries: 1`.
- `runner-stream.test.ts`: a decoder failure hands the hook `source: "decoder"`, `exitCode: null` and the stderr read so far, and a final diagnosis rejects with a `NoRetryError` whose message is the diagnosis, a newline and the raw message. A non-final diagnosis of exit 78 rejects with a plain `Error` that keeps the tail. A hook that returns nothing or throws leaves today's error, and the promise settles. `runStage` with `agent: "codex"` and updates off reaches the Codex diagnosis. The fake docker writes the stderr line and waits a tick before the stdout error, because two pipes have no order in a fake.
- `agents.test.ts`:
  - unit cases for `diagnoseCodexFailure` over four refusal fixtures: the incident's envelope without `type` fields, the probe's envelope with them, the bare 0.177.3 message, and `requires a newer version of Codex`;
  - each update outcome: `exit 0` and repaired final; `exit 1`, `exit 124`, `not run`, busy, unlocked and rolled back retried; no version line retried with updates on and final with updates off;
  - exit 78 final for npm exit 1 and the 240 s cut, retried for npm exit 0, ignored without the line or without exit 78;
  - `Missing optional dependency` final with updates off and retried with updates on;
  - other failures undefined, and the Claude adapter has no `diagnoseFailure`.
- The setup-script literal pin and the update-off pin change. The Linux-only bash suite gains the version line in the update, update-fails, leftover, busy and unopenable-lock cases, plus an update-off case.
- The bash suite skips off Linux. BUILD's Linux sandbox runs it. At REVIEW it runs in a Linux container or is reported skipped.

## Exclusions

- Part 3: no preflight that runs the sandbox CLI with the run's mounts, no `CODEX_VERSION` pin bump, no image change, so no `pnpm smoke:image`.
- Claude: no `diagnoseFailure`. A Claude model 400 is retried as today.
- The decoder still drops `item.completed` items of type `error`, such as `Model metadata for 'gpt-6.2-sol' not found`. That line is the clearest sign that the CLI predates the model. It is a possible later signal and is not used here.
- No change to `--max-retries` for failures that are not final, no new run-log field and no history format change.
- No change to the volume `ralph-codex-cli` or its repro copy.
- No edits to historical records: other PRDs and plans, `docs/superpowers`, `docs/reviews`, CHANGELOGs.

## Dependencies

- Slice 182's setup-script lines: the exit-78 line and the repaired and rolled-back lines, merged in PR #186.

## Risks

- **A registry outage now ends the run.** Before, an exit 78 got 155 s of backoff and later iterations, so an overnight run could outlast a short outage. Now a non-zero npm exit or the 240 s cut ends the run at the first such attempt. The owner listed exit 78 as permanent; the case where npm exits 0 stays retried.
- **Paths that update without the lock.** An unopenable lock file and the plain path run `codex update` unlocked on the shared volume, so `Missing optional dependency` there may come from another stage's install in flight. With updates on it is always retried, so a volume that stays broken on those paths still costs the retries.
- **`codex update` exit 0 taken as proof the CLI is current.** Probed on 2026-12-12 only: 0.156.1 updated to 0.177.3 with exit 0, and an already current CLI also exited 0. If a later `codex update` exits 0 without updating, a refusal ends the run one attempt early. It still says which CLI ran.
- **A tail without the version line.** The runner keeps the last 40 stderr lines. A CLI that writes more than about 38 lines to stderr before it fails pushes the version line out, and the refusal then says the stage `did not report its version`. With updates on that is retried.
- **One more check per stage.** Each stage that did not repair the CLI runs one more `codex --version`, cut at 10 s plus 5 s.

## Rollback

Revert the merge. No run log, history format or volume changes. With the revert, every failure is retried as before slice 188.

## Unresolved assumptions

These were decided unattended and are for the owner to confirm:

- Exit 78 ends the run when npm exited non-zero or was cut, and is retried when npm exited 0.
- `Missing optional dependency` ends the run only with updates off.
- A model refusal ends the run only with updates off, after `codex update` exited 0, or after a repair from `latest`.
- A final failure ends the whole run, not only its iteration.
- The wording of the marker and of the `ralph:` lines.

## Notes

### Plan-time evidence (2026-12-12)

- **Probe 1.** `daonhan/ralph-sandbox:latest` with the update-off argv shape, credentials mounted read-only and `--model gpt-6.2-sol`. Exit 1. stdout carried `thread.started`, then `item.completed` with an item of type `error` (`Model metadata for 'gpt-6.2-sol' not found. Defaulting to fallback metadata; …`), then `turn.started`, then `{"type":"error","message":"{\"type\":\"error\",\"status\":400,\"error\":{\"type\":\"invalid_request_error\",\"message\":\"The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.\",\"code\":\"model_not_found\",\"subreason\":\"model_not_in_accessible_catalog\"}}"}`, then `turn.failed`. The CLI's own stderr was `Reading additional input from stdin...` only. It printed no version.
- **Probe 2.** A host CLI 0.177.3 with an unknown model, `gpt-0-ralph-probe`: `{"type":"error","message":"The 'gpt-0-ralph-probe' model is not supported when using Codex with a ChatGPT account."}`. No envelope, no status, no code.
- **Probe 3.** `codex update` exit status in throwaway `--rm` containers of the sandbox image, with no volume: `--network none` under `timeout 60`, 124; npm failing fast, 1; 0.156.1 to 0.177.3 online, 0; already current, 0.
- The evidence's envelope has no top-level `type` and no `error.type`. Probe 1's has both. The fixtures cover both, plus the bare message and the older `requires a newer version of Codex`.
- Every source edit and test in this PRD was executed in a scratch worktree on `main` at 598c0f9. In a Linux container the new tests against today's sources fail 37 of 198 (`retry.test.ts` 1, `runner-stream.test.ts` 4, `agents.test.ts` 30, `loop.test.ts` 2), and against the new sources all 198 pass, the 19 bash cases included. Typecheck is clean. On Windows the same files pass with the bash suite skipped.

### Property census

Each row is a property a case title or this PRD claims, the inputs it ranges over, and what pins it. The strips are single-term mutations of the dictated sources, each run against the named test files on 2026-12-12: 16 strips, all 16 red.

| Property                                             | Inputs                                                                                           | Pinned by                                                                           |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| a final failure is not retried                       | first attempt final; final after one retried attempt                                             | retry case; both loop cases; strip `retry-break` red                                |
| a final failure ends the run                         | 2-iteration run                                                                                  | loop case (`runStage` once, `1/2`, `run.ended failed`); strip `loop-stop` red       |
| the raw message and stderr tail survive              | decoder failure; non-zero exit                                                                   | runner-stream message equality; loop body; strip `runner-prepend` red               |
| `final` decides the error class                      | final; not final                                                                                 | runner-stream `NoRetryError` and plain `Error` cases; strip `runner-final` red      |
| a throwing or empty hook changes nothing             | hook returns undefined; hook throws                                                              | runner-stream case; strip `runner-catch` red                                        |
| `runStage` reaches the adapter's hook                | `agent: "codex"`, updates off                                                                    | runner-stream `runStage` case; strips `runner-hook-wire` and `adapter-wire` red     |
| exit 78 is final only when npm did not exit 0        | npm exit 1; 240 s cut; npm exit 0                                                                | agents cases; strip `exit78-publishing` red                                         |
| exit 78 needs both the code and the line             | 78 without the line; the line with exit 1                                                        | agents case; strip `exit78-code` red                                                |
| a missing dependency is final only with updates off  | updates off; updates on                                                                          | agents cases; strip `missing-off` red                                               |
| a refusal is final only on proof nothing will change | updates off; update exit 0; repaired; exit 1, 124, not run, busy, unlocked, rolled back; no line | agents cases; strips `refusal-off`, `refusal-current` and `repaired-current` red    |
| a refusal is recognised without a model name         | `model_not_found` envelope with an unnamed model                                                 | agents case; strip `code-fallback` red                                              |
| the version is read from the right line              | the rolled-back line, whose volume name contains `codex-cli unable`                              | agents rollback case; strip `version-digit` red                                     |
| the version line reports the update's real exit      | update exit 0; update exit 1                                                                     | literal pin and the Linux bash cases; strip `upd-exit` red on the pin               |
| the plain path is unchanged                          | no prefix; no `flock`; no `timeout -k`                                                           | existing plain-path bash cases, which assert no `ralph:` line on the no-prefix path |

### Plan-adversary review

- **Pass 1: `fix-first`, effective `fix-first`.**
  - C1, a refusal marked final although the next attempt's update can change the CLI: verified (the CLI version decides the refusal, and `|| true` hid the update's exit). Folded: the update's exit is recorded in the version line, and a refusal is final only with updates off, after `exit 0` or after a repair.
  - W1, the marker said "not retried" after a retry: folded as `failed and stops the run after <k> retries`, with a loop case for that sequence.
  - W2, a missing busy-lock line proves nothing, and the volume remedy is wrong with updates off: folded. The remedy depends on the mode, and pass 2's W4 made the updates-on case retried.
  - W3, docs sites: folded. The plan names each one.
  - W4, live proof on this host: folded. REVIEW runs live only with `RALPH_CODEX_UPDATE=0` and never mounts `ralph-codex-cli`. Exit 78, the missing-dependency rule and the guarded line are proven by the unit and Linux bash suites only. No live exit-78 observation is claimed.
  - W5, the fixtures must include the incident's envelope: folded, four fixtures.
  - S1, a cut and non-failing update-off version check: folded. S2, grep the escaped literals of each fragment the script edit touches: folded into the plan. S3, the hook through the options: folded. S4, a refusal with no version line: folded. S5, the dropped `item.completed` error: recorded under Exclusions.
- **Pass 2: `fix-first`, effective `go`, no Criticals.**
  - W1, a throw in the hook escapes the stream listener: verified, folded. The runner calls the hook inside `try`, and the envelope is parsed inside `try`, with a case.
  - W2, a diagnosis that replaces the only durable copy of the stderr tail: verified, folded. The diagnosis is prepended to the raw message.
  - W3, exit 78's own line says to rerun: folded. Non-zero npm exits and the cut stay final, with a Risks entry; npm exit 0 is retried.
  - W4, unlocked paths make a missing dependency transient: folded. With updates on it is always retried.
  - S1, `source` on `AgentFailure`: folded. S2, a version on the busy and unopenable paths: folded. S3, the `exit 0` proof rests on two probes: recorded under Risks. S4, the remedy for prefix-less images: moot after W4. S5, pass a closure, not the bare method: folded. S6, the fake docker writes stderr and waits a tick: folded.
- New failure mode: a no-retry rule keyed on the error text alone misfires when a step every attempt reruns (an update, a repair, a registry) can change the outcome. Recorded in `.claude/agent-memory/plan-adversary/`.
- New failure mode: a diagnosis that replaces a raw error drops the stderr tail whose only durable copy was that error. Recorded in `.claude/agent-memory/plan-adversary/`.
