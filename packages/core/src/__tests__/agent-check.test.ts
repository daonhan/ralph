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

  it("ends forwarded stderr with a newline so the result line stands alone", async () => {
    scriptDocker({ run: { code: 127, stderr: "launch failed" } });
    await checkAgentCli("claude", undefined, signal);
    // Leave out the image step's `pulling <ref>` line.
    const forwarded = vi
      .mocked(process.stderr.write)
      .mock.calls.map((call) => String(call[0]))
      .filter((text) => !text.includes(IMAGE_REF))
      .join("");
    expect(forwarded).toBe("launch failed\n");
  });

  it.each([
    [0, ""],
    [1, "first\nError: boom\n"],
  ])(
    "adds no newline after exit %s when stderr is %j",
    async (code, stderr) => {
      scriptDocker({ run: { code, stdout: "2.1.300\n", stderr } });
      await checkAgentCli("claude", undefined, signal);
      const forwarded = vi
        .mocked(process.stderr.write)
        .mock.calls.map((call) => String(call[0]))
        .filter((text) => !text.includes(IMAGE_REF))
        .join("");
      expect(forwarded).toBe(stderr);
    }
  );

  it("counts a diagnosis hook that throws as no diagnosis", async () => {
    vi.spyOn(getAgentAdapter("codex"), "diagnoseFailure").mockImplementation(
      () => {
        throw new Error("hook bug");
      }
    );
    scriptDocker({ run: { code: 1, stderr: "first\nError: boom\n" } });
    await expect(checkAgentCli("codex", undefined, signal)).resolves.toEqual({
      status: "fails",
      detail: "docker run exited with 1: Error: boom",
    });
  });

  it.each([126, 127])(
    "counts exit %s from the container as a CLI that does not start",
    async (code) => {
      const diagnose = vi.spyOn(getAgentAdapter("codex"), "diagnoseFailure");
      scriptDocker({ run: { code, stderr: "exec: codex: not found\n" } });
      await expect(checkAgentCli("codex", undefined, signal)).resolves.toEqual({
        status: "fails",
        detail: expect.any(String),
      });
      expect(diagnose).toHaveBeenCalledWith(
        expect.objectContaining({ source: "exit", exitCode: code })
      );
    }
  );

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
