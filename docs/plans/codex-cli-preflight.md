# Plan: check the agent's CLI in the sandbox before a run, and pin a current Codex

> Slice ID: `codex-cli-preflight` · Slice 193 ([issue #193](https://github.com/daonhan/ralph/issues/193), [issue #194](https://github.com/daonhan/ralph/issues/194), [issue #195](https://github.com/daonhan/ralph/issues/195)).

**Goal:** `--check-agent` starts the selected agent's CLI once in the sandbox, with a stage's image, credential mounts, environment, volumes and setup step, then `--version` instead of a turn, and says in one line, with an exit status, whether it starts. The image pins Codex 0.177.3, and the docs say what the pin does.

**Spec:** [PRD](../prd/codex-cli-preflight.md).

**Base:** `main` at 14a22c1.

## Architectural decisions

- `AgentAdapter.checkCommand()` is required. Each adapter builds its stage argv and its check argv from one launcher function, so the two cannot drift.
- `checkAgentCli` in `runner.ts` reuses `resolveAgentRuntimeArgs` and `resolveAgentVolumeArgs`, the helpers `runStage` uses, and adds nothing a run adds: no workspace, skills, docker socket, `node_modules` volumes, git identity or `ralph.run` label.
- `ensureImage`'s async form takes `EnsureImageOptions`. `output: "stderr"` sends pull and build progress to the host's stderr; a run passes only its signal and keeps `inherit`. `ensureImageSync` is unchanged.
- `run-bin.ts` handles `--check-agent` after `--print-config` and before positional validation and the detach fork. Every new `await` is inside that branch, so the run path is unchanged.
- The pin bump is its own `fix(sandbox):` commit with the record set of `d33c6d9`.

## Invariants

- Provider differences stay in `packages/core/src/agents/`. No agent-name branch in `loop.ts`, `runner.ts` or `render.ts`.
- No new `await` in `loop.ts` before the first `runStage`. The tests count microtask turns.
- Commit identity is harness-owned. Never set `user.*` or pass `--author`.
- No consumer repository name and no host path from the owner's evidence appears in code, docs or commits.
- Historical records stay untouched: other PRDs and plans, `docs/superpowers`, `docs/reviews`, CHANGELOGs.
- Release-please owns versions: no package version or manifest edit.
- Never run a Ralph Codex stage, and never touch the Docker volume `ralph-codex-cli` or `ralph-codex-cli-repro-20261212`. The sandbox has no docker CLI anyway.

---

## Phase A: the agent check

**User stories:** 1-8. **Issue:** #193.

### What to build

The tests come first. Apply the test edits and create the new test file, run the three files and see them red. Then apply the source edits and see them green. Each block below was cut by script from the edit that ran at plan time. Apply them unchanged and in order: each "replace" text occurs exactly once in its file at the moment it is applied, starting from `main` at 14a22c1. Ralph's reviewer still commits a `fix(review):` for a defect it confirms in dictated code, with the failing case first, rather than leaving it for REVIEW because the text was dictated.

#### Test edits

Run the three test files after the last test edit and see them red.

**T1.** In `packages/core/src/__tests__/run-bin.test.ts` (block 1 of 3 for this file), replace:

<!-- prettier-ignore -->
```ts
import { afterEach, describe, expect, it, vi } from "vitest";

const runLoopMock = vi.hoisted(() => vi.fn());

vi.mock("../loop.js", () => ({
  runLoop: runLoopMock,
}));
```

with:

<!-- prettier-ignore -->
```ts
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runLoopMock = vi.hoisted(() => vi.fn());
const checkAgentCliMock = vi.hoisted(() => vi.fn());

vi.mock("../loop.js", () => ({
  runLoop: runLoopMock,
}));

vi.mock("../runner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runner.js")>()),
  checkAgentCli: checkAgentCliMock,
}));
```

**T2.** In `packages/core/src/__tests__/run-bin.test.ts` (block 2 of 3 for this file), replace:

<!-- prettier-ignore -->
```ts
afterEach(() => {
  runLoopMock.mockReset();
```

with:

<!-- prettier-ignore -->
```ts
afterEach(() => {
  runLoopMock.mockReset();
  checkAgentCliMock.mockReset();
```

**T3.** In `packages/core/src/__tests__/run-bin.test.ts` (block 3 of 3 for this file), replace:

<!-- prettier-ignore -->
```ts
  it("rejects Codex user config with Claude", async () => {
    await expect(
      runBin(["--codex-user-config", "plan.md", "1"], config(true))
    ).rejects.toThrow(
      "--codex-user-config requires Codex; select it with --agent codex or RALPH_AGENT=codex"
    );
    expect(runLoopMock).not.toHaveBeenCalled();
  });
});
```

with:

<!-- prettier-ignore -->
```ts
  it("rejects Codex user config with Claude", async () => {
    await expect(
      runBin(["--codex-user-config", "plan.md", "1"], config(true))
    ).rejects.toThrow(
      "--codex-user-config requires Codex; select it with --agent codex or RALPH_AGENT=codex"
    );
    expect(runLoopMock).not.toHaveBeenCalled();
  });
});

describe("runBin --check-agent", () => {
  let stdout: ReturnType<typeof vi.spyOn>;
  let stderr: ReturnType<typeof vi.spyOn>;
  const written = (spy: ReturnType<typeof vi.spyOn>): string =>
    spy.mock.calls.map((call) => String(call[0])).join("");

  beforeEach(() => {
    stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["starts", 0],
    ["fails", 1],
    ["unavailable", 69],
  ])(
    "maps a check that %s to exit code %s and runs no loop",
    async (status, code) => {
      checkAgentCliMock.mockResolvedValue({ status, detail: "detail" });
      await runBin(["--agent", "codex", "--check-agent"], config(false));
      expect(process.exitCode).toBe(code);
      expect(checkAgentCliMock).toHaveBeenCalledWith(
        "codex",
        expect.any(String),
        expect.any(AbortSignal)
      );
      expect(runLoopMock).not.toHaveBeenCalled();
    }
  );

  it("prints one stdout line that names the model it did not probe", async () => {
    checkAgentCliMock.mockResolvedValue({
      status: "starts",
      detail: "codex-cli 0.177.3",
    });
    await runBin(
      ["--agent", "codex", "--model", "gpt-6.2-sol", "--check-agent"],
      config(true)
    );
    expect(written(stdout)).toMatch(
      /^\[ralph-afk\] codex CLI starts in the sandbox: codex-cli 0\.177\.3; model gpt-6\.2-sol.* not probed\n$/
    );
    expect(written(stderr)).toBe("");
  });

  it("names the cause on stderr when the CLI does not start or was not checked", async () => {
    checkAgentCliMock
      .mockResolvedValueOnce({ status: "fails", detail: "cause one" })
      .mockResolvedValueOnce({ status: "unavailable", detail: "cause two" });
    await runBin(["--check-agent"], config(false));
    await runBin(["--check-agent"], config(false));
    expect(written(stderr)).toBe(
      "[ralph-ghafk] claude CLI does not start in the sandbox: cause one\n" +
        "[ralph-ghafk] could not check the claude CLI: cause two\n"
    );
    expect(written(stdout)).toBe("");
  });

  it("refuses positionals and an invalid effort with exit 64, before docker", async () => {
    await runBin(["2", "--check-agent"], config(false));
    expect(process.exitCode).toBe(64);
    process.exitCode = undefined;
    await runBin(["--check-agent", "--effort", "bogus"], config(false));
    expect(process.exitCode).toBe(64);
    expect(checkAgentCliMock).not.toHaveBeenCalled();
    expect(runLoopMock).not.toHaveBeenCalled();
  });

  it("lets --print-config win", async () => {
    await runBin(["--print-config", "--check-agent"], config(false));
    expect(checkAgentCliMock).not.toHaveBeenCalled();
    expect(written(stdout)).toContain("resolved config");
  });

  it("aborts the check on SIGINT, exits 130 and removes its handlers", async () => {
    const before = process.listenerCount("SIGINT");
    checkAgentCliMock.mockImplementation(
      async (_agent: string, _dir: string, signal: AbortSignal) => {
        const listeners = process.listeners("SIGINT");
        const onSignal = listeners[listeners.length - 1] as (
          signal: NodeJS.Signals
        ) => void;
        onSignal("SIGINT");
        expect(signal.aborted).toBe(true);
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      }
    );
    await runBin(["--check-agent"], config(false));
    expect(process.exitCode).toBe(130);
    expect(process.listenerCount("SIGINT")).toBe(before);
    expect(written(stdout) + written(stderr)).toBe("");
  });
});
```

**T4.** In `packages/core/src/__tests__/cli-help.test.ts` (block 1 of 2 for this file), replace:

<!-- prettier-ignore -->
```ts
  it("rejects a missing agent value", () => {
```

with:

<!-- prettier-ignore -->
```ts
  it("parses --check-agent and keeps other arguments as positionals", () => {
    expect(parseFlags(["--check-agent", "2"])).toMatchObject({
      checkAgent: true,
      rest: ["2"],
    });
    expect(parseFlags(["2"])).toMatchObject({ checkAgent: false });
  });

  it("rejects a missing agent value", () => {
```

**T5.** In `packages/core/src/__tests__/cli-help.test.ts` (block 2 of 2 for this file), replace:

<!-- prettier-ignore -->
```ts
  expect(output).toContain("--agent <claude|codex>");
  expect(output).toContain("--codex-user-config");
```

with:

<!-- prettier-ignore -->
```ts
  expect(output).toContain("--agent <claude|codex>");
  expect(output).toContain("--check-agent [--agent <claude|codex>]");
  expect(output).toContain("exit 0 does not mean the model is served");
  expect(output).toContain("--codex-user-config");
```

**T6.** Create `packages/core/src/__tests__/agent-check.test.ts` with:

<!-- prettier-ignore -->
```ts
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const childProcessMocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  spawnSync: vi.fn(),
}));

vi.mock("node:child_process", async () => {
  const actual =
    await vi.importActual<typeof import("node:child_process")>(
      "node:child_process"
    );
  return {
    ...actual,
    spawn: childProcessMocks.spawn,
    spawnSync: childProcessMocks.spawnSync,
  };
});

import { getAgentAdapter } from "../agents/index.js";
import { IMAGE_REF, checkAgentCli, ensureImage } from "../runner.js";

const spawnMock = childProcessMocks.spawn;

type FakeChild = EventEmitter & {
  stdout: PassThrough;
  stderr: PassThrough;
  kill: ReturnType<typeof vi.fn>;
  unref: ReturnType<typeof vi.fn>;
};

type Script =
  | { code: number | null; stdout?: string; stderr?: string; error?: Error }
  | "hang";

/**
 * Answer each docker call by its first argument (`image`, `pull`, `build`,
 * `run`, `rm`); an unlisted call exits 0. Returns the children in spawn order.
 */
function scriptDocker(scripts: Record<string, Script>): FakeChild[] {
  const children: FakeChild[] = [];
  spawnMock.mockImplementation((_command: string, args: string[]) => {
    const child: FakeChild = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => true),
      unref: vi.fn(),
    });
    children.push(child);
    const script = scripts[args[0]] ?? { code: 0 };
    if (script !== "hang") {
      setImmediate(() => {
        if (script.error) {
          child.emit("error", script.error);
          return;
        }
        if (script.stdout) child.stdout.write(script.stdout);
        if (script.stderr) child.stderr.write(script.stderr);
        setImmediate(() => child.emit("close", script.code));
      });
    }
    return child;
  });
  return children;
}

function dockerCall(verb: string): unknown[] | undefined {
  return spawnMock.mock.calls.find((call) => (call[1] as string[])[0] === verb);
}

const ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "GH_CONFIG_DIR",
  "RALPH_CODEX_UPDATE",
  "RALPH_CLAUDE_UPDATE",
] as const;
let saved: Record<string, string | undefined>;
let home: string;
const signal = new AbortController().signal;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  home = mkdtempSync(join(tmpdir(), "ralph-check-"));
  mkdirSync(join(home, ".codex"));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.GH_CONFIG_DIR = join(home, "no-gh-config");
  delete process.env.RALPH_CODEX_UPDATE;
  delete process.env.RALPH_CLAUDE_UPDATE;
  spawnMock.mockReset();
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(home, { recursive: true, force: true });
});

describe("the agent check command", () => {
  const context = {
    stage: {
      name: "implementer",
      template: "afk.md",
      permissionMode: "bypassPermissions",
    },
    promptInstruction: "prompt",
    rawModel: undefined,
    rawEffort: undefined,
    codexUserConfig: false,
    home: "",
  };

  it.each([
    ["codex", "RALPH_CODEX_UPDATE", undefined, 4],
    ["codex", "RALPH_CODEX_UPDATE", "0", 4],
    ["claude", "RALPH_CLAUDE_UPDATE", undefined, 4],
    ["claude", "RALPH_CLAUDE_UPDATE", "0", 1],
  ] as const)(
    "starts %s the way its stage does (%s=%s)",
    (agent, key, value, launcher) => {
      if (value !== undefined) process.env[key] = value;
      const adapter = getAgentAdapter(agent);
      const command = adapter.checkCommand();
      expect(command).toEqual([
        ...adapter.buildCommand(context).slice(0, launcher),
        "--version",
      ]);
      expect(command[launcher - 1]).toBe(agent);
    }
  );
});

describe("checkAgentCli", () => {
  it("runs the check command with the agent's mounts and nothing a run adds", async () => {
    scriptDocker({ run: { code: 0, stdout: "codex-cli 0.177.3\n" } });
    await checkAgentCli("codex", undefined, signal);
    expect(dockerCall("run")?.[1]).toEqual([
      "run",
      "--rm",
      "--name",
      expect.stringMatching(/^ralph-check-\d+-\d+$/),
      "-v",
      `${join(home, ".codex")}:/mnt/codex-creds:ro`,
      "-e",
      "CODEX_HOME=/home/agent/.codex",
      "--mount",
      "type=volume,source=ralph-codex-cli,target=/home/agent/.npm-global,volume-label=ralph.kind=codex-cli",
      IMAGE_REF,
      ...getAgentAdapter("codex").checkCommand(),
    ]);
  });

  it("sends pull and build progress to stderr, keeping stdout for the result", async () => {
    const context = join(home, "ctx");
    mkdirSync(join(context, "templates"), { recursive: true });
    writeFileSync(join(context, "templates", "Dockerfile"), "FROM scratch\n");
    scriptDocker({
      image: { code: 1 },
      pull: { code: 1 },
      run: { code: 0, stdout: "codex-cli 0.177.3\n" },
    });
    await checkAgentCli("codex", context, signal);
    expect(dockerCall("pull")?.[2]).toEqual({ stdio: ["ignore", 2, 2] });
    expect(dockerCall("build")?.[2]).toEqual({ stdio: ["ignore", 2, 2] });
  });

  it("leaves a run's pull progress on the inherited stdout", async () => {
    scriptDocker({ image: { code: 1 } });
    await ensureImage(undefined, { signal });
    expect(dockerCall("pull")?.[2]).toEqual({ stdio: "inherit" });
  });

  it("reports the version and the setup step's last ralph line", async () => {
    scriptDocker({
      run: {
        code: 0,
        stdout: "codex-cli 0.177.3\n",
        stderr:
          "npm notice\nralph: Codex CLI in volume ralph-codex-cli: codex-cli 0.177.3 (codex update exit 0)\n",
      },
    });
    await expect(checkAgentCli("codex", undefined, signal)).resolves.toEqual({
      status: "starts",
      detail:
        "codex-cli 0.177.3; setup: Codex CLI in volume ralph-codex-cli: codex-cli 0.177.3 (codex update exit 0)",
    });
    const forwarded = vi
      .mocked(process.stderr.write)
      .mock.calls.map((call) => String(call[0]))
      .join("");
    expect(forwarded).toContain("npm notice");
  });

  it("reports the version alone when the setup step prints no ralph line", async () => {
    scriptDocker({
      run: {
        code: 0,
        stdout: "2.1.300 (Claude Code)\n",
        stderr: "Current version: 2.1.300\n",
      },
    });
    await expect(checkAgentCli("claude", undefined, signal)).resolves.toEqual({
      status: "starts",
      detail: "2.1.300 (Claude Code)",
    });
  });

  it("names a CLI that does not start with the adapter's diagnosis", async () => {
    const stderr =
      "ralph: the Codex CLI in volume ralph-codex-cli does not start after npm install -g @openai/codex@0.177.3 (npm exit 1); remove the volume\n";
    scriptDocker({ run: { code: 78, stderr } });
    const diagnosis = getAgentAdapter("codex").diagnoseFailure?.({
      source: "exit",
      exitCode: 78,
      message: "docker run exited with 78",
      stderrTail: [stderr.trim()],
    });
    expect(diagnosis?.message).toBeTruthy();
    await expect(checkAgentCli("codex", undefined, signal)).resolves.toEqual({
      status: "fails",
      detail: diagnosis?.message,
    });
  });

  it("names the exit and the last stderr line when the adapter has no diagnosis", async () => {
    scriptDocker({ run: { code: 1, stderr: "first\nError: boom\n" } });
    await expect(checkAgentCli("claude", undefined, signal)).resolves.toEqual({
      status: "fails",
      detail: "docker run exited with 1: Error: boom",
    });
  });

  it("reports docker's own exit 125 as a check that could not run", async () => {
    scriptDocker({
      run: {
        code: 125,
        stderr: "docker: Error response from daemon: invalid mount config\n",
      },
    });
    await expect(checkAgentCli("codex", undefined, signal)).resolves.toEqual({
      status: "unavailable",
      detail:
        "docker run exited with 125: docker: Error response from daemon: invalid mount config",
    });
  });

  it("reports an image it cannot get, and starts no container", async () => {
    scriptDocker({ image: { code: 1 }, pull: { code: 1 } });
    await expect(checkAgentCli("codex", undefined, signal)).resolves.toEqual({
      status: "unavailable",
      detail: expect.stringContaining("docker pull failed"),
    });
    expect(dockerCall("run")).toBeUndefined();
  });

  it("reports a docker CLI it cannot spawn", async () => {
    scriptDocker({
      run: { code: null, error: new Error("spawn docker ENOENT") },
    });
    await expect(checkAgentCli("codex", undefined, signal)).resolves.toEqual({
      status: "unavailable",
      detail: "docker: spawn docker ENOENT",
    });
  });

  it("kills the client and removes the container when aborted", async () => {
    const children = scriptDocker({ run: "hang" });
    const abort = new AbortController();
    const check = checkAgentCli("codex", undefined, abort.signal);
    await vi.waitFor(() => expect(dockerCall("run")).toBeDefined());
    abort.abort();
    await expect(check).rejects.toMatchObject({ name: "AbortError" });
    const runIndex = spawnMock.mock.calls.findIndex(
      (call) => (call[1] as string[])[0] === "run"
    );
    const name = (spawnMock.mock.calls[runIndex][1] as string[])[3];
    expect(children[runIndex].kill).toHaveBeenCalled();
    expect(dockerCall("rm")?.[1]).toEqual(["rm", "-f", name]);
  });
});
```

#### Source edits

Apply these in order, then run the three test files and see them green.

**S1.** In `packages/core/src/agents/types.ts` (block 1 of 1 for this file), replace:

<!-- prettier-ignore -->
```ts
  buildCommand(context: AgentCommandContext): string[];
  createDecoder(): AgentStreamDecoder;
```

with:

<!-- prettier-ignore -->
```ts
  buildCommand(context: AgentCommandContext): string[];
  /**
   * What `--check-agent` runs after the image: the setup step a stage's
   * command starts with, then the CLI's `--version` instead of a turn.
   */
  checkCommand(): string[];
  createDecoder(): AgentStreamDecoder;
```

**S2.** In `packages/core/src/agents/codex.ts` (block 1 of 2 for this file), replace:

<!-- prettier-ignore -->
```ts
export function buildCodexArgs(context: AgentCommandContext): string[] {
  const args = [
    "bash",
    "-c",
    codexSetupScript(),
    "codex",
    "exec",
```

with:

<!-- prettier-ignore -->
```ts
/** The setup step and the CLI: how a stage's argv and the check's begin. */
function codexLauncher(): string[] {
  return ["bash", "-c", codexSetupScript(), "codex"];
}

export function buildCodexArgs(context: AgentCommandContext): string[] {
  const args = [
    ...codexLauncher(),
    "exec",
```

**S3.** In `packages/core/src/agents/codex.ts` (block 2 of 2 for this file), replace:

<!-- prettier-ignore -->
```ts
  buildCommand: buildCodexArgs,
  createDecoder: createCodexDecoder,
```

with:

<!-- prettier-ignore -->
```ts
  buildCommand: buildCodexArgs,
  checkCommand: () => [...codexLauncher(), "--version"],
  createDecoder: createCodexDecoder,
```

**S4.** In `packages/core/src/agents/claude.ts` (block 1 of 3 for this file), replace:

<!-- prettier-ignore -->
```ts
const CLAUDE_UPDATE_SCRIPT = 'claude update 1>&2 || true; exec "$0" "$@"';
```

with:

<!-- prettier-ignore -->
```ts
const CLAUDE_UPDATE_SCRIPT = 'claude update 1>&2 || true; exec "$0" "$@"';

/** The update step and the CLI: how a stage's argv and the check's begin. */
function claudeLauncher(): string[] {
  return claudeUpdateEnabled()
    ? ["bash", "-c", CLAUDE_UPDATE_SCRIPT, "claude"]
    : ["claude"];
}
```

**S5.** In `packages/core/src/agents/claude.ts` (block 2 of 3 for this file), replace:

<!-- prettier-ignore -->
```ts
  const args = claudeUpdateEnabled()
    ? ["bash", "-c", CLAUDE_UPDATE_SCRIPT, "claude"]
    : ["claude"];
  // `--add-dir
```

with:

<!-- prettier-ignore -->
```ts
  const args = claudeLauncher();
  // `--add-dir
```

**S6.** In `packages/core/src/agents/claude.ts` (block 3 of 3 for this file), replace:

<!-- prettier-ignore -->
```ts
  buildCommand: buildFromContext,
  createDecoder: createClaudeDecoder,
```

with:

<!-- prettier-ignore -->
```ts
  buildCommand: buildFromContext,
  checkCommand: () => [...claudeLauncher(), "--version"],
  createDecoder: createClaudeDecoder,
```

**S7.** In `packages/core/src/runner.ts` (block 1 of 7 for this file), replace:

<!-- prettier-ignore -->
```ts
import { spawn, spawnSync } from "node:child_process";
```

with:

<!-- prettier-ignore -->
```ts
import { spawn, spawnSync, type StdioOptions } from "node:child_process";
```

**S8.** In `packages/core/src/runner.ts` (block 2 of 7 for this file), replace:

<!-- prettier-ignore -->
```ts
type DockerCommandOptions = {
  signal?: AbortSignal;
  stdio: "ignore" | "inherit";
};
```

with:

<!-- prettier-ignore -->
```ts
type DockerCommandOptions = {
  signal?: AbortSignal;
  stdio: StdioOptions;
};

/** `ensureImage`'s options. A run passes only its abort signal. */
export type EnsureImageOptions = {
  signal?: AbortSignal;
  /**
   * Where `docker pull` and `docker build` write their progress. `"stderr"`
   * keeps stdout free for a caller that prints its own result there.
   */
  output?: "inherit" | "stderr";
};
```

**S9.** In `packages/core/src/runner.ts` (block 3 of 7 for this file), replace:

<!-- prettier-ignore -->
```ts
async function ensureImageAsync(
  buildContext: string | undefined,
  options: RunStageOptions
): Promise<void> {
```

with:

<!-- prettier-ignore -->
```ts
async function ensureImageAsync(
  buildContext: string | undefined,
  options: EnsureImageOptions
): Promise<void> {
  const progress: StdioOptions =
    options.output === "stderr" ? ["ignore", 2, 2] : "inherit";
```

**S10.** In `packages/core/src/runner.ts` (block 4 of 7 for this file), replace:

<!-- prettier-ignore -->
```ts
  const pullStatus = await runDockerCommand(["pull", IMAGE_REF], {
    stdio: "inherit",
```

with:

<!-- prettier-ignore -->
```ts
  const pullStatus = await runDockerCommand(["pull", IMAGE_REF], {
    stdio: progress,
```

**S11.** In `packages/core/src/runner.ts` (block 5 of 7 for this file), replace:

<!-- prettier-ignore -->
```ts
    ["build", "-t", IMAGE_REF, "-f", dockerfile, buildContext as string],
    {
      stdio: "inherit",
```

with:

<!-- prettier-ignore -->
```ts
    ["build", "-t", IMAGE_REF, "-f", dockerfile, buildContext as string],
    {
      stdio: progress,
```

**S12.** In `packages/core/src/runner.ts` (block 6 of 7 for this file), replace:

<!-- prettier-ignore -->
```ts
export function ensureImage(
  buildContext: string | undefined,
  options: RunStageOptions
): Promise<void>;
export function ensureImage(
  buildContext?: string,
  options?: RunStageOptions
): void | Promise<void> {
```

with:

<!-- prettier-ignore -->
```ts
export function ensureImage(
  buildContext: string | undefined,
  options: EnsureImageOptions
): Promise<void>;
export function ensureImage(
  buildContext?: string,
  options?: EnsureImageOptions
): void | Promise<void> {
```

**S13.** In `packages/core/src/runner.ts` (block 7 of 7 for this file), replace:

<!-- prettier-ignore -->
```ts
export async function runStage(
  stage: Stage,
```

with:

<!-- prettier-ignore -->
```ts
/** What `--check-agent` found. `detail` is one line. */
export type AgentCheck = {
  /**
   * `starts`: the CLI printed its version after the stage's setup step.
   * `fails`: the container ran and exited non-zero. `unavailable`: Ralph got
   * no image or could not start the container, so nothing was checked.
   */
  status: "starts" | "fails" | "unavailable";
  detail: string;
};

/**
 * Start the agent's CLI once in the sandbox the way a stage starts it: same
 * image, credential mounts, environment, volumes and setup step, then
 * `--version` instead of a turn. No workspace, skills, docker.sock or
 * `ralph.run` label: a check is not a run. With updates on, the setup step
 * updates and repairs the shared volume as a stage does. Rejects with an
 * AbortError when `signal` aborts, after removing the container.
 */
export async function checkAgentCli(
  agentName: AgentName,
  buildContext: string | undefined,
  signal: AbortSignal
): Promise<AgentCheck> {
  try {
    await ensureImage(buildContext, { signal, output: "stderr" });
  } catch (err) {
    if (signal.aborted) throw err;
    return {
      status: "unavailable",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
  const adapter = getAgentAdapter(agentName);
  const name = `ralph-check-${process.pid}-${Date.now()}`;
  const args = [
    "run",
    "--rm",
    "--name",
    name,
    ...resolveAgentRuntimeArgs(adapter, resolveHostHome()),
    ...resolveAgentVolumeArgs(adapter),
    IMAGE_REF,
    ...adapter.checkCommand(),
  ];
  const run = await new Promise<{
    code: number | null;
    error?: Error;
    stdout: string;
    stderr: string;
  }>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
    const onAbort = (): void => {
      child.kill();
      removeContainer(name);
      reject(abortError());
    };
    const done = (code: number | null, error?: Error): void => {
      signal.removeEventListener("abort", onAbort);
      resolve({ code, error, stdout, stderr });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      process.stderr.write(chunk);
    });
    child.on("error", (err) => done(null, err));
    child.on("close", (code) => done(code));
  });
  const lines = (text: string): string[] =>
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  const stderrLines = lines(run.stderr);
  const lastStderr = stderrLines[stderrLines.length - 1];
  if (run.error) {
    return { status: "unavailable", detail: `docker: ${run.error.message}` };
  }
  if (run.code === 0) {
    const version = lines(run.stdout).pop() ?? "no version printed";
    const setup = stderrLines
      .filter((line) => line.startsWith("ralph: "))
      .pop()
      ?.slice("ralph: ".length);
    return {
      status: "starts",
      detail: setup ? `${version}; setup: ${setup}` : version,
    };
  }
  const exited = `docker run exited with ${run.code}`;
  const raw = lastStderr ? `${exited}: ${lastStderr}` : exited;
  // 125 is docker's own failure (daemon, mount, image): the CLI never ran.
  if (run.code === 125) return { status: "unavailable", detail: raw };
  let diagnosis: AgentDiagnosis | undefined;
  try {
    diagnosis = adapter.diagnoseFailure?.({
      source: "exit",
      exitCode: run.code,
      message: exited,
      stderrTail: stderrLines.slice(-STDERR_TAIL_LINES),
    });
  } catch {
    diagnosis = undefined;
  }
  return { status: "fails", detail: diagnosis?.message ?? raw };
}

export async function runStage(
  stage: Stage,
```

**S14.** In `packages/core/src/cli-help.ts` (block 1 of 8 for this file), replace:

<!-- prettier-ignore -->
```ts
  help: boolean;
  version: boolean;
  printConfig: boolean;
  noKeepAlive: boolean;
```

with:

<!-- prettier-ignore -->
```ts
  help: boolean;
  version: boolean;
  printConfig: boolean;
  checkAgent: boolean;
  noKeepAlive: boolean;
```

**S15.** In `packages/core/src/cli-help.ts` (block 2 of 8 for this file), replace:

<!-- prettier-ignore -->
```ts
  let printConfig = false;
  let noKeepAlive = false;
```

with:

<!-- prettier-ignore -->
```ts
  let printConfig = false;
  let checkAgent = false;
  let noKeepAlive = false;
```

**S16.** In `packages/core/src/cli-help.ts` (block 3 of 8 for this file), replace:

<!-- prettier-ignore -->
```ts
    else if (a === "--print-config") printConfig = true;
```

with:

<!-- prettier-ignore -->
```ts
    else if (a === "--print-config") printConfig = true;
    else if (a === "--check-agent") checkAgent = true;
```

**S17.** In `packages/core/src/cli-help.ts` (block 4 of 8 for this file), replace:

<!-- prettier-ignore -->
```ts
    version,
    printConfig,
    noKeepAlive,
```

with:

<!-- prettier-ignore -->
```ts
    version,
    printConfig,
    checkAgent,
    noKeepAlive,
```

**S18.** In `packages/core/src/cli-help.ts` (block 5 of 8 for this file), replace:

<!-- prettier-ignore -->
```ts
  ${bin} --print-config [args...]
```

with:

<!-- prettier-ignore -->
```ts
  ${bin} --print-config [args...]
  ${bin} --check-agent [--agent <claude|codex>]
```

**S19.** In `packages/core/src/cli-help.ts` (block 6 of 8 for this file), replace:

<!-- prettier-ignore -->
```ts
  --print-config      resolve workspace / docker context / image / docker socket, print, exit without launching docker
```

with:

<!-- prettier-ignore -->
```ts
  --print-config      resolve workspace / docker context / image / docker socket, print, exit without launching docker
  --check-agent       start the agent's CLI once in the sandbox with a stage's mounts and setup step (which updates
                      and repairs the CLI volume), print its version, exit 0 (starts), 1 (does not start) or 69
                      (could not check); no model call, so exit 0 does not mean the model is served
```

**S20.** In `packages/core/src/cli-help.ts` (block 7 of 8 for this file), replace:

<!-- prettier-ignore -->
```ts
export function describeAgentConfig(
  agent: AgentName,
```

with:

<!-- prettier-ignore -->
```ts
/** The selected agent's model and effort, as --print-config and --check-agent name them. */
export function describeSelectedAgent(
  agent: AgentName,
  codexUserConfig: boolean,
  tuning: AgentTuning
): AgentConfigDescription {
  return describeAgentConfig(
    agent,
    codexUserConfig,
    tuning,
    agent === "claude" ? readHostClaudeModel(resolveHostHome()) : undefined
  );
}

export function describeAgentConfig(
  agent: AgentName,
```

**S21.** In `packages/core/src/cli-help.ts` (block 8 of 8 for this file), replace:

<!-- prettier-ignore -->
```ts
  const provider = describeAgentConfig(
    agent,
    codexUserConfig,
    resolveAgentTuning(agent, { model, effort }, process.env),
    agent === "claude" ? readHostClaudeModel(resolveHostHome()) : undefined
  );
```

with:

<!-- prettier-ignore -->
```ts
  const provider = describeSelectedAgent(
    agent,
    codexUserConfig,
    resolveAgentTuning(agent, { model, effort }, process.env)
  );
```

**S22.** In `packages/core/src/run-bin.ts` (block 1 of 4 for this file), replace:

<!-- prettier-ignore -->
```ts
import {
  parseFlags,
  printConfig,
  printHelp,
  printVersion,
} from "./cli-help.js";
import {
  CODEX_USER_CONFIG_REQUIRES_CODEX,
  resolveAgentSelection,
} from "./agents/index.js";
import { detachAndExit } from "./detach.js";
import { runLoop } from "./loop.js";
```

with:

<!-- prettier-ignore -->
```ts
import {
  describeSelectedAgent,
  parseFlags,
  printConfig,
  printHelp,
  printVersion,
  type CliFlags,
} from "./cli-help.js";
import {
  CODEX_USER_CONFIG_REQUIRES_CODEX,
  resolveAgentSelection,
  resolveAgentTuning,
  validateAgentTuning,
  type AgentName,
} from "./agents/index.js";
import { detachAndExit } from "./detach.js";
import { runLoop } from "./loop.js";
import { checkAgentCli, type AgentCheck } from "./runner.js";
```

**S23.** In `packages/core/src/run-bin.ts` (block 2 of 4 for this file), replace:

<!-- prettier-ignore -->
```ts
export type RunBinConfig = {
```

with:

<!-- prettier-ignore -->
```ts
/**
 * Exit status of `--check-agent`. 69 is EX_UNAVAILABLE: Ralph got no image or
 * could not start the container, so the CLI was not checked. 64 is EX_USAGE.
 */
export const CHECK_EXIT_CODES = {
  starts: 0,
  fails: 1,
  unavailable: 69,
  usage: 64,
} as const;

export type RunBinConfig = {
```

**S24.** In `packages/core/src/run-bin.ts` (block 3 of 4 for this file), replace:

<!-- prettier-ignore -->
```ts
      model: flags.model,
      effort: flags.effort,
    });
    return;
  }

  const inputs
```

with:

<!-- prettier-ignore -->
```ts
      model: flags.model,
      effort: flags.effort,
    });
    return;
  }

  if (flags.checkAgent) {
    process.exitCode = await runAgentCheck(
      cfg.bin,
      selection.agent,
      ralphDir,
      flags
    );
    return;
  }

  const inputs
```

**S25.** In `packages/core/src/run-bin.ts` (block 4 of 4 for this file), replace:

<!-- prettier-ignore -->
```ts
  const exitCode = EXIT_CODES[reason];
  if (exitCode !== undefined) process.exitCode = exitCode;
}
```

with:

<!-- prettier-ignore -->
```ts
  const exitCode = EXIT_CODES[reason];
  if (exitCode !== undefined) process.exitCode = exitCode;
}

/**
 * `--check-agent`: start the selected agent's CLI once in the sandbox and say
 * in one line whether it starts. It takes no positionals: given the same bare
 * argv, a Ralph that predates the flag prints its usage and exits 1 instead of
 * starting a loop. Returns the exit status.
 */
async function runAgentCheck(
  bin: string,
  agent: AgentName,
  ralphDir: string,
  flags: CliFlags
): Promise<number> {
  const tuning = resolveAgentTuning(
    agent,
    { model: flags.model, effort: flags.effort },
    process.env
  );
  const problem = validateAgentTuning(agent, tuning);
  if (flags.rest.length > 0 || problem) {
    if (problem) console.error(problem);
    console.error(`Usage: ${bin} --check-agent [--agent <claude|codex>]`);
    return CHECK_EXIT_CODES.usage;
  }
  const model = describeSelectedAgent(
    agent,
    flags.codexUserConfig,
    tuning
  ).model;

  const abort = new AbortController();
  let signalExit = 130;
  const onSignal = (signal: NodeJS.Signals): void => {
    signalExit = signal === "SIGINT" ? 130 : 143;
    abort.abort();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  let check: AgentCheck | undefined;
  try {
    check = await checkAgentCli(agent, ralphDir, abort.signal);
  } catch (err) {
    if (!abort.signal.aborted) throw err;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
  if (!check || abort.signal.aborted) return signalExit;

  const cli = `[${bin}] ${agent} CLI`;
  if (check.status === "starts") {
    process.stdout.write(
      `${cli} starts in the sandbox: ${check.detail}; model ${model} not probed\n`
    );
  } else if (check.status === "fails") {
    process.stderr.write(
      `${cli} does not start in the sandbox: ${check.detail}\n`
    );
  } else {
    process.stderr.write(
      `[${bin}] could not check the ${agent} CLI: ${check.detail}\n`
    );
  }
  return CHECK_EXIT_CODES[check.status];
}
```

### Per-phase verification

```bash
pnpm --filter @daonhan/ralph-core exec vitest run src/__tests__/agent-check.test.ts src/__tests__/run-bin.test.ts src/__tests__/cli-help.test.ts
pnpm --filter @daonhan/ralph-core typecheck
pnpm exec prettier --check packages/core/src/agents/types.ts packages/core/src/agents/codex.ts packages/core/src/agents/claude.ts packages/core/src/runner.ts packages/core/src/cli-help.ts packages/core/src/run-bin.ts packages/core/src/__tests__/agent-check.test.ts packages/core/src/__tests__/run-bin.test.ts packages/core/src/__tests__/cli-help.test.ts
```

### Acceptance criteria

- [ ] After T1-T6, before the source edits, the vitest command above is red: `agent-check.test.ts` 14 of 15 fail (all but `leaves a run's pull progress on the inherited stdout`), `run-bin.test.ts` 7 of 19 (every new case but `lets --print-config win`), `cli-help.test.ts` 2 of 42 (the parse case and the help-text case).
- [ ] After the source edits it is green: 15, 19 and 42 tests, 76 in all. Typecheck passes. Prettier is clean.
- [ ] `grep -c 'checkCommand'` prints 1 for each of `packages/core/src/agents/types.ts`, `agents/codex.ts`, `agents/claude.ts` and `runner.ts`.
- [ ] `grep -c 'codexLauncher()' packages/core/src/agents/codex.ts` and `grep -c 'claudeLauncher()' packages/core/src/agents/claude.ts` each print 3.
- [ ] `grep -cE '"(codex|claude)"'` prints the same count before and after for `packages/core/src/loop.ts` (3), `runner.ts` (1), `render.ts` (0) and `run-bin.ts` (1): no agent-name branch was added.
- [ ] `grep -c 'await' packages/core/src/loop.ts` prints 3, as on `main`. `grep -c 'await' packages/core/src/run-bin.ts` prints 3 (1 on `main`): both new awaits are in the `--check-agent` path.
- [ ] `grep -c 'stdio: "inherit"' packages/core/src/runner.ts` prints 2 (4 on `main`): only `ensureImageSync` keeps the literal.
- [ ] `git diff --stat` for the phase names only the six source files and the three test files above.
- [ ] Commit subject: `feat(core): add --check-agent to start the agent CLI in the sandbox`.

---

## Phase B: pin Codex 0.177.3

**User stories:** 9-10. **Issue:** #194.

### What to build

Apply the two `scripts/smoke-image.test.mjs` blocks (B4, B5) first, run the root contract test and see it red, then apply the rest in order and see it green. Each block occurs exactly once in its file when it is applied, starting from `main` at 14a22c1.

**B1.** In `packages/core/templates/Dockerfile` (block 1 of 2 for this file), replace:

<!-- prettier-ignore -->
```dockerfile
# The pin is the floor the volume is seeded from, not the version that runs.
```

with:

<!-- prettier-ignore -->
```dockerfile
# The pin seeds a new, empty ralph-codex-cli volume (an existing volume never
# sees a new pin) and is the version that runs with RALPH_CODEX_UPDATE=0.
```

**B2.** In `packages/core/templates/Dockerfile` (block 2 of 2 for this file), replace:

<!-- prettier-ignore -->
```dockerfile
ARG CODEX_VERSION=0.156.1
```

with:

<!-- prettier-ignore -->
```dockerfile
ARG CODEX_VERSION=0.177.3
```

**B3.** In `scripts/smoke-image.mjs` (block 1 of 1 for this file), replace:

<!-- prettier-ignore -->
```js
        return output.trim() === "codex-cli 0.156.1"
```

with:

<!-- prettier-ignore -->
```js
        return output.trim() === "codex-cli 0.177.3"
```

**B4.** In `scripts/smoke-image.test.mjs` (block 1 of 2 for this file), replace:

<!-- prettier-ignore -->
```js
    stdout = args.includes("exec") ? CODEX_HELP + "\n" : "codex-cli 0.156.1\n";
```

with:

<!-- prettier-ignore -->
```js
    stdout = args.includes("exec") ? CODEX_HELP + "\n" : "codex-cli 0.177.3\n";
```

**B5.** In `scripts/smoke-image.test.mjs` (block 2 of 2 for this file), replace:

<!-- prettier-ignore -->
```js
  assert.match(DOCKERFILE, /ARG CODEX_VERSION=0\.156\.1/);
```

with:

<!-- prettier-ignore -->
```js
  assert.match(DOCKERFILE, /ARG CODEX_VERSION=0\.177\.3/);
```

**B6.** In `QUICKSTART.md` (block 1 of 1 for this file), replace:

<!-- prettier-ignore -->
```md
npm install --global @openai/codex@0.156.1
```

with:

<!-- prettier-ignore -->
```md
npm install --global @openai/codex@0.177.3
```

**B7.** In `README.md` (block 1 of 4 for this file), replace:

<!-- prettier-ignore -->
```md
npm install --global @openai/codex@0.156.1
```

with:

<!-- prettier-ignore -->
```md
npm install --global @openai/codex@0.177.3
```

**B8.** In `README.md` (block 2 of 4 for this file), replace:

<!-- prettier-ignore -->
```md
result in the host-wide `ralph-codex-cli` volume, so `ARG CODEX_VERSION` is the
floor the sandbox starts from rather than the version that runs. The volume
```

with:

<!-- prettier-ignore -->
```md
result in the host-wide `ralph-codex-cli` volume. `ARG CODEX_VERSION` seeds a new,
empty volume (an existing volume never sees a new pin) and is the version that
runs with `RALPH_CODEX_UPDATE=0`. The volume
```

**B9.** In `README.md` (block 3 of 4 for this file), replace:

<!-- prettier-ignore -->
```md
so the update persists across containers — which makes `ARG CODEX_VERSION` the floor the sandbox starts from, not the version that runs.
```

with:

<!-- prettier-ignore -->
```md
so the update persists across containers. `ARG CODEX_VERSION` only seeds a new, empty volume (an existing volume never sees a new pin), and it is the version that runs with `RALPH_CODEX_UPDATE=0`.
```

**B10.** In `README.md` (block 4 of 4 for this file), replace:

<!-- prettier-ignore -->
```md
and a Codex client older than the image's pinned 0.156.1 may not know
```

with:

<!-- prettier-ignore -->
```md
and a Codex client older than 0.156.1 may not know
```

**B11.** In `docs/ARCHITECTURE.md` (block 1 of 2 for this file), replace:

<!-- prettier-ignore -->
```md
`ARG CODEX_VERSION` is therefore the floor the volume is seeded from, not the version
that runs. Unlike Claude's,
```

with:

<!-- prettier-ignore -->
```md
`ARG CODEX_VERSION` therefore seeds a new, empty volume (an existing volume never sees a new
pin) and is the version that runs with `RALPH_CODEX_UPDATE=0`. Unlike Claude's,
```

**B12.** In `docs/ARCHITECTURE.md` (block 2 of 2 for this file), replace:

<!-- prettier-ignore -->
```md
`RALPH_CODEX_UPDATE=0` — so `ARG CODEX_VERSION` sets the floor, not the running version.
```

with:

<!-- prettier-ignore -->
```md
`RALPH_CODEX_UPDATE=0` — so `ARG CODEX_VERSION` seeds a new, empty volume and is the version
that runs only with `RALPH_CODEX_UPDATE=0`.
```

### Per-phase verification

```bash
node --test scripts/smoke-image.test.mjs
git grep -n '0\.156\.1' -- packages/core/templates/Dockerfile scripts/smoke-image.mjs scripts/smoke-image.test.mjs QUICKSTART.md README.md docs/ARCHITECTURE.md
git grep -n 'floor' -- packages/core/templates/Dockerfile README.md docs/ARCHITECTURE.md
npx prettier --check README.md QUICKSTART.md docs/ARCHITECTURE.md scripts/smoke-image.mjs scripts/smoke-image.test.mjs
```

### Acceptance criteria

- [ ] After B4 and B5 alone, `node --test scripts/smoke-image.test.mjs` fails 15 of its 34 cases; after all twelve blocks all 34 pass.
- [ ] The `0.156.1` grep prints two `README.md` lines and nothing else: the dated catalog snapshot and the troubleshooting line that names 0.156.1 as the oldest client that knows `gpt-6-sol`.
- [ ] The `floor` grep prints nothing (five lines on `main` at 14a22c1).
- [ ] Prettier check is clean.
- [ ] `git diff --stat` for the phase names only `packages/core/templates/Dockerfile`, `scripts/smoke-image.mjs`, `scripts/smoke-image.test.mjs`, `QUICKSTART.md`, `README.md` and `docs/ARCHITECTURE.md`.
- [ ] Commit subject: `fix(sandbox): bump pinned Codex CLI to 0.177.3`.

---

## Phase C: docs

**User stories:** 1-8. **Issue:** #195. **Blocked by** #193.

### What to build

Delegate this docs pass to a sub-agent and review its diff for accuracy against Phase A's code, scope and links before committing. Each item says what the page must state, not the words. Keep every page's existing style and wrap width. Name no consumer repository and no host path.

1. `README.md`, the bullet list that holds ``- `ralph-afk --print-config` — print resolved workspace …``: add a `--check-agent` bullet. It starts the selected agent's CLI once in the sandbox, with a stage's image, credential mounts, volumes and setup step, then `--version`; it prints one line and exits `0` (starts, on stdout), `1` (does not start, on stderr, with the cause), `69` (could not check: no image, no docker, or docker's own exit 125) or `64` (positionals, or a `--model` / `--effort` a run would refuse). No model call, history or run log.
2. `README.md`, after that list or in the Codex section that explains `codex update` and the `ralph-codex-cli` volume (the paragraph that ends `downloads the release again`), a short paragraph on using the check before a run: what exit 0 proves (the CLI starts after the stage's own setup step) and what it does not (that the model is served, that the agent is logged in, or that an update succeeded). For Codex the line's `setup:` clause carries the setup step's last `ralph:` line, which says how the update went; Claude's setup step prints none, so its line names only the version. With updates on, the check updates and repairs the shared volume exactly as a stage does: a Codex check downloads the release again, can wait up to 600 s for the volume's lock and holds it for at most 545 s; `claude update` has no bound. So a gate should not run it before every launch. A gate reads the exit status; the cause is the last stderr line. A gate first looks for `--check-agent` in `--help`, because an older Ralph prints usage and exits 1 on that argv. Show the bare form only, e.g. `ralph-ghafk --agent codex --check-agent`.
3. `README.md`, the exit-code table (rows `0`, `1`, `75`, `130` / `143`): after the table, one sentence that `--check-agent` uses its own statuses (item 1) rather than these run-end codes.
4. `README.md`, the troubleshooting bullet that starts ``**`Missing optional dependency @openai/codex-linux-x64` ``: say that `--check-agent` reproduces the failure, and with updates on the repair, without a run; a non-final diagnosis's "a retry may repair it" means rerunning the check.
5. `README.md`, the module table row for `packages/core/src/cli-help.ts` (`Flag parsing (parseFlags); --help / --version / --print-config output.`): add `--check-agent`.
6. `CONTEXT.md`, the flag table row `--print-config`: add a row for `--check-agent` (start the agent CLI in the sandbox, no run).
7. `apps/cli/README.md`, the example block that holds `ralph-afk --print-config          # diagnose …`: add `ralph-ghafk --agent codex --check-agent` with a short comment.
8. `docs/ARCHITECTURE.md`, the diagram line `parseFlags (cli-help.ts)       --agent/--codex-user-config/--help/-V/--print-config/AFK flags`: add `--check-agent`; and the paragraph that starts `The bin layer is thin`: the bin answers `--check-agent` itself, before positional validation and the detach fork, and never calls `runLoop` for it.
9. `docs/ARCHITECTURE.md`, a short subsection next to the `docker run` argv description (where the Codex CLI volume and Claude home volume are described): the check's argv is `docker run --rm --name ralph-check-<pid>-<ms>` plus the agent's credential mounts, container environment and named volumes, then the image and `adapter.checkCommand()`; no workspace, working directory, git identity, skills, docker socket, `node_modules` volumes or `ralph.run` label, so the one-run-per-workspace claim does not count it. `ensureImage` runs first with its progress on stderr. Result rules: exit 0 reads the version from the last stdout line and the setup clause from the last `ralph: ` stderr line; 125 is "could not check"; any other non-zero exit goes through `diagnoseFailure`; SIGINT / SIGTERM kill the client, remove the container and exit 130 / 143.
10. `docs/ARCHITECTURE.md`, the module table row for `agents/types.ts`: name the required `checkCommand`; the rows for `runner.ts` and `cli-help.ts` (or `run-bin.ts`, whichever the table has): `checkAgentCli`, `EnsureImageOptions`, `--check-agent`.
11. `docs/ARCHITECTURE.md`, the exit-code table (rows `0`, `1`, `75`): one sentence after it that `--check-agent` exits 0 / 1 / 64 / 69 (`CHECK_EXIT_CODES` in `run-bin.ts`), not run-end reasons.
12. `CONTRIBUTING.md`, the section `## Adding a coding-agent provider`, the paragraph that ends `so runLoop still never branches on the provider.`: an adapter implements `checkCommand`, built from the same launcher function as `buildCommand` so the check starts the CLI the way a stage does.

Leave these alone: `SECURITY.md` (the check mounts no more than a stage and drops the workspace and docker socket), `QUICKSTART.md`, the `.github` templates, every CHANGELOG and every historical PRD and plan.

### Per-phase verification

```bash
grep -cF -- '--check-agent' README.md CONTEXT.md apps/cli/README.md docs/ARCHITECTURE.md
grep -cF 'checkCommand' docs/ARCHITECTURE.md CONTRIBUTING.md
grep -cF 'checkAgentCli' docs/ARCHITECTURE.md
grep -cF 'not probed' README.md
npx prettier --check README.md CONTEXT.md apps/cli/README.md docs/ARCHITECTURE.md CONTRIBUTING.md
```

### Acceptance criteria

- [ ] The first grep prints at least 1 for each of the four files, at least 3 for `README.md`; each prints 0 on `main` at 14a22c1.
- [ ] `checkCommand` at least 1 in each file, `checkAgentCli` at least 1, `not probed` at least 1; each 0 on `main` at 14a22c1.
- [ ] Prettier check is clean.
- [ ] `git diff --stat` for the phase names only `README.md`, `CONTEXT.md`, `apps/cli/README.md`, `docs/ARCHITECTURE.md` and `CONTRIBUTING.md`.
- [ ] Commit subject: `docs: describe --check-agent and the adapter check command`.

---

## REVIEW-owned checks

BUILD does not run these, and no issue body carries them. Every live Codex command below writes `RALPH_CODEX_UPDATE=0` on its own command line, except step 6, which mounts only a throwaway volume.

1. Whole gate on the host: `git diff --check`, `pnpm -r typecheck`, `pnpm -r build`, `pnpm -r test`, `pnpm test`. On Windows the bash suite is skipped; the Linux CI run is its gate.
2. The strip battery recorded in the PRD's property census, rerun on the built branch: each strip must turn a named case red.
3. `pnpm smoke:image`, with its network check, which builds `ralph-sandbox:smoke` from the branch's Dockerfile and expects `codex-cli 0.177.3`. Record passed, failed or skipped; a `--skip-network` run does not satisfy it. A skip is a human-owed blocker on the release PR, not on this PR.
4. Update-off check against the built image: `RALPH_CODEX_UPDATE=0 RALPH_IMAGE=ralph-sandbox:smoke node apps/cli/bin/ralph-ghafk.js --agent codex --check-agent`. Expect exit 0 and exactly one stdout line containing `codex-cli 0.177.3` and `setup: Codex CLI from the image (RALPH_CODEX_UPDATE=0): codex-cli 0.177.3`. Then the same against the published image, `RALPH_CODEX_UPDATE=0 node apps/cli/bin/ralph-ghafk.js --agent codex --check-agent 2>/dev/null | wc -l`, which pulls the floating `:latest`: expect `1`, and a line that names `codex-cli 0.156.1`.
5. Claude check with updates off, so no shared volume is touched: `RALPH_CLAUDE_UPDATE=0 node apps/cli/bin/ralph-ghafk.js --check-agent`. Expect exit 0 and one stdout line naming the Claude version. Usage: `node apps/cli/bin/ralph-ghafk.js 2 --check-agent; echo $?` prints the usage line and `64`.
6. Repair proof on a throwaway volume. Copy `ralph-codex-cli-repro-20261212` to a new throwaway volume and record a checksum listing of the repro volume. Copy the built `packages/core/dist` and `packages/core/package.json` to a scratch directory (the core package has no runtime dependencies), replace the one `"ralph-codex-cli"` literal in the copy's `dist/agents/codex.js` with the throwaway's name, and assert that the copy's `dist/**/*.js` holds no `"ralph-codex-cli"` literal. Mount the throwaway in a plain container of `ralph-sandbox:smoke` and record that `codex --version` fails (before). Run the check through the copy with the image pinned so nothing is pulled: `RALPH_IMAGE=ralph-sandbox:smoke node -e 'import("<copy>/dist/index.js").then((m) => m.runGhAfk(["--agent", "codex", "--check-agent"], { cliVersion: "review" }))'`, and expect exit 0 with a `setup:` clause that reports the repair. Record `codex --version` from the throwaway again (after). Remove the throwaway, and confirm the repro volume's checksum listing is unchanged. Never mount `ralph-codex-cli`.
7. One update-off model turn through Ralph's decoder: in a throwaway git repository, `RALPH_CODEX_UPDATE=0 RALPH_IMAGE=ralph-sandbox:smoke node apps/cli/bin/ralph-afk.js --agent codex "<a one-line task>" 1` with the default model. Expect the stage to complete with a decoded turn. If the Codex usage cap blocks it, report it skipped with the reason, never passed.
8. `npm view @openai/codex time` and `npm view @openai/codex@0.177.3 deprecated` before merge: record any newer patch or a deprecation.
9. Owed to a human after the `ralph-sandbox` release: the release exists, and `:latest` prints `codex-cli 0.177.3`. Owed in the slice-cycle plugin repository: its `ralph codex-check` and `limits check` call `--check-agent`.

## BUILD notes (recurring sandbox blockers)

- The sandbox has no docker CLI. Every docker check is REVIEW's.
- Core tests outside the phase's files carry known sandbox-only failures (git identity, the CRLF skill-name case). They are not this slice's, and the phases do not run those files.
- The bind-mounted checkout shows many unrelated files modified (CRLF on the mount). Stage each phase's files by explicit path, never `-a`.
- The pre-commit hook needs `prek`, which the sandbox lacks. Run its steps by hand (`pnpm exec prettier --check <the phase's files>`, `pnpm typecheck`), then commit with `-c core.hooksPath=/dev/null`.

## Rollback

Revert the merge, or one phase's commit (set form: `git revert <feat(core) sha>`, `git revert <fix(sandbox) sha>`, `git revert <docs sha>`). Reverting Phase A removes the flag and the adapter method; reverting Phase B restores 0.156.1 and the old sentences. After a `ralph-sandbox` release, rolling the pin back means another image release. No run log, history format or volume changes.
