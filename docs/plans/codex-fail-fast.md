# Plan: a Codex failure no retry can fix ends the run and names its cause

> Slice ID: `codex-fail-fast` · Slice 188 ([issue #188](https://github.com/daonhan/ralph/issues/188), [issue #189](https://github.com/daonhan/ralph/issues/189)).

**Goal:** an agent adapter can name the cause of a failed stage attempt and mark it final. A final failure is not retried and ends the run `failed`. The Codex adapter marks exit 78, a broken image CLI and a model refusal final only when this attempt's own output proves the next attempt would fail the same way, and the setup script reports the CLI version it runs.

**Spec:** [PRD](../prd/codex-fail-fast.md).

**Base:** `main` at 598c0f9.

## Architectural decisions

- `NoRetryError` in `retry.ts` is the only signal the loop and `withRetries` know. They stay provider-neutral.
- `AgentAdapter.diagnoseFailure` is optional. `runStage` passes it to `streamDocker` as a closure. `streamDocker` calls it inside `try` on both reject paths and puts its line before the raw message, so the stderr tail stays in the history entry.
- A final failure ends the run through the existing `endRun(history, "failed")`. No new `await`, no run-log schema change, no new event type, exit 1 as today.
- The Codex rules live in `diagnoseCodexFailure` in `agents/codex.ts` and read only this attempt's failure: its source, exit code, message and stderr tail.
- The setup script prints one `ralph:` version line before `exec` on every path except the plain one. `CODEX_UPDATE_STEP` stays byte for byte today's.

## Invariants

- Provider differences stay in `packages/core/src/agents/`. No agent-name branch in `loop.ts`, `runner.ts` or `render.ts`.
- No new `await` in `loop.ts`. The tests count microtask turns before the first `runStage`.
- Commit identity is harness-owned. Never set `user.*` or pass `--author`.
- No consumer repository name and no host path from the owner's evidence appears in code, docs or commits.
- Historical records stay untouched: other PRDs and plans, `docs/superpowers`, `docs/reviews`, CHANGELOGs.
- Never run a Ralph Codex stage, and never touch the Docker volume `ralph-codex-cli` or `ralph-codex-cli-repro-20261212`. The sandbox has no docker CLI anyway.

---

## Phase A: name, classify and stop on final failures

**User stories:** 1-8. **Issue:** #188.

### What to build

The tests come first. Apply the test edits, run the four files and see them red. Then apply the source edits and see them green. Each block below was cut by script from the file it ran in at plan time, and each "replace" block occurs exactly once in the file on `main` at 598c0f9. Apply them unchanged and in order. Ralph's reviewer still commits a `fix(review):` for a defect it confirms in dictated code, with the failing case first, rather than leaving it for REVIEW because the text was dictated.

#### Test edits

Run the four test files after the last test edit and see them red.

**T1.** In `packages/core/src/__tests__/retry.test.ts` (block 1 of 1 for this file), replace:

<!-- prettier-ignore -->
```ts

import { withRetries, backoffFor } from "../retry.js";

describe("withRetries", () => {
  it("returns on first-attempt success without delay", async () => {
```

with:

<!-- prettier-ignore -->
```ts

import { NoRetryError, withRetries, backoffFor } from "../retry.js";

describe("withRetries", () => {
  it("rethrows a NoRetryError at once, with no wait and no attempt record", async () => {
    const final = new NoRetryError("final");
    const fn = vi.fn().mockRejectedValueOnce(final);
    const sleep = vi.fn().mockResolvedValue(undefined);
    const onAttempt = vi.fn();

    await expect(
      withRetries(fn, {
        max: 3,
        backoffMs: [5_000, 30_000, 120_000],
        onAttempt,
        sleep,
      })
    ).rejects.toBe(final);

    expect(fn).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(onAttempt).not.toHaveBeenCalled();
  });

  it("returns on first-attempt success without delay", async () => {
```

**T2.** In `packages/core/src/__tests__/runner-stream.test.ts` (block 1 of 2 for this file), replace:

<!-- prettier-ignore -->
```ts
import { createCodexDecoder } from "../agents/codex.js";
import { runStage, streamDocker } from "../runner.js";
```

with:

<!-- prettier-ignore -->
```ts
import { createCodexDecoder } from "../agents/codex.js";
import { NoRetryError } from "../retry.js";
import { runStage, streamDocker } from "../runner.js";
```

**T3.** In `packages/core/src/__tests__/runner-stream.test.ts` (block 2 of 2 for this file), replace:

<!-- prettier-ignore -->
```ts
  });
});
```

with:

<!-- prettier-ignore -->
```ts
  });
  // The adapter's diagnosis is the first line; the runner's own message, with
  // the stderr tail, stays after it.
  describe("with a failure diagnosis", () => {
    const tick = () => new Promise((resolve) => setImmediate(resolve));
    const version =
      "ralph: Codex CLI from the image (RALPH_CODEX_UPDATE=0): codex-cli 0.156.1";

    it("hands a decoder failure and the stderr so far to the diagnosis", async () => {
      const diagnoseFailure = vi.fn(() => ({
        message: "ralph: named cause",
        final: true,
      }));
      const run = streamDocker(
        [],
        join(root, "named.ndjson"),
        createCodexDecoder(),
        {
          diagnoseFailure,
        }
      );
      child.stderr.write(`${version}\n`);
      await tick();
      writeJson(child, { type: "error", message: "model refused" });

      const error = await run.catch((err: unknown) => err);
      expect(error).toBeInstanceOf(NoRetryError);
      expect((error as Error).message).toBe(
        "ralph: named cause\nmodel refused"
      );
      expect(diagnoseFailure).toHaveBeenCalledWith({
        source: "decoder",
        exitCode: null,
        message: "model refused",
        stderrTail: [version],
      });
      expect(child.kill).toHaveBeenCalledTimes(1);
    });

    it("names an exit but keeps it retryable when the diagnosis is not final", async () => {
      const diagnoseFailure = vi.fn(() => ({
        message: "ralph: named cause",
        final: false,
      }));
      const run = streamDocker(
        [],
        join(root, "exit.ndjson"),
        createCodexDecoder(),
        {
          diagnoseFailure,
        }
      );
      child.stderr.write("ralph: setup line\n");
      await tick();
      child.emit("close", 78);

      const error = await run.catch((err: unknown) => err);
      expect(error).not.toBeInstanceOf(NoRetryError);
      expect((error as Error).message).toBe(
        "ralph: named cause\ndocker run exited with 78\nralph: setup line"
      );
      expect(diagnoseFailure).toHaveBeenCalledWith({
        source: "exit",
        exitCode: 78,
        message: "docker run exited with 78\nralph: setup line",
        stderrTail: ["ralph: setup line"],
      });
    });

    it("gives runStage the selected adapter's diagnosis", async () => {
      const saved = {
        home: process.env.HOME,
        isolate: process.env.RALPH_ISOLATE_NODE_MODULES,
        socket: process.env.RALPH_DOCKER_SOCK,
        update: process.env.RALPH_CODEX_UPDATE,
      };
      process.env.HOME = join(root, "codex-home");
      process.env.RALPH_ISOLATE_NODE_MODULES = "0";
      process.env.RALPH_DOCKER_SOCK = "0";
      process.env.RALPH_CODEX_UPDATE = "0";
      try {
        const run = runStage(
          { name: "implementer", template: "afk.md" },
          "prompt",
          root,
          1,
          undefined,
          join(root, "codex.ndjson"),
          { agent: "codex" }
        );
        child.stderr.write(`${version}\n`);
        await tick();
        writeJson(child, {
          type: "error",
          message: JSON.stringify({
            status: 400,
            error: {
              message:
                "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.",
              code: "model_not_found",
            },
          }),
        });

        const error = await run.catch((err: unknown) => err);
        expect(error).toBeInstanceOf(NoRetryError);
        expect((error as Error).message).toMatch(
          /^ralph: Codex refused the model gpt-6\.2-sol \(HTTP 400 model_not_found\): .* This stage ran codex-cli 0\.156\.1 with updates off \(RALPH_CODEX_UPDATE=0\);/
        );
      } finally {
        for (const [key, value] of [
          ["HOME", saved.home],
          ["RALPH_ISOLATE_NODE_MODULES", saved.isolate],
          ["RALPH_DOCKER_SOCK", saved.socket],
          ["RALPH_CODEX_UPDATE", saved.update],
        ] as const) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });

    it("keeps today's error when the diagnosis names nothing or throws", async () => {
      for (const diagnoseFailure of [
        () => undefined,
        () => {
          throw new Error("adapter bug");
        },
      ]) {
        child = fakeChild();
        spawnMock.mockReturnValue(child as never);
        const run = streamDocker(
          [],
          join(root, "plain.ndjson"),
          createCodexDecoder(),
          {
            diagnoseFailure,
          }
        );
        writeJson(child, { type: "error", message: "auth missing" });

        const error = await run.catch((err: unknown) => err);
        expect(error).not.toBeInstanceOf(NoRetryError);
        expect((error as Error).message).toBe("auth missing");
      }
    });
  });
});
```

**T4.** In `packages/core/src/__tests__/loop.test.ts` (block 1 of 2 for this file), replace:

<!-- prettier-ignore -->
```ts
import { deriveStatus, hasSentinel, runLoop } from "../loop.js";
import { openRunLog, reduceRunLog } from "../run-log.js";
```

with:

<!-- prettier-ignore -->
```ts
import { deriveStatus, hasSentinel, runLoop } from "../loop.js";
import { NoRetryError } from "../retry.js";
import { openRunLog, reduceRunLog } from "../run-log.js";
```

**T5.** In `packages/core/src/__tests__/loop.test.ts` (block 2 of 2 for this file), replace:

<!-- prettier-ignore -->
```ts

  it("retries a failed stage before continuing", async () => {
```

with:

<!-- prettier-ignore -->
```ts

  it("stops the run on a failure the adapter marked final", async () => {
    const dirs = makeDirs();
    roots.push(dirs.root);
    mocks.runStage.mockRejectedValueOnce(
      new NoRetryError("ralph: named cause\nraw failure")
    );

    await runLoop(loopOptions(dirs, { iterations: 2, bin: "ralph-afk" }));

    expect(mocks.runStage).toHaveBeenCalledTimes(1);
    const firstLog = readFileSync(
      join(dirs.workspaceDir, ".ralph-tmp", "logs", "iter1-implementer.ndjson"),
      "utf8"
    );
    expect(firstLog).toContain(
      "[failure] iteration 1 stage implementer failed and stops the run after 0 retries: ralph: named cause"
    );
    const text = readHistory(dirs.workspaceDir);
    expect(text).toContain("## iter 1/2 · implementer · failed · ");
    expect(text).toContain("ralph: named cause\nraw failure");
    expect(text).toMatch(/--- ended · 1\/2 iterations · failed/);
    const log = readRunLog(dirs.workspaceDir);
    expect(log.events.map((e) => e.type)).toEqual([
      "run.started",
      "stage.started",
      "stage.completed",
      "run.ended",
    ]);
    expect(log.view.ended).toMatchObject({
      reason: "failed",
      completedIterations: 1,
    });
  });

  it("stops the run when a retry meets a final failure", async () => {
    vi.useFakeTimers();
    const dirs = makeDirs();
    roots.push(dirs.root);
    mocks.runStage
      .mockRejectedValueOnce(new Error("flaky"))
      .mockRejectedValueOnce(new NoRetryError("ralph: named cause"));

    const loop = runLoop(
      loopOptions(dirs, { iterations: 2, maxRetries: 3, bin: "ralph-afk" })
    );
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    await loop;

    expect(mocks.runStage).toHaveBeenCalledTimes(2);
    const text = readHistory(dirs.workspaceDir);
    expect(text).toContain("retries: 1");
    expect(text).toContain("- attempt 1: flaky");
    expect(text).toMatch(/--- ended · 1\/2 iterations · failed/);
    const firstLog = readFileSync(
      join(dirs.workspaceDir, ".ralph-tmp", "logs", "iter1-implementer.ndjson"),
      "utf8"
    );
    expect(firstLog).toContain(
      "[failure] iteration 1 stage implementer failed and stops the run after 1 retries: ralph: named cause"
    );
    vi.useRealTimers();
  });

  it("retries a failed stage before continuing", async () => {
```

**T6.** In `packages/core/src/__tests__/agents.test.ts` (block 1 of 11 for this file), replace:

<!-- prettier-ignore -->
```ts
  buildCodexArgs,
  codexSetupScript,
  DEFAULT_CODEX_MODEL,
  DEFAULT_CODEX_REASONING_EFFORT,
  resolveCodexModel,
} from "../agents/codex.js";
```

with:

<!-- prettier-ignore -->
```ts
  buildCodexArgs,
  codexSetupScript,
  DEFAULT_CODEX_MODEL,
  diagnoseCodexFailure,
  DEFAULT_CODEX_REASONING_EFFORT,
  resolveCodexModel,
} from "../agents/codex.js";
```

**T7.** In `packages/core/src/__tests__/agents.test.ts` (block 2 of 11 for this file), replace:

<!-- prettier-ignore -->
```ts
    'if ! { : 9>>"$NPM_CONFIG_PREFIX/.ralph-codex-update.lock"; } 2>/dev/null; then ' +
    'echo "ralph: could not open the Codex CLI update lock file $NPM_CONFIG_PREFIX/.ralph-codex-update.lock in volume ralph-codex-cli; this stage runs codex update without the lock, check or repair" >&2; ' +
    "codex update 1>&2 || true; " +
    "else " +
    "{ if flock -w 600 9; then " +
    'rm -rf "$NPM_CONFIG_PREFIX"/lib/node_modules/@openai/.codex-*; ' +
    "prev=$(timeout -k 5 10 codex --version 2>/dev/null) || prev=; prev=${prev#codex-cli }; " +
    'if [ -n "$prev" ]; then timeout -k 10 240 codex update 1>&2 || true; fi; ' +
    "if ! v=$(timeout -k 5 10 codex --version 2>/dev/null); then " +
    'case "$prev" in [0-9]*) want=$prev ;; *) want=latest ;; esac; ' +
    'rm -rf "$NPM_CONFIG_PREFIX/lib/node_modules/@openai/codex" "$NPM_CONFIG_PREFIX/bin/codex"; ' +
```

with:

<!-- prettier-ignore -->
```ts
    'if ! { : 9>>"$NPM_CONFIG_PREFIX/.ralph-codex-update.lock"; } 2>/dev/null; then ' +
    'echo "ralph: could not open the Codex CLI update lock file $NPM_CONFIG_PREFIX/.ralph-codex-update.lock in volume ralph-codex-cli; this stage runs codex update without the lock, check or repair" >&2; ' +
    "codex update 1>&2 || true; " +
    "if v=$(timeout -k 5 10 codex --version 2>/dev/null); then " +
    'echo "ralph: Codex CLI in volume ralph-codex-cli: $v (codex update ran without the lock)" >&2; ' +
    "fi; " +
    "else " +
    "{ if flock -w 600 9; then " +
    'rm -rf "$NPM_CONFIG_PREFIX"/lib/node_modules/@openai/.codex-*; ' +
    "prev=$(timeout -k 5 10 codex --version 2>/dev/null) || prev=; prev=${prev#codex-cli }; " +
    'upd="not run"; if [ -n "$prev" ]; then timeout -k 10 240 codex update 1>&2; upd="exit $?"; fi; ' +
    "if ! v=$(timeout -k 5 10 codex --version 2>/dev/null); then " +
    'case "$prev" in [0-9]*) want=$prev ;; *) want=latest ;; esac; ' +
    'rm -rf "$NPM_CONFIG_PREFIX/lib/node_modules/@openai/codex" "$NPM_CONFIG_PREFIX/bin/codex"; ' +
```

**T8.** In `packages/core/src/__tests__/agents.test.ts` (block 3 of 11 for this file), replace:

<!-- prettier-ignore -->
```ts
    "else " +
    'echo "ralph: repaired the Codex CLI in volume ralph-codex-cli: $v" >&2; ' +
    "fi; " +
    "fi; " +
    "else " +
    'echo "ralph: could not take the Codex CLI update lock in volume ralph-codex-cli within 600 s; this stage skips the update" >&2; ' +
    "fi; " +
    '} 9>>"$NPM_CONFIG_PREFIX/.ralph-codex-update.lock"; ' +
    "fi; " +
```

with:

<!-- prettier-ignore -->
```ts
    "else " +
    'echo "ralph: repaired the Codex CLI in volume ralph-codex-cli: $v" >&2; ' +
    "fi; " +
    "else " +
    'echo "ralph: Codex CLI in volume ralph-codex-cli: $v (codex update $upd)" >&2; ' +
    "fi; " +
    "else " +
    'echo "ralph: could not take the Codex CLI update lock in volume ralph-codex-cli within 600 s; this stage skips the update" >&2; ' +
    "if v=$(timeout -k 5 10 codex --version 2>/dev/null); then " +
    'echo "ralph: Codex CLI in volume ralph-codex-cli: $v (codex update skipped: the lock stayed busy)" >&2; ' +
    "fi; " +
    "fi; " +
    '} 9>>"$NPM_CONFIG_PREFIX/.ralph-codex-update.lock"; ' +
    "fi; " +
```

**T9.** In `packages/core/src/__tests__/agents.test.ts` (block 4 of 11 for this file), replace:

<!-- prettier-ignore -->
```ts
      expect(args[2]).not.toContain("npm install");
      expect(args[2]).not.toContain("flock");
      expect(args[2]).toContain('mkdir -p "$CODEX_HOME"');
      expect(getAgentAdapter("codex").volumeMounts()).toEqual([]);
    });
  });
```

with:

<!-- prettier-ignore -->
```ts
      expect(args[2]).not.toContain("npm install");
      expect(args[2]).not.toContain("flock");
      expect(args[2]).toContain('mkdir -p "$CODEX_HOME"');
      expect(args[2]).toBe(
        'mkdir -p "$CODEX_HOME"; ' +
          "if v=$(timeout -k 5 10 codex --version 2>/dev/null); then " +
          'echo "ralph: Codex CLI from the image (RALPH_CODEX_UPDATE=0): $v" >&2; ' +
          "fi; " +
          "for f in auth.json config.toml AGENTS.md; do " +
          'if [ -f "/mnt/codex-creds/$f" ]; then cp "/mnt/codex-creds/$f" "$CODEX_HOME/"; fi; ' +
          "done; " +
          'exec "$0" "$@"'
      );
      expect(getAgentAdapter("codex").volumeMounts()).toEqual([]);
    });
  });
```

**T10.** In `packages/core/src/__tests__/agents.test.ts` (block 5 of 11 for this file), replace:

<!-- prettier-ignore -->
```ts
      expect(run.calls).toEqual(["update", "exec"]);
      expect(run.npm).toEqual([]);
      expect(run.state).toBe("0.177.3");
    });

    it("keeps a working CLI when the update fails", () => {
```

with:

<!-- prettier-ignore -->
```ts
      expect(run.calls).toEqual(["update", "exec"]);
      expect(run.npm).toEqual([]);
      expect(run.state).toBe("0.177.3");
      expect(run.lastError).toBe(
        "ralph: Codex CLI in volume ralph-codex-cli: codex-cli 0.177.3 (codex update exit 0)"
      );
    });

    it("keeps a working CLI when the update fails", () => {
```

**T11.** In `packages/core/src/__tests__/agents.test.ts` (block 6 of 11 for this file), replace:

<!-- prettier-ignore -->
```ts
      expect(run.calls).toEqual(["update", "exec"]);
      expect(run.npm).toEqual([]);
      expect(run.state).toBe("0.156.1");
    });

    it("clears a killed install's leftover so the update runs", () => {
```

with:

<!-- prettier-ignore -->
```ts
      expect(run.calls).toEqual(["update", "exec"]);
      expect(run.npm).toEqual([]);
      expect(run.state).toBe("0.156.1");
      expect(run.lastError).toBe(
        "ralph: Codex CLI in volume ralph-codex-cli: codex-cli 0.156.1 (codex update exit 1)"
      );
    });

    it("clears a killed install's leftover so the update runs", () => {
```

**T12.** In `packages/core/src/__tests__/agents.test.ts` (block 7 of 11 for this file), replace:

<!-- prettier-ignore -->
```ts
      expect(run.npm).toEqual([]);
      expect(run.state).toBe("0.177.3");
      expect(run.leftover).toBe(false);
    });

    it("reinstalls the latest CLI over a launcher that throws", () => {
```

with:

<!-- prettier-ignore -->
```ts
      expect(run.npm).toEqual([]);
      expect(run.state).toBe("0.177.3");
      expect(run.leftover).toBe(false);
      expect(run.lastError).toBe(
        "ralph: Codex CLI in volume ralph-codex-cli: codex-cli 0.177.3 (codex update exit 0)"
      );
    });

    it("reinstalls the latest CLI over a launcher that throws", () => {
```

**T13.** In `packages/core/src/__tests__/agents.test.ts` (block 8 of 11 for this file), replace:

<!-- prettier-ignore -->
```ts
      expect(run.npm).toEqual([]);
      expect(run.state).toBe("0.156.1");
      expect(run.leftover).toBe(true);
      expect(run.lastError).toBe(
        "ralph: could not take the Codex CLI update lock in volume ralph-codex-cli within 600 s; this stage skips the update"
      );
    });

    it("names the lock file and runs the plain update when it cannot open it", () => {
```

with:

<!-- prettier-ignore -->
```ts
      expect(run.npm).toEqual([]);
      expect(run.state).toBe("0.156.1");
      expect(run.leftover).toBe(true);
      expect(run.errors.slice(-2)).toEqual([
        "ralph: could not take the Codex CLI update lock in volume ralph-codex-cli within 600 s; this stage skips the update",
        "ralph: Codex CLI in volume ralph-codex-cli: codex-cli 0.156.1 (codex update skipped: the lock stayed busy)",
      ]);
    });

    it("names the lock file and runs the plain update when it cannot open it", () => {
```

**T14.** In `packages/core/src/__tests__/agents.test.ts` (block 9 of 11 for this file), replace:

<!-- prettier-ignore -->
```ts
      expect(run.errors).toEqual([
        `ralph: could not open the Codex CLI update lock file ${run.lock} in volume ralph-codex-cli; this stage runs codex update without the lock, check or repair`,
        "codex update report",
      ]);
    });

```

with:

<!-- prettier-ignore -->
```ts
      expect(run.errors).toEqual([
        `ralph: could not open the Codex CLI update lock file ${run.lock} in volume ralph-codex-cli; this stage runs codex update without the lock, check or repair`,
        "codex update report",
        "ralph: Codex CLI in volume ralph-codex-cli: codex-cli 0.177.3 (codex update ran without the lock)",
      ]);
    });

```

**T15.** In `packages/core/src/__tests__/agents.test.ts` (block 10 of 11 for this file), replace:

<!-- prettier-ignore -->
```ts
      expect(run.state).toBe("0.177.3");
    });

    it("runs the plain update on an image whose timeout rejects -k", () => {
      const run = runSetup({
        state: "0.156.1",
```

with:

<!-- prettier-ignore -->
```ts
      expect(run.state).toBe("0.177.3");
    });

    it("names the image's CLI when updates are off", () => {
      const original = process.env.RALPH_CODEX_UPDATE;
      process.env.RALPH_CODEX_UPDATE = "0";
      try {
        const run = runSetup({ state: "0.156.1", update: "0.177.3" });
        expect(run.status).toBe(0);
        expect(run.stdout).toBe(exec);
        expect(run.calls).toEqual(["exec"]);
        expect(run.npm).toEqual([]);
        expect(run.state).toBe("0.156.1");
        expect(run.errors).toEqual([
          "ralph: Codex CLI from the image (RALPH_CODEX_UPDATE=0): codex-cli 0.156.1",
        ]);
      } finally {
        if (original === undefined) delete process.env.RALPH_CODEX_UPDATE;
        else process.env.RALPH_CODEX_UPDATE = original;
      }
    });

    it("runs the plain update on an image whose timeout rejects -k", () => {
      const run = runSetup({
        state: "0.156.1",
```

**T16.** In `packages/core/src/__tests__/agents.test.ts` (block 11 of 11 for this file), replace:

<!-- prettier-ignore -->
```ts
    });
  }
);
```

with:

<!-- prettier-ignore -->
```ts
    });
  }
);

// Fixtures are the captures from 2026-12-12: the incident's envelope (no
// `type` fields), a 0.156.1 envelope (with them), a 0.177.3 bare message and
// the older "requires a newer version" form.
describe("Codex failure diagnosis", () => {
  const original = process.env.RALPH_CODEX_UPDATE;
  afterEach(() => {
    if (original === undefined) delete process.env.RALPH_CODEX_UPDATE;
    else process.env.RALPH_CODEX_UPDATE = original;
  });
  const updatesOn = () => {
    delete process.env.RALPH_CODEX_UPDATE;
  };
  const updatesOff = () => {
    process.env.RALPH_CODEX_UPDATE = "0";
  };

  const refused =
    "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.";
  const incident = JSON.stringify({
    status: 400,
    error: {
      message: refused,
      code: "model_not_found",
      subreason: "model_not_in_accessible_catalog",
    },
  });
  const typed = JSON.stringify({
    type: "error",
    status: 400,
    error: {
      type: "invalid_request_error",
      message: refused,
      code: "model_not_found",
      subreason: "model_not_in_accessible_catalog",
    },
  });
  const bare =
    "The 'gpt-0-ralph-probe' model is not supported when using Codex with a ChatGPT account.";
  const newer = "The 'gpt-6-astra' model requires a newer version of Codex";
  const stdin = "Reading additional input from stdin...";
  const volume = (update: string) =>
    `ralph: Codex CLI in volume ralph-codex-cli: codex-cli 0.177.3 (codex update ${update})`;
  const image =
    "ralph: Codex CLI from the image (RALPH_CODEX_UPDATE=0): codex-cli 0.156.1";
  const repaired =
    "ralph: repaired the Codex CLI in volume ralph-codex-cli: codex-cli 0.177.3";
  const rolledBack =
    "ralph: codex update left the Codex CLI in volume ralph-codex-cli unable to start; rolled back to codex-cli 0.156.1";
  const unrepairable = (why: string, when: string) =>
    `ralph: the Codex CLI in volume ralph-codex-cli does not start after npm install -g @openai/codex@latest (${why}); rerun ${when}, or remove the volume when no Ralph run uses it: docker volume rm ralph-codex-cli`;
  const launcher = [
    "file:///home/agent/.npm-global/lib/node_modules/@openai/codex/bin/codex.js:108",
    "Error: Missing optional dependency @openai/codex-linux-x64. Reinstall Codex: npm install -g @openai/codex@latest",
    "Node.js v22.23.3",
  ];
  const hint = "the CLI may predate this model, or the account cannot use it.";
  const decoder = (message: string, stderrTail: string[]) =>
    diagnoseCodexFailure({
      source: "decoder",
      exitCode: null,
      message,
      stderrTail,
    });
  const exit = (exitCode: number | null, stderrTail: string[]) =>
    diagnoseCodexFailure({
      source: "exit",
      exitCode,
      message: `docker run exited with ${exitCode}\n${stderrTail.join("\n")}`,
      stderrTail,
    });

  it("is the Codex adapter's diagnosis, and Claude has none", () => {
    expect(typeof diagnoseCodexFailure).toBe("function");
    expect(getAgentAdapter("codex").diagnoseFailure).toBe(diagnoseCodexFailure);
    expect(getAgentAdapter("claude").diagnoseFailure).toBeUndefined();
  });

  it("stops on the incident's model refusal when updates are off", () => {
    updatesOff();
    expect(decoder(incident, [image, stdin])).toEqual({
      message: `ralph: Codex refused the model gpt-6.2-sol (HTTP 400 model_not_found): ${refused} This stage ran codex-cli 0.156.1 with updates off (RALPH_CODEX_UPDATE=0); ${hint}`,
      final: true,
    });
  });

  it("reads an envelope with type fields the same way", () => {
    updatesOff();
    expect(decoder(typed, [image, stdin])).toEqual(
      decoder(incident, [image, stdin])
    );
  });

  it("stops on a bare refusal after an update that exited 0", () => {
    updatesOn();
    expect(decoder(bare, [volume("exit 0"), stdin])).toEqual({
      message: `ralph: Codex refused the model gpt-0-ralph-probe: ${bare} This stage ran codex-cli 0.177.3 with updates on, codex update exit 0; ${hint}`,
      final: true,
    });
  });

  it("retries a refusal after an update that failed", () => {
    updatesOn();
    expect(decoder(newer, [volume("exit 1"), stdin])).toEqual({
      message: `ralph: Codex refused the model gpt-6-astra: ${newer}. This stage ran codex-cli 0.177.3 with updates on, codex update exit 1; ${hint}`,
      final: false,
    });
  });

  it("retries a refusal when the update was cut, not run, skipped or unlocked", () => {
    updatesOn();
    for (const update of [
      "exit 124",
      "not run",
      "skipped: the lock stayed busy",
      "ran without the lock",
    ]) {
      expect(decoder(incident, [volume(update)])?.final).toBe(false);
    }
  });

  it("stops after a repair from npm's latest", () => {
    updatesOn();
    expect(decoder(incident, [repaired])).toEqual({
      message: `ralph: Codex refused the model gpt-6.2-sol (HTTP 400 model_not_found): ${refused} This stage ran codex-cli 0.177.3 with updates on, repaired from npm's latest; ${hint}`,
      final: true,
    });
  });

  it("retries after a rollback", () => {
    updatesOn();
    expect(decoder(incident, [rolledBack])).toEqual({
      message: `ralph: Codex refused the model gpt-6.2-sol (HTTP 400 model_not_found): ${refused} This stage ran codex-cli 0.156.1 with updates on, rolled back after codex update; ${hint}`,
      final: false,
    });
  });

  it("names the last reported CLI", () => {
    updatesOn();
    expect(
      decoder(incident, [repaired, "npm report", volume("exit 1")])
    ).toMatchObject({ final: false });
    expect(
      decoder(incident, [volume("exit 1"), "npm report", repaired])
    ).toMatchObject({ final: true });
  });

  it("says when the stage did not report its version", () => {
    updatesOn();
    expect(decoder(incident, [stdin])).toEqual({
      message: `ralph: Codex refused the model gpt-6.2-sol (HTTP 400 model_not_found): ${refused} This stage ran a Codex CLI that did not report its version with updates on; ${hint}`,
      final: false,
    });
    updatesOff();
    expect(decoder(incident, [stdin])).toMatchObject({ final: true });
  });

  it("names a model_not_found envelope whose message names no model", () => {
    updatesOff();
    const unnamed = JSON.stringify({
      status: 400,
      error: { message: "Model unavailable", code: "model_not_found" },
    });
    expect(decoder(unnamed, [image])).toEqual({
      message: `ralph: Codex refused the model (HTTP 400 model_not_found): Model unavailable. This stage ran codex-cli 0.156.1 with updates off (RALPH_CODEX_UPDATE=0); ${hint}`,
      final: true,
    });
  });

  it("leaves other decoder failures alone", () => {
    updatesOff();
    expect(decoder("codex turn failed", [image])).toBeUndefined();
    expect(decoder("{not json", [image])).toBeUndefined();
    expect(
      decoder(
        JSON.stringify({
          status: 400,
          error: {
            message: "Input too long.",
            code: "context_length_exceeded",
          },
        }),
        [image]
      )
    ).toBeUndefined();
  });

  it("stops on exit 78 when the registry is down or the reinstall is cut", () => {
    updatesOn();
    for (const [why, when] of [
      ["npm exit 1", "once the npm registry answers"],
      ["npm install -g ran past 240 s", "once the npm registry answers"],
    ]) {
      const line = unrepairable(why, when);
      expect(exit(78, ["npm report", line])).toEqual({
        message: line,
        final: true,
      });
    }
  });

  it("retries exit 78 while a release is still publishing", () => {
    updatesOn();
    const line = unrepairable(
      "npm exit 0: the release may still be publishing its platform package",
      "in a few minutes"
    );
    expect(exit(78, [line])).toEqual({ message: line, final: false });
  });

  it("leaves an exit 78 without the setup script's line alone", () => {
    updatesOn();
    expect(exit(78, ["codex: exit 78"])).toBeUndefined();
    expect(
      exit(1, [unrepairable("npm exit 1", "once the npm registry answers")])
    ).toBeUndefined();
  });

  it("stops when the image's CLI does not start with updates off", () => {
    updatesOff();
    expect(exit(1, [image, ...launcher])).toEqual({
      message:
        "ralph: the image's Codex CLI does not start (Missing optional dependency @openai/codex-linux-x64) and RALPH_CODEX_UPDATE=0 runs it without a repair; pull a current sandbox image or rebuild a custom one",
      final: true,
    });
  });

  it("names a volume CLI that does not start and retries it", () => {
    updatesOn();
    expect(
      exit(1, [volume("skipped: the lock stayed busy"), ...launcher])
    ).toEqual({
      message:
        "ralph: the Codex CLI in volume ralph-codex-cli does not start (Missing optional dependency @openai/codex-linux-x64); a retry may repair it, and if it does not, remove the volume when no Ralph run uses it: docker volume rm ralph-codex-cli",
      final: false,
    });
  });

  it("leaves other exits alone", () => {
    updatesOn();
    expect(exit(1, ["docker: Error response from daemon"])).toBeUndefined();
    expect(exit(null, launcher.slice(0, 1))).toBeUndefined();
  });
});
```

#### Source edits

**S1.** In `packages/core/src/retry.ts` (block 1 of 2 for this file), replace:

<!-- prettier-ignore -->
```ts

export const DEFAULT_BACKOFF_MS: readonly number[] = [5_000, 30_000, 120_000];
```

with:

<!-- prettier-ignore -->
```ts

/**
 * A failure every later attempt would repeat. `withRetries` rethrows it at
 * once, with no `onAttempt` call and no backoff, and the loop ends the run.
 */
export class NoRetryError extends Error {}

export const DEFAULT_BACKOFF_MS: readonly number[] = [5_000, 30_000, 120_000];
```

**S2.** In `packages/core/src/retry.ts` (block 2 of 2 for this file), replace:

<!-- prettier-ignore -->
```ts
      lastErr = err;
      if (attempt === opts.max) break;
      opts.onAttempt?.(attempt + 1, err);
```

with:

<!-- prettier-ignore -->
```ts
      lastErr = err;
      if (attempt === opts.max || err instanceof NoRetryError) break;
      opts.onAttempt?.(attempt + 1, err);
```

**S3.** In `packages/core/src/agents/types.ts` (block 1 of 2 for this file), replace:

<!-- prettier-ignore -->
```ts

export interface AgentAdapter {
```

with:

<!-- prettier-ignore -->
```ts

/** A failed stage attempt, as the runner hands it to the adapter. */
export type AgentFailure = {
  /** `decoder`: a failure the decoder read on stdout; `exit`: docker exited non-zero. */
  source: "decoder" | "exit";
  /** docker's exit code; null for a decoder failure or a client killed by a signal. */
  exitCode: number | null;
  /** The runner's own error message for this failure. */
  message: string;
  /** The container's last stderr lines, oldest first. */
  stderrTail: readonly string[];
};

/** What an adapter knows about a failure the runner reported. */
export type AgentDiagnosis = {
  /** One line naming the cause; the runner puts it before the raw message. */
  message: string;
  /** True when every later attempt of this run would fail the same way. */
  final: boolean;
};

export interface AgentAdapter {
```

**S4.** In `packages/core/src/agents/types.ts` (block 2 of 2 for this file), replace:

<!-- prettier-ignore -->
```ts
  createDecoder(): AgentStreamDecoder;
}
```

with:

<!-- prettier-ignore -->
```ts
  createDecoder(): AgentStreamDecoder;
  /**
   * Name the cause of a failed attempt, and say whether a retry could change
   * it. Undefined leaves the runner's message and the retry as they are.
   */
  diagnoseFailure?(failure: AgentFailure): AgentDiagnosis | undefined;
}
```

**S5.** In `packages/core/src/agents/index.ts` (block 1 of 1 for this file), replace:

<!-- prettier-ignore -->
```ts
  AgentDecodeResult,
  AgentMount,
```

with:

<!-- prettier-ignore -->
```ts
  AgentDecodeResult,
  AgentDiagnosis,
  AgentFailure,
  AgentMount,
```

**S6.** In `packages/core/src/runner.ts` (block 1 of 8 for this file), replace:

<!-- prettier-ignore -->
```ts
  type AgentConfigSnapshot,
  type AgentName,
```

with:

<!-- prettier-ignore -->
```ts
  type AgentConfigSnapshot,
  type AgentDiagnosis,
  type AgentFailure,
  type AgentName,
```

**S7.** In `packages/core/src/runner.ts` (block 2 of 8 for this file), replace:

<!-- prettier-ignore -->
```ts
import { resolveHostHome } from "./agents/shared.js";
import {
```

with:

<!-- prettier-ignore -->
```ts
import { resolveHostHome } from "./agents/shared.js";
import { NoRetryError } from "./retry.js";
import {
```

**S8.** In `packages/core/src/runner.ts` (block 3 of 8 for this file), replace:

<!-- prettier-ignore -->
```ts

export type StageContainer = {
```

with:

<!-- prettier-ignore -->
```ts

export type StreamOptions = RunStageOptions & {
  /** The adapter's diagnosis of a failed attempt; runStage passes it. */
  diagnoseFailure?: (failure: AgentFailure) => AgentDiagnosis | undefined;
};

export type StageContainer = {
```

**S9.** In `packages/core/src/runner.ts` (block 4 of 8 for this file), replace:

<!-- prettier-ignore -->
```ts

    return await streamDocker(args, logPath, adapter.createDecoder(), options);
  } finally {
```

with:

<!-- prettier-ignore -->
```ts

    return await streamDocker(args, logPath, adapter.createDecoder(), {
      ...options,
      diagnoseFailure: (failure) => adapter.diagnoseFailure?.(failure),
    });
  } finally {
```

**S10.** In `packages/core/src/runner.ts` (block 5 of 8 for this file), replace:

<!-- prettier-ignore -->
```ts
  decoder: AgentStreamDecoder,
  options: RunStageOptions = {}
): Promise<{ text: string; meta: StageMeta }> {
```

with:

<!-- prettier-ignore -->
```ts
  decoder: AgentStreamDecoder,
  options: StreamOptions = {}
): Promise<{ text: string; meta: StageMeta }> {
```

**S11.** In `packages/core/src/runner.ts` (block 6 of 8 for this file), replace:

<!-- prettier-ignore -->
```ts
      finish(() => resolve({ text, meta }));

```

with:

<!-- prettier-ignore -->
```ts
      finish(() => resolve({ text, meta }));
    // The adapter may name the cause and mark it final. The raw message stays
    // after its line: it holds the only copy of the stderr tail the history
    // keeps. A throw from the adapter would escape this stream's listener and
    // end the process with no run.ended, so it counts as no diagnosis.
    const failure = (
      source: AgentFailure["source"],
      exitCode: number | null,
      message: string
    ): Error => {
      let diagnosis: AgentDiagnosis | undefined;
      try {
        diagnosis = options.diagnoseFailure?.({
          source,
          exitCode,
          message,
          stderrTail: [...stderrTail],
        });
      } catch {
        diagnosis = undefined;
      }
      if (!diagnosis) return new Error(message);
      const named = `${diagnosis.message}\n${message}`;
      return diagnosis.final ? new NoRetryError(named) : new Error(named);
    };

```

**S12.** In `packages/core/src/runner.ts` (block 7 of 8 for this file), replace:

<!-- prettier-ignore -->
```ts
        abandon();
        rejectOnce(new Error(decoded.failure));
        return;
```

with:

<!-- prettier-ignore -->
```ts
        abandon();
        rejectOnce(failure("decoder", null, decoded.failure));
        return;
```

**S13.** In `packages/core/src/runner.ts` (block 8 of 8 for this file), replace:

<!-- prettier-ignore -->
```ts
        rejectOnce(
          new Error(`docker run exited with ${code}\n${stderrTail.join("\n")}`)
        );
```

with:

<!-- prettier-ignore -->
```ts
        rejectOnce(
          failure(
            "exit",
            code,
            `docker run exited with ${code}\n${stderrTail.join("\n")}`
          )
        );
```

**S14.** In `packages/core/src/loop.ts` (block 1 of 4 for this file), replace:

<!-- prettier-ignore -->
```ts
  DEFAULT_MAX_RETRIES,
  backoffFor,
```

with:

<!-- prettier-ignore -->
```ts
  DEFAULT_MAX_RETRIES,
  NoRetryError,
  backoffFor,
```

**S15.** In `packages/core/src/loop.ts` (block 2 of 4 for this file), replace:

<!-- prettier-ignore -->
```ts
          if (err === retryLogError) throw err;
          const failureMarker = `[failure] iteration ${i} stage ${stage.name} failed after ${maxRetries} retries: ${(err as Error).message}`;
          try {
```

with:

<!-- prettier-ignore -->
```ts
          if (err === retryLogError) throw err;
          // A failure the adapter marked final ends the run here: every later
          // stage and iteration would meet it again.
          const stops = err instanceof NoRetryError;
          const how = stops
            ? `and stops the run after ${attemptErrors.length} retries`
            : `after ${maxRetries} retries`;
          const failureMarker = `[failure] iteration ${i} stage ${stage.name} failed ${how}: ${(err as Error).message}`;
          try {
```

**S16.** In `packages/core/src/loop.ts` (block 3 of 4 for this file), replace:

<!-- prettier-ignore -->
```ts
          }
          const msg = `${red(SYM.cross)} ${bold("iteration " + i + " stage " + stage.name + " failed")} after ${maxRetries} retries: ${(err as Error).message}`;
          process.stderr.write(msg + "\n");
```

with:

<!-- prettier-ignore -->
```ts
          }
          const msg = `${red(SYM.cross)} ${bold("iteration " + i + " stage " + stage.name + " failed")} ${how}: ${(err as Error).message}`;
          process.stderr.write(msg + "\n");
```

**S17.** In `packages/core/src/loop.ts` (block 4 of 4 for this file), replace:

<!-- prettier-ignore -->
```ts
          runFailed = true;
          break;
```

with:

<!-- prettier-ignore -->
```ts
          runFailed = true;
          if (stops) {
            completedIterations = i;
            return endRun(history, "failed");
          }
          break;
```

**S18.** In `packages/core/src/agents/codex.ts` (block 1 of 8 for this file), replace:

<!-- prettier-ignore -->
```ts
  AgentCommandContext,
  AgentDecodeResult,
  AgentStreamDecoder,
  StageMeta,
```

with:

<!-- prettier-ignore -->
```ts
  AgentCommandContext,
  AgentDecodeResult,
  AgentDiagnosis,
  AgentFailure,
  AgentStreamDecoder,
  StageMeta,
```

**S19.** In `packages/core/src/agents/codex.ts` (block 2 of 8 for this file), replace:

<!-- prettier-ignore -->
```ts
const CODEX_UPDATE_STEP = "codex update 1>&2 || true; ";

/**
 * npm can leave the volume's CLI unable to start: a release whose platform
```

with:

<!-- prettier-ignore -->
```ts
const CODEX_UPDATE_STEP = "codex update 1>&2 || true; ";

// Names the CLI a stage that did not repair it is about to exec, and what
// happened to the update, so a model refusal can say which CLI was refused.
// Read-only and cut at 10 s; prints nothing when the check fails.
const codexVersionLine = (update: string): string =>
  "if v=$(timeout -k 5 10 codex --version 2>/dev/null); then " +
  `echo "ralph: Codex CLI in volume ${CODEX_CLI_VOLUME}: $v (codex update ${update})" >&2; ` +
  "fi; ";

// RALPH_CODEX_UPDATE=0 runs the image's copy; this names it the same way.
const CODEX_IMAGE_VERSION_STEP =
  "if v=$(timeout -k 5 10 codex --version 2>/dev/null); then " +
  'echo "ralph: Codex CLI from the image (RALPH_CODEX_UPDATE=0): $v" >&2; ' +
  "fi; ";

/**
 * npm can leave the volume's CLI unable to start: a release whose platform
```

**S20.** In `packages/core/src/agents/codex.ts` (block 3 of 8 for this file), replace:

<!-- prettier-ignore -->
```ts
 * 600 s a waiting stage gives it; a stage that cannot take the lock in
 * that time touches nothing, says so in one line and runs the installed
 * CLI. The lock is released before `exec`. A stage that cannot open
 * the lock file (a directory or a file the agent cannot write in its place)
 * names it in one line and runs the plain update. An image without the
```

with:

<!-- prettier-ignore -->
```ts
 * 600 s a waiting stage gives it; a stage that cannot take the lock in
 * that time touches nothing, says so in one line and runs the installed
 * CLI. The lock is released before `exec`. A stage that execs a CLI it did
 * not repair first names it in one line with the update's outcome. A stage that cannot open
 * the lock file (a directory or a file the agent cannot write in its place)
 * names it in one line and runs the plain update. An image without the
```

**S21.** In `packages/core/src/agents/codex.ts` (block 4 of 8 for this file), replace:

<!-- prettier-ignore -->
```ts
  `echo "ralph: could not open the Codex CLI update lock file $NPM_CONFIG_PREFIX/.ralph-codex-update.lock in volume ${CODEX_CLI_VOLUME}; this stage runs codex update without the lock, check or repair" >&2; ` +
  CODEX_UPDATE_STEP +
  "else " +
  "{ if flock -w 600 9; then " +
  'rm -rf "$NPM_CONFIG_PREFIX"/lib/node_modules/@openai/.codex-*; ' +
  "prev=$(timeout -k 5 10 codex --version 2>/dev/null) || prev=; prev=${prev#codex-cli }; " +
  'if [ -n "$prev" ]; then timeout -k 10 240 codex update 1>&2 || true; fi; ' +
  "if ! v=$(timeout -k 5 10 codex --version 2>/dev/null); then " +
  'case "$prev" in [0-9]*) want=$prev ;; *) want=latest ;; esac; ' +
```

with:

<!-- prettier-ignore -->
```ts
  `echo "ralph: could not open the Codex CLI update lock file $NPM_CONFIG_PREFIX/.ralph-codex-update.lock in volume ${CODEX_CLI_VOLUME}; this stage runs codex update without the lock, check or repair" >&2; ` +
  CODEX_UPDATE_STEP +
  codexVersionLine("ran without the lock") +
  "else " +
  "{ if flock -w 600 9; then " +
  'rm -rf "$NPM_CONFIG_PREFIX"/lib/node_modules/@openai/.codex-*; ' +
  "prev=$(timeout -k 5 10 codex --version 2>/dev/null) || prev=; prev=${prev#codex-cli }; " +
  'upd="not run"; if [ -n "$prev" ]; then timeout -k 10 240 codex update 1>&2; upd="exit $?"; fi; ' +
  "if ! v=$(timeout -k 5 10 codex --version 2>/dev/null); then " +
  'case "$prev" in [0-9]*) want=$prev ;; *) want=latest ;; esac; ' +
```

**S22.** In `packages/core/src/agents/codex.ts` (block 5 of 8 for this file), replace:

<!-- prettier-ignore -->
```ts
  `echo "ralph: repaired the Codex CLI in volume ${CODEX_CLI_VOLUME}: $v" >&2; ` +
  "fi; " +
  "fi; " +
  "else " +
  `echo "ralph: could not take the Codex CLI update lock in volume ${CODEX_CLI_VOLUME} within 600 s; this stage skips the update" >&2; ` +
  "fi; " +
  '} 9>>"$NPM_CONFIG_PREFIX/.ralph-codex-update.lock"; ' +
```

with:

<!-- prettier-ignore -->
```ts
  `echo "ralph: repaired the Codex CLI in volume ${CODEX_CLI_VOLUME}: $v" >&2; ` +
  "fi; " +
  "else " +
  `echo "ralph: Codex CLI in volume ${CODEX_CLI_VOLUME}: $v (codex update $upd)" >&2; ` +
  "fi; " +
  "else " +
  `echo "ralph: could not take the Codex CLI update lock in volume ${CODEX_CLI_VOLUME} within 600 s; this stage skips the update" >&2; ` +
  codexVersionLine("skipped: the lock stayed busy") +
  "fi; " +
  '} 9>>"$NPM_CONFIG_PREFIX/.ralph-codex-update.lock"; ' +
```

**S23.** In `packages/core/src/agents/codex.ts` (block 6 of 8 for this file), replace:

<!-- prettier-ignore -->
```ts
  return (
    'mkdir -p "$CODEX_HOME"; ' +
    (codexUpdateEnabled() ? CODEX_GUARDED_UPDATE_STEP : "") +
    "for f in auth.json config.toml AGENTS.md; do " +
    `if [ -f "${CODEX_CREDS_MOUNT}/$f" ]; then cp "${CODEX_CREDS_MOUNT}/$f" "$CODEX_HOME/"; fi; ` +
```

with:

<!-- prettier-ignore -->
```ts
  return (
    'mkdir -p "$CODEX_HOME"; ' +
    (codexUpdateEnabled()
      ? CODEX_GUARDED_UPDATE_STEP
      : CODEX_IMAGE_VERSION_STEP) +
    "for f in auth.json config.toml AGENTS.md; do " +
    `if [ -f "${CODEX_CREDS_MOUNT}/$f" ]; then cp "${CODEX_CREDS_MOUNT}/$f" "$CODEX_HOME/"; fi; ` +
```

**S24.** In `packages/core/src/agents/codex.ts` (block 7 of 8 for this file), replace:

<!-- prettier-ignore -->
```ts
}

export const codexAdapter = {
  name: "codex",
```

with:

<!-- prettier-ignore -->
```ts
}

const UNREPAIRABLE = `ralph: the Codex CLI in volume ${CODEX_CLI_VOLUME} does not start`;
const REPAIRED = `ralph: repaired the Codex CLI in volume ${CODEX_CLI_VOLUME}: `;
const MISSING_DEPENDENCY = "Missing optional dependency @openai/codex-";
const PLATFORM_PACKAGE = new RegExp("@openai/codex-[a-z0-9-]+");
const REFUSED_MODEL =
  /The '([^']+)' model (?:is not supported|requires a newer version of Codex)/;

/**
 * The CLI the stage's last `ralph:` line names, and what happened to it:
 * `current` only when this attempt ran the release npm served, either an
 * update that exited 0 or a repair from `@latest`.
 */
function reportedCli(tail: readonly string[]): {
  version?: string;
  state?: string;
  current: boolean;
} {
  for (let i = tail.length - 1; i >= 0; i--) {
    const line = tail[i];
    if (!line.startsWith("ralph: ")) continue;
    const version = /codex-cli \d[^\s)]*/.exec(line)?.[0];
    if (!version) continue;
    if (line.startsWith(REPAIRED)) {
      return { version, state: "repaired from npm's latest", current: true };
    }
    if (line.includes("; rolled back to ")) {
      return {
        version,
        state: "rolled back after codex update",
        current: false,
      };
    }
    const open = line.lastIndexOf("(codex update ");
    const state =
      open >= 0 && line.endsWith(")") ? line.slice(open + 1, -1) : undefined;
    return { version, state, current: state === "codex update exit 0" };
  }
  return { current: false };
}

/** The server's refusal of a model, bare or inside Codex's JSON envelope. */
function modelRefusal(
  message: string
):
  { model?: string; text: string; status?: number; code?: string } | undefined {
  let text = message;
  let status: number | undefined;
  let code: string | undefined;
  if (message.trimStart().startsWith("{")) {
    try {
      const envelope = record(JSON.parse(message));
      const error = record(envelope?.error);
      if (typeof envelope?.status === "number") status = envelope.status;
      if (typeof error?.code === "string") code = error.code;
      if (typeof error?.message === "string") text = error.message;
    } catch {
      // Not JSON after all: read the message as it is.
    }
  }
  const named = REFUSED_MODEL.exec(text);
  if (!named && code !== "model_not_found") return undefined;
  return { model: named?.[1], text, status, code };
}

/**
 * Name the Codex failures a retry cannot change, from the attempt's own
 * output. Final means no retry and the run stops; a cause the next attempt's
 * update or another stage's repair could still change is named and retried.
 */
export function diagnoseCodexFailure(
  failure: AgentFailure
): AgentDiagnosis | undefined {
  const updates = codexUpdateEnabled();
  const tail = failure.stderrTail;
  if (failure.source === "exit") {
    const unrepairable = tail.find((line) => line.startsWith(UNREPAIRABLE));
    if (failure.exitCode === 78 && unrepairable) {
      // npm exit 0 is a release still publishing its platform package: the
      // line says to rerun in a few minutes, which the retries' waits cover.
      return {
        message: unrepairable,
        final: !unrepairable.includes("(npm exit 0:"),
      };
    }
    const missing = tail.find((line) => line.includes(MISSING_DEPENDENCY));
    if (!missing) return undefined;
    const pkg =
      PLATFORM_PACKAGE.exec(missing)?.[0] ?? "@openai/codex-<platform>";
    if (!updates) {
      return {
        message: `ralph: the image's Codex CLI does not start (Missing optional dependency ${pkg}) and RALPH_CODEX_UPDATE=0 runs it without a repair; pull a current sandbox image or rebuild a custom one`,
        final: true,
      };
    }
    // The stage execs after releasing the update lock, or never took it, so
    // another stage's update or the next attempt's repair can change this.
    return {
      message: `ralph: the Codex CLI in volume ${CODEX_CLI_VOLUME} does not start (Missing optional dependency ${pkg}); a retry may repair it, and if it does not, remove the volume when no Ralph run uses it: docker volume rm ${CODEX_CLI_VOLUME}`,
      final: false,
    };
  }
  const refusal = modelRefusal(failure.message);
  if (!refusal) return undefined;
  const cli = reportedCli(tail);
  const detail = [
    refusal.status === undefined ? "" : `HTTP ${refusal.status}`,
    refusal.code ?? "",
  ]
    .filter(Boolean)
    .join(" ");
  const said = /[.!?]$/.test(refusal.text) ? refusal.text : `${refusal.text}.`;
  const ran = cli.version ?? "a Codex CLI that did not report its version";
  const mode = updates ? "updates on" : "updates off (RALPH_CODEX_UPDATE=0)";
  return {
    message:
      `ralph: Codex refused the model${refusal.model ? ` ${refusal.model}` : ""}` +
      `${detail ? ` (${detail})` : ""}: ${said} ` +
      `This stage ran ${ran} with ${mode}${cli.state ? `, ${cli.state}` : ""}; ` +
      "the CLI may predate this model, or the account cannot use it.",
    final: !updates || cli.current,
  };
}

export const codexAdapter = {
  name: "codex",
```

**S25.** In `packages/core/src/agents/codex.ts` (block 8 of 8 for this file), replace:

<!-- prettier-ignore -->
```ts
  buildCommand: buildCodexArgs,
  createDecoder: createCodexDecoder,
} satisfies AgentAdapter;
```

with:

<!-- prettier-ignore -->
```ts
  buildCommand: buildCodexArgs,
  createDecoder: createCodexDecoder,
  diagnoseFailure: diagnoseCodexFailure,
} satisfies AgentAdapter;
```

### Per-phase verification

```bash
pnpm --filter @daonhan/ralph-core exec vitest run src/__tests__/retry.test.ts src/__tests__/runner-stream.test.ts src/__tests__/agents.test.ts src/__tests__/loop.test.ts
pnpm --filter @daonhan/ralph-core typecheck
grep -rn 'codex update 1>&2' packages/core/src/__tests__/agents.test.ts
```

### Acceptance criteria

- [ ] After the test edits and before the source edits, on Linux, the vitest command above is red in all four files: `retry.test.ts` 1 of 7 fails (the new `NoRetryError` case); `runner-stream.test.ts` 4 of 18 (the four cases under `with a failure diagnosis`); `agents.test.ts` 30 of 97 (the five setup-script literal cases (`builds isolated default args` and four siblings), `skips the update step and mounts no volume`, the five bash cases that now assert a version line, the new update-off bash case and all 18 cases under `Codex failure diagnosis`); `loop.test.ts` 2 of 76 (the two `stops the run` cases). Off Linux the 19 bash cases are skipped, so `agents.test.ts` reports fewer failures there.
- [ ] After the source edits it is green: 7, 18, 97 and 76 tests, 198 in all. Typecheck passes.
- [ ] `grep -c 'NoRetryError'` prints 2 for each of `packages/core/src/retry.ts`, `packages/core/src/runner.ts` and `packages/core/src/loop.ts`.
- [ ] `grep -c 'diagnoseFailure' packages/core/src/runner.ts` prints 3.
- [ ] `grep -c 'codex update 1>&2 || true' packages/core/src/agents/codex.ts` prints 1 (2 on `main`): only `CODEX_UPDATE_STEP` keeps it. The same grep on `packages/core/src/__tests__/agents.test.ts` prints 2 (3 on `main`), and the last command above lists lines that all belong to the setup-script literal pin. No regex-escaped copy of the edited fragment exists in the tests.
- [ ] `grep -cE '"(codex|claude)"'` prints the same count before and after for `packages/core/src/loop.ts` (3), `packages/core/src/runner.ts` (1) and `packages/core/src/render.ts` (0): no agent-name branch was added.
- [ ] `grep -c 'await' packages/core/src/loop.ts` prints 3, as on `main`.
- [ ] `git diff --stat` for the phase names only the six source files and the four test files above.
- [ ] Commit subject: `fix(core): stop a run on a Codex failure no retry can fix`.

---

## Phase B: docs

**User stories:** 9. **Issue:** #189. **Blocked by** #188.

### What to build

Delegate this docs pass to a sub-agent and review its diff for accuracy against Phase A's code, scope and links before committing. Each item says what the page must state, not the words. Keep every page's existing style and wrap width. Name no consumer repository and no host path.

1. `README.md`, the options-table row for `--max-retries <N>` (`Per-stage retry budget on transient failures.`): add that a failure the agent adapter marks final is not retried and ends the run.
2. `README.md`, the overnight paragraph that starts `This forks into the background`: after `retries transient stage failures up to 3×`, say that a failure Ralph knows no retry can fix ends the run at once instead.
3. `README.md`, the exit-code table row `1` (`The last iteration's stage failed after its retries, or an unexpected error`): add a stage that failed with a cause no retry can fix.
4. `README.md`, the troubleshooting bullet ``**`docker  …` Codex update chatter before every Codex stage**``: name the line `ralph: Codex CLI in volume ralph-codex-cli: codex-cli <version> (codex update <outcome>)` that a stage prints before running the CLI, where the outcome is `exit <n>`, `not run`, `skipped: the lock stayed busy` or `ran without the lock`, and the line `ralph: Codex CLI from the image (RALPH_CODEX_UPDATE=0): codex-cli <version>` with updates off. The plain path for images without `NPM_CONFIG_PREFIX`, `flock` or a `timeout` that takes `-k` prints no version line.
5. `README.md`, the troubleshooting bullet that starts ``**`Missing optional dependency @openai/codex-linux-x64` ``: say that an exit 78 after a non-zero npm exit or the 240 s cut now ends the run at its first attempt, while `npm exit 0` is retried with the usual backoff. With `RALPH_CODEX_UPDATE=0` a missing dependency ends the run with `ralph: the image's Codex CLI does not start …`; the fix is to pull a current image or rebuild a custom one. With updates on it is named and retried.
6. `README.md`, the troubleshooting bullet that starts ``**`API Error: 400 Claude Code <version> does not support this model``: say that Codex also refuses a model with `The '<model>' model is not supported when using Codex with a ChatGPT account` (HTTP 400 `model_not_found`), which can also mean the account cannot use the model. A Codex stage names the refusal in one `ralph: Codex refused the model …` line with the CLI version and update mode, and the run ends there when updates are off, when that stage's `codex update` exited 0 or when it repaired the CLI; otherwise the stage is retried, because the next update may bring a newer CLI. Claude's 400 is retried as before.
7. `docs/ARCHITECTURE.md`, the paragraph that starts `**Failure handling within an iteration:**`: a stage whose error is a `NoRetryError` is not retried, its marker reads `failed and stops the run after <k> retries`, and the run ends `failed` with no later stage or iteration. The closing sentence `A stage failure does **not** abort the whole run.` becomes true only for the other failures, so qualify it.
8. `docs/ARCHITECTURE.md`, the section `### Retries`: `withRetries` rethrows a `NoRetryError` at once, with no `onAttempt` call and no wait.
9. `docs/ARCHITECTURE.md`, the module table: the `retry.ts` row lists `NoRetryError`; the `agents/types.ts` row names the optional `diagnoseFailure` with `AgentFailure` and `AgentDiagnosis`; the `agents/codex.ts` row names the failure diagnosis and the version line.
10. `docs/ARCHITECTURE.md`, the sentence `On non-zero exit, `streamDocker` rejects with the last ~40 stderr lines.`: on a decoder failure or a non-zero exit, the adapter's diagnosis, when it gives one, is the first line of the error and the raw message follows; a final diagnosis rejects with `NoRetryError`; a hook that throws counts as no diagnosis.
11. `docs/ARCHITECTURE.md`, the paragraph that starts `Codex works the same way, for a sharper reason`: the version line each stage prints, and that a model refusal is named with that version and ends the run only on the proof listed in item 6.
12. `docs/ARCHITECTURE.md`, the exit-code table row `1` (`failed`: the last iteration's stage exhausted its retries): add a stage whose failure the adapter marked final.
13. `CONTRIBUTING.md`, the section `## Adding a coding-agent provider`: an adapter may implement `diagnoseFailure` to name a failure's cause and mark it final; `runLoop` still never branches on the provider.

Leave these alone: `CONTEXT.md`, `SECURITY.md` (no change in what runs or what it trusts), the `--print-config` text, every CHANGELOG and every historical PRD and plan.

### Per-phase verification

```bash
grep -cF 'NoRetryError' docs/ARCHITECTURE.md
grep -cF 'diagnoseFailure' docs/ARCHITECTURE.md CONTRIBUTING.md
grep -cF 'stops the run' docs/ARCHITECTURE.md
grep -cF 'Codex refused the model' README.md
grep -cF 'Codex CLI from the image' README.md
grep -cF 'model_not_found' README.md
grep -cF 'failure does **not** abort the whole run.' docs/ARCHITECTURE.md
grep -cF "The last iteration's stage failed after its retries, or an unexpected error" README.md
npx prettier --check README.md docs/ARCHITECTURE.md CONTRIBUTING.md
```

### Acceptance criteria

- [ ] The first six greps each print at least 1 (`diagnoseFailure` at least 1 in each file). Each prints 0 on `main` at 598c0f9.
- [ ] The seventh and eighth greps print 0. Each prints 1 on `main` at 598c0f9.
- [ ] Prettier check is clean.
- [ ] `git diff --stat` for the phase names only `README.md`, `docs/ARCHITECTURE.md` and `CONTRIBUTING.md`.
- [ ] Commit subject: `docs: describe final stage failures and the Codex version line`.

---

## REVIEW-owned checks

BUILD does not run these, and no issue body carries them.

- Whole gate on the host: `git diff --check`, `pnpm -r typecheck`, `pnpm -r build`, `pnpm -r test`, `pnpm test`. On Windows the bash suite is skipped, so the Linux CI run is its gate, or a Linux container run of `agents.test.ts`.
- The strip battery recorded in the PRD's property census, rerun on the built branch: each of its 16 single-term strips must turn a named case red.
- Live proof, with `RALPH_CODEX_UPDATE=0` set explicitly so that no Codex volume is mounted: in a throwaway git repository, run the built `ralph-afk` with `--agent codex --model gpt-6.2-sol --iterations 2`. Expect exit 1, one stage container, a history footer `1/2 iterations · failed`, and a failed entry whose body starts `ralph: Codex refused the model gpt-6.2-sol (HTTP 400 model_not_found)` and names `codex-cli 0.156.1 with updates off`. Never mount `ralph-codex-cli`. Exit 78, the missing-dependency rule and the guarded version line are proven by the unit and Linux bash suites only.
- No Ralph Codex stage runs on this host for this slice other than that update-off proof.

## BUILD notes (recurring sandbox blockers)

- The sandbox has no docker CLI. Every docker check is REVIEW's.
- Core tests outside the four files carry known sandbox-only failures (git identity, the CRLF skill-name case). They are not this slice's, and the phases do not run those files.
- The bind-mounted checkout shows many unrelated files modified (CRLF on the mount). Stage this phase's files by explicit path, never `-a`.
- The pre-commit hook needs `prek`, which the sandbox lacks. Run its steps by hand (`pnpm exec prettier --check <the phase's files>`, `pnpm typecheck`), then commit with `-c core.hooksPath=/dev/null`.

## Rollback

Revert the merge. No run log, history format or volume changes. With the revert, every failure is retried as before.
