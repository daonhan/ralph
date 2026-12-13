# PRD: check the agent's CLI in the sandbox before a run, and pin a current Codex

> Slice ID: `codex-cli-preflight` · 2026-12-13 · Slice 193 ([issue #193](https://github.com/daonhan/ralph/issues/193), [issue #194](https://github.com/daonhan/ralph/issues/194), [issue #195](https://github.com/daonhan/ralph/issues/195)). Part 3 of the owner's three-part request of 2026-12-12; selected and planned unattended by a slice-cycle loop. Parts 1 and 2 shipped as slices 182 ([PRD](codex-cli-self-heal.md)) and 188 ([PRD](codex-fail-fast.md)).

## Problem

Nothing tells an operator, or a supervisor about to launch a run, whether the agent's CLI starts in the sandbox. `--print-config` resolves the configuration without starting docker. In the owner's evidence, a consumer repo's supervisor checked the host's Codex CLI and its account, never the CLI in the sandbox, and launched runs whose every Codex stage failed on a broken `ralph-codex-cli` volume. Since slice 182 a stage repairs that volume, and since slice 188 a failure no retry can fix ends the run at its first attempt. Both act only once a run has started.

The image's Codex pin is stale. `packages/core/templates/Dockerfile` installs `ARG CODEX_VERSION=0.156.1`, published 2026-09-23. With `RALPH_CODEX_UPDATE=0` a stage runs that copy, and the server refuses a current model with it: the evidence records HTTP 400 `model_not_found` for `gpt-6.2-sol`. The pin also seeds a new, empty `ralph-codex-cli` volume, so a host without one starts from 0.156.1 and depends on its first `codex update`.

The Dockerfile, `README.md` (twice) and `docs/ARCHITECTURE.md` (twice) call the pin "the floor, not the version that runs". That is false with updates off, where the pin is the version that runs, and an existing volume never sees a new pin at all.

## Outcome

1. Both bins take `--check-agent`. It starts the selected agent's CLI once in the sandbox, the way a stage starts it: the same image, credential mounts, container environment, named volumes and setup step, then the CLI's `--version` instead of a turn. It starts no model turn and writes no history, run log or workspace file.
2. It exits with a status a script can branch on, and a finished check prints one result line:

   | Exit     | Stream | Line                                                                                                                                                                                                                                                        |
   | -------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | 0        | stdout | `[<bin>] <agent> CLI starts in the sandbox: <version>[; setup: <last "ralph:" line>]; model <model> not probed`                                                                                                                                             |
   | 1        | stderr | `[<bin>] <agent> CLI does not start in the sandbox: <the adapter's diagnosis, or "docker run exited with <n>: <last stderr line>">`                                                                                                                         |
   | 69       | stderr | `[<bin>] could not check the <agent> CLI: <cause>`: no image, a docker CLI that cannot be spawned, or docker's own exit 125                                                                                                                                 |
   | 64       | stderr | the usage line, after the refusal's message when there is one: positionals, a flag the parser refuses, a model or effort setting a run would refuse, `--codex-user-config` without Codex, or an unsupported `RALPH_AGENT` value when `--agent` is not given |
   | 130, 143 | none   | SIGINT, SIGTERM: the client is killed and the container removed                                                                                                                                                                                             |

   Pull and build progress, and the container's own stderr, go to the host's stderr, so stdout carries only the result line.

3. `ARG CODEX_VERSION` is `0.177.3`, with every site that pins the verified version moved with it.
4. The five "floor" sentences say what the pin does: it seeds a new, empty `ralph-codex-cli` volume, and it is the version that runs with `RALPH_CODEX_UPDATE=0`.

## User stories

1. As an operator, I run `ralph-ghafk --agent codex --check-agent` and learn in one line whether the Codex CLI starts in the sandbox, which version it is, and how the setup step's update went.
2. As a supervisor, I gate a launch on the exit status, and I can tell a CLI that does not start (1) from a check that could not run (69).
3. As an operator whose volume is broken, the failure line names the cause the adapter knows, such as the setup script's exit 78 or a missing optional dependency, without a run.
4. As an operator after a bad Codex release, running the check with updates on repairs the volume the way the next stage would, because it runs the same setup step.
5. As a reader of exit 0, the line names the model it did not probe, and the docs say what exit 0 does not prove.
6. As a script, I read stdout and get exactly one line, whether or not the image was pulled.
7. As an operator who presses Ctrl-C, the check's container is removed.
8. As a provider author, I declare the check command, and the stage command and the check share their launcher by construction.
9. As an operator with `RALPH_CODEX_UPDATE=0`, a stage runs Codex 0.177.3, which serves the current models.
10. As a reader of the Dockerfile and the docs, I learn what the pin does.

## Implementation decisions

- **Adapter contract.** `AgentAdapter` gains a required `checkCommand(): string[]`. Each adapter builds its stage argv and its check argv from one launcher function: Codex `["bash", "-c", codexSetupScript(), "codex"]`; Claude `["bash", "-c", CLAUDE_UPDATE_SCRIPT, "claude"]`, or `["claude"]` with `RALPH_CLAUDE_UPDATE=0`. The check appends `--version`. No provider branch enters `loop.ts`, `runner.ts` or `render.ts`.
- **Runner.** `checkAgentCli(agent, buildContext, signal)` in `runner.ts` calls `ensureImage` with a new `output: "stderr"` option, then spawns `docker run --rm --name ralph-check-<pid>-<ms>` with `resolveAgentRuntimeArgs` and `resolveAgentVolumeArgs`, the helpers `runStage` uses, then `IMAGE_REF` and `adapter.checkCommand()`. It adds no workspace bind, working directory, git identity, skills, docker socket, `node_modules` volumes or `ralph.run` label. A check is not a run, so the one-run-per-workspace claim does not see it.
- **Image progress.** `ensureImage`'s async form takes `EnsureImageOptions` (`signal`, `output`). With `output: "stderr"`, `docker pull` and `docker build` are spawned with stdio `["ignore", 2, 2]`. A run passes only its signal and keeps `inherit`. `ensureImageSync` is unchanged.
- **Result.** Exit 0: the last non-empty stdout line is the version, and the last stderr line that starts `ralph: ` is the setup clause. A non-zero exit other than 125 calls `adapter.diagnoseFailure` with `source: "exit"` and the last 40 stderr lines. A hook that throws counts as no diagnosis. Without a diagnosis, the line names the exit and the last stderr line. Exit 125 is docker's own failure (daemon, mount, image), so the CLI never ran. 126 and 127 count as "does not start", because `exec` of a missing CLI exits 127 inside the container.
- **Bin.** `run-bin.ts` handles `--check-agent` after `--print-config`, which still wins, and before positional validation and the `--detach` fork. It refuses positionals with exit 64, so a gate's argv is the bare form, and a Ralph that predates the flag exits 1 on that argv without starting a loop (`ralph-afk` with its usage, `ralph-ghafk` with `Invalid iterations: --check-agent`). It resolves and validates `--model` / `--effort` as a run would, before docker. It installs SIGINT and SIGTERM handlers for the check only, and removes them afterwards. `--detach`, `--log`, `--notify`, `--max-retries` and `--no-keep-alive` are ignored. Under `--check-agent`, `--codex-user-config` with Claude, like a flag the parser refuses (a missing value, `--log` without `--detach`), prints its message and the check's usage line and exits 64; a run still throws.
- **Model line.** `describeSelectedAgent` in `cli-help.ts` wraps `describeAgentConfig` with the host Claude settings read, so `--print-config` and the check name the model the same way.
- **Pin.** `0.177.3`, with the record set of the last pin bump (`d33c6d9`): the Dockerfile `ARG`, `scripts/smoke-image.mjs`, the stub and the escaped regex in `scripts/smoke-image.test.mjs`, and the host install lines in `QUICKSTART.md` and `README.md`. It is its own `fix(sandbox):` commit, so the `ralph-sandbox` release notes and a revert stay separate. `README.md`'s troubleshooting line keeps 0.156.1 as the oldest client that knows `gpt-6-sol` and `gpt-6-luna`, without calling it the image's pin. The dated catalog snapshot that names 0.156.1 stays.

## Testing decisions

- A new file, `packages/core/src/__tests__/agent-check.test.ts`, mocks `node:child_process` the way `runner-stream.test.ts` does and answers each docker call by its verb. It pins the launcher equality for both adapters in both update modes, the check's argv, where pull and build progress go, a run's unchanged pull, each result path, and the abort path.
- `run-bin.test.ts` mocks `checkAgentCli` and pins the exit statuses, the streams and line shapes, the usage refusals, `--print-config` precedence and the signal path. It calls the handler it installed rather than emitting a process signal.
- `cli-help.test.ts` pins the flag and the help text.
- `scripts/smoke-image.test.mjs` pins the new version. The Linux bash suite of `agents.test.ts` is unchanged; its `0.156.1` fixtures are volume states, not the pin.
- Live checks need docker, so REVIEW runs them on the host; the plan lists them.

## Exclusions

- No model call in the check: no account spend and no turn to decode. Slice 188 already names a model refusal at a stage's first attempt.
- No report of Claude's update outcome. Claude's update step prints no `ralph:` line, so its check line names the version that ran and nothing else. Its update script is unchanged.
- No credential check: `--version` needs no login, so exit 0 does not prove that the agent is logged in.
- No automatic check before a run, and no new run-log event.
- No change to the slice-cycle plugin's `ralph codex-check` or `limits check`, which do not run the sandbox CLI. Moving them to `--check-agent` is owed in that repository.
- No change to the host's `ralph-codex-cli` volume.

## Dependencies

- Slices 182 and 188 are merged: the guarded setup step, its `ralph:` lines and `diagnoseCodexFailure` exist on `main`.
- The pin reaches users through the next `ralph-sandbox` release and its image publish. Until then `:latest` still carries 0.156.1.

## Risks

- **The check writes shared state.** With updates on it runs `codex update` and possibly a repair in the host-wide volume, waits up to 600 s for its lock and holds it for at most 545 s; Claude's `claude update` has no bound, as in every stage. Each Codex check downloads the release again, because npm's cache is outside the volume. The docs say so, and say not to run the check before every launch.
- **A young release.** 0.177.3 was published on 2026-12-11. REVIEW re-checks npm for a newer patch or a deprecation before merge.
- **Ctrl-C on Windows.** If the docker client exits before Node runs the handler, the check reports the client's exit and the container can run on until its own timeouts. It is named `ralph-check-<pid>-<ms>`; `docker rm -f` removes it.
- **An older Ralph.** Given the bare `--check-agent` argv, a Ralph without the flag exits 1 without starting a loop (`ralph-afk` with its usage, `ralph-ghafk` with `Invalid iterations: --check-agent`), which a gate could read as a dead CLI. Given `1 --check-agent`, an older `ralph-ghafk` takes `1` as the iteration count and starts a loop, so the docs show only the bare form and tell a gate to look for `--check-agent` in `--help` first.

## Rollback

Revert the merge. Reverting the `feat(core):` commit removes the flag and the adapter method; reverting the `fix(sandbox):` commit restores 0.156.1 and the old sentences. A published `ralph-sandbox` image cannot be unpublished, so after a release, rolling the pin back means another image release. No run log, history format or volume changes.

## Unresolved assumptions

These were decided unattended and are for the owner to confirm:

- The flag name `--check-agent`, and its statuses 0, 1, 64 and 69. Only docker's 125 counts as "could not check".
- The check runs the stage's full setup step, so with updates on it updates and repairs, rather than a read-only probe.
- The pin is 0.177.3.
- `--print-config` wins over `--check-agent`.
- The wording of the lines.

## Notes

### Plan-time evidence (2026-12-12 and 2026-12-13)

- **Update off, current image.** In `daonhan/ralph-sandbox:latest`, the update-off setup script followed by `codex --version` printed `ralph: Codex CLI from the image (RALPH_CODEX_UPDATE=0): codex-cli 0.156.1` on stderr and `codex-cli 0.156.1` on stdout, exit 0. The check's line therefore names the stale pin.
- **0.177.3 in the image.** In a throwaway container of the same image, `npm install -g @openai/codex@0.177.3` into a temporary prefix exited 0. `codex --version` printed `codex-cli 0.177.3`, `codex exec --help` listed `--json`, `--ephemeral`, `--ignore-user-config`, `--model` and `--dangerously-bypass-approvals-and-sandbox`, `@openai/codex-linux-x64` was installed, and `codex update --help` exited 0.
- **Model turns on 0.177.3.** In the same kind of container, with the host credentials mounted read-only and copied into `CODEX_HOME`, `codex exec --json --ephemeral --dangerously-bypass-approvals-and-sandbox --ignore-user-config --model <m> -c model_reasoning_effort="low"` completed a turn (`"text":"OK"`, `"type":"turn.completed"`, exit 0) for `gpt-6-sol`, Ralph's Codex default, and for `gpt-6.2-sol`, the model the evidence shows refused.
- **Pull output.** `docker pull docker.io/daonhan/ralph-sandbox:latest 2>/dev/null` printed `latest: Pulling from daonhan/ralph-sandbox`, `Digest: …`, `Status: Image is up to date …` and the ref on stdout.
- **Release ages.** `npm view @openai/codex time`: 0.175.0 2026-12-09, 0.176.0 2026-12-10, 0.177.0 2026-12-11T00:37Z, 0.176.1 04:51Z, 0.177.1 05:58Z, 0.177.3 23:31Z; not deprecated.
- Every source edit and test in the plan ran in a scratch worktree on `main` at 14a22c1. With the test edits alone, 23 cases fail: `agent-check.test.ts` 14 of 15, `run-bin.test.ts` 7 of 19 and `cli-help.test.ts` 2 of 42. With the source edits all 76 pass, the typecheck is clean, and the whole core suite passes on Windows: 465 passed, 19 skipped (the Linux-only bash cases). For the pin, the two `scripts/smoke-image.test.mjs` edits alone fail 15 of its 34 cases, and with the rest of the phase all 34 pass.
- A fifth "floor" sentence, in `README.md`'s troubleshooting bullet on Codex update chatter, was found by grepping the phase's files for `floor` at plan time; the plan replaces it too, and the grep prints nothing afterwards.

### Property census

Each row is a property a case title or this PRD claims, the inputs it ranges over, and what pins it. The strips are single-term mutations of the dictated sources, each run alone against the three test files on 2026-12-13: 26 strips, all 26 red.

| Property                                                   | Inputs                                     | Pinned by                                                                 |
| ---------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------- |
| the check starts the CLI the way a stage does              | Codex and Claude, updates on and off       | launcher cases; strips `codex-check-prefix` and `claude-check-prefix` red |
| the check mounts what a stage mounts, nothing a run adds   | Codex, updates on, credentials present     | argv case; strips `run-credentials` and `run-volumes` red                 |
| stdout carries only the result line                        | pull and build after a failed pull         | progress case; strips `progress-inherit` and `check-output` red           |
| a run's pull progress is unchanged                         | the run path                               | run-path case; strip `progress-always` red                                |
| the version and the setup clause come from the right lines | Codex with a `ralph:` line; Claude without | both "starts" cases; strips `version-stdout` and `setup-filter` red       |
| the container's stderr reaches the host                    | Codex setup output                         | setup case; strip `stderr-forward` red                                    |
| a dead CLI is named by the adapter                         | Codex exit 78                              | diagnosis case; strip `use-diagnosis` red                                 |
| without a diagnosis the cause survives                     | Claude exit 1; docker 125                  | both cases; strip `raw-last-line` red                                     |
| docker's own failure is "could not check"                  | exit 125; no image; no docker CLI          | three cases; strips `exit-125`, `image-unavailable` and `spawn-error` red |
| an abort kills the client and removes the container        | abort while the container runs             | abort case; strips `abort-kill` and `abort-remove` red                    |
| each result has its exit status                            | starts, fails, unavailable                 | run-bin mapping case; strip `exit-69` red                                 |
| each result has its stream and line                        | starts; fails; unavailable                 | run-bin line cases; strips `model-not-probed` and `fails-stderr` red      |
| usage errors stop before docker                            | a positional; an invalid effort            | run-bin refusal case; strips `refuse-positionals` and `refuse-effort` red |
| `--print-config` wins                                      | both flags                                 | run-bin case; strip `print-config-wins` red                               |
| a signal exits 130 / 143 and the handlers go               | SIGINT                                     | run-bin signal case; strips `sigint-130` and `handlers-off` red           |
| the flag parses                                            | with and without a positional              | cli-help case; strip `parse-flag` red (8 cases)                           |

### Plan-adversary review

- **Pass 1: `fix-first`, effective `fix-first`.**
  - C1, exit 0 meaning only "the CLI starts" brings back the false clear: verified (0.156.1 starts and is refused a current model; a failed update leaves the old CLI starting). Folded: the line says "starts", carries the setup step's `ralph:` line, names the model it did not probe, and the docs say what exit 0 does not prove.
  - C2, `ensureImage` spawns pull and build with inherited stdio, so pull progress reaches stdout before the result line: verified by a live pull. Folded as the `output: "stderr"` option; REVIEW counts the check's stdout lines.
  - W1, exit 1 for both a dead CLI and a check that could not run, and an older Ralph that prints usage: verified. Folded: exit 69 for "could not check"; the docs tell a gate to look for the flag first. A separate status for a diagnosis that is not final was declined: the check is one attempt and its line carries the diagnosis.
  - W2, no live model turn on 0.177.3: verified as a gap and closed at plan time by the model-turn probe above. REVIEW still runs one update-off iteration through Ralph's decoder.
  - W3, the REVIEW volume-swap step had no mechanism, and a live check could repair the owner's volume: verified (`CODEX_CLI_VOLUME` is a constant). Folded: REVIEW patches a scratch copy of the built `dist`, and every other live Codex command sets `RALPH_CODEX_UPDATE=0`.
  - W4, the "floor" sentence at four sites: verified, folded as Phase B, with a fifth site found at plan time.
  - W5, a check that writes shared state, and a Ctrl-C orphan: verified. Folded: the docs state the cost; the container is named and removed on SIGINT and SIGTERM.
  - S1, the launcher by construction: folded. S2, the pin in its own commit: folded. S3, a release under a day old: re-checked, kept with a REVIEW re-check. S4, the list of ignored flags and the branch before the detach fork: folded. S5, "a retry may repair it" in the check's context: folded into the docs.
- **Pass 2: `fix-first`, effective `go`, no Criticals.**
  - W1, an older Ralph runs a loop when `--check-agent` is appended to a launch argv: verified (unknown flags become positionals). Folded: positionals with `--check-agent` exit 64, and the docs show the bare form only.
  - W2, Claude's setup step prints no `ralph:` line: verified. Folded: the update-outcome sentence is scoped to Codex, and Claude's script is unchanged.
  - W3, the troubleshooting line that calls 0.156.1 the image's pin: verified, folded into Phase B with its own wording.
  - W4, the volume-swap assertion fails on the `.d.ts` literal, and the scratch copy has no Dockerfile to build from: verified (`dist/agents/codex.d.ts` holds the literal too). Folded: the assertion covers `dist/**/*.js`, and the step pins the locally built image tag so nothing is pulled.
  - W5, `pnpm smoke:image` with its network check: folded into REVIEW.
  - W6, exit 0 does not prove a login: folded into the docs and Exclusions.
  - S1, a failure line without a diagnosis keeps the last stderr line: folded. S2, an abort mapped before the "could not check" rule: folded, with cases. S3, `--codex-user-config` still throws with Claude, and the tuning is validated in the branch: folded. S4, the stated cost instead of a bare warning, and the plugin's follow-up as owed: folded. S5, the option kept off `RunStageOptions`, and `ensureImageSync` unchanged: folded. S6, a gate reads the exit status, and the cause is the last stderr line: folded into the docs.
- New failure mode: a command that promises one machine-readable stdout line breaks it when it reuses a run-path helper that spawns children with inherited stdio. Recorded in `.claude/agent-memory/plan-adversary/`.
- New failure mode: a parser that turns unknown flags into positionals makes an older binary run the real command when a probe flag is appended to its argv, so a probe flag must reject positionals. Recorded in `.claude/agent-memory/plan-adversary/`.
