import { EventEmitter } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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

import { createCodexDecoder } from "../agents/codex.js";
import { NoRetryError } from "../retry.js";
import { runStage, streamDocker } from "../runner.js";

const spawnMock = childProcessMocks.spawn;

type FakeChild = EventEmitter & {
  stdout: PassThrough;
  stderr: PassThrough;
  kill: ReturnType<typeof vi.fn>;
  unref: ReturnType<typeof vi.fn>;
};

function fakeChild(): FakeChild {
  return Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
    unref: vi.fn(),
  });
}

const container = { name: "ralph-run-i1-s0-a1", runId: "run" };

/** The detached `docker rm -f` calls made after the `docker run` spawn. */
function removals(): unknown[][] {
  return spawnMock.mock.calls.filter(
    (call) => (call[1] as string[])[0] === "rm"
  );
}

function writeJson(child: FakeChild, value: unknown): void {
  child.stdout.write(JSON.stringify(value) + "\n");
}

describe("streamDocker", () => {
  let root: string;
  let child: FakeChild;
  let originalGrace: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ralph-stream-"));
    child = fakeChild();
    spawnMock.mockReset();
    spawnMock.mockReturnValue(child as never);
    childProcessMocks.spawnSync.mockReset();
    childProcessMocks.spawnSync.mockReturnValue({ status: 1, stdout: "" });
    originalGrace = process.env.RALPH_RESULT_GRACE_MS;
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalGrace === undefined) {
      delete process.env.RALPH_RESULT_GRACE_MS;
    } else {
      process.env.RALPH_RESULT_GRACE_MS = originalGrace;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("returns the Codex final message and preserves raw JSONL", async () => {
    const logPath = join(root, "stage.ndjson");
    const run = streamDocker([], logPath, createCodexDecoder());
    writeJson(child, {
      type: "item.completed",
      item: { type: "agent_message", text: "finished" },
    });
    writeJson(child, { type: "turn.completed" });
    child.emit("close", 0);

    await expect(run).resolves.toEqual({ text: "finished", meta: {} });
    expect(readFileSync(logPath, "utf8")).toContain('"turn.completed"');
  });

  it("uses the supplied snapshot after asynchronous runner preparation", async () => {
    const chownChild = fakeChild();
    const stageChild = fakeChild();
    spawnMock
      .mockReturnValueOnce(chownChild as never)
      .mockReturnValueOnce(stageChild as never);
    childProcessMocks.spawnSync.mockImplementation((command, args) => {
      if (command === "docker" && Array.isArray(args) && args[0] === "volume") {
        return { status: 0, stdout: "" };
      }
      return { status: 1, stdout: "" };
    });

    const home = join(root, "home");
    const settings = join(home, ".claude", "settings.json");
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(settings, '{ "model": "claude-first" }');
    writeFileSync(join(root, "package.json"), "{}\n");
    const saved = {
      home: process.env.HOME,
      isolate: process.env.RALPH_ISOLATE_NODE_MODULES,
      socket: process.env.RALPH_DOCKER_SOCK,
    };
    process.env.HOME = home;
    process.env.RALPH_ISOLATE_NODE_MODULES = "1";
    process.env.RALPH_DOCKER_SOCK = "0";

    try {
      const run = runStage(
        {
          name: "implementer",
          template: "afk.md",
          permissionMode: "bypassPermissions",
        },
        "prompt",
        root,
        1,
        undefined,
        join(root, "stage.ndjson"),
        {
          agent: "claude",
          configSnapshot: {
            model: "claude-first",
            modelSource: "host ~/.claude/settings.json",
            effortSource: "Claude CLI default",
          },
        }
      );

      expect(spawnMock).toHaveBeenCalledTimes(1);
      writeFileSync(settings, '{ "model": "claude-second" }');
      chownChild.emit("close", 0);
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));

      const dockerArgs = spawnMock.mock.calls[1]![1] as string[];
      expect(dockerArgs).toContain("claude-first");
      expect(dockerArgs).not.toContain("claude-second");

      writeJson(stageChild, { type: "result", result: "done" });
      stageChild.emit("close", 0);
      await expect(run).resolves.toEqual({ text: "done", meta: {} });
    } finally {
      for (const [key, value] of [
        ["HOME", saved.home],
        ["RALPH_ISOLATE_NODE_MODULES", saved.isolate],
        ["RALPH_DOCKER_SOCK", saved.socket],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("keeps direct runStage calls resolving provider config when no snapshot is supplied", async () => {
    const home = join(root, "direct-home");
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(
      join(home, ".claude", "settings.json"),
      '{ "model": "claude-direct" }'
    );
    const saved = {
      home: process.env.HOME,
      isolate: process.env.RALPH_ISOLATE_NODE_MODULES,
      socket: process.env.RALPH_DOCKER_SOCK,
    };
    process.env.HOME = home;
    process.env.RALPH_ISOLATE_NODE_MODULES = "0";
    process.env.RALPH_DOCKER_SOCK = "0";

    try {
      const run = runStage(
        { name: "implementer", template: "afk.md" },
        "prompt",
        root,
        1,
        undefined,
        join(root, "direct.ndjson"),
        { agent: "claude" }
      );
      const dockerArgs = spawnMock.mock.calls[0]![1] as string[];
      expect(dockerArgs).toContain("claude-direct");
      writeJson(child, { type: "result", result: "done" });
      child.emit("close", 0);
      await expect(run).resolves.toEqual({ text: "done", meta: {} });
    } finally {
      for (const [key, value] of [
        ["HOME", saved.home],
        ["RALPH_ISOLATE_NODE_MODULES", saved.isolate],
        ["RALPH_DOCKER_SOCK", saved.socket],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("reports each JSON record the agent writes, and nothing else", async () => {
    const onOutput = vi.fn();
    const run = streamDocker(
      [],
      join(root, "output.ndjson"),
      createCodexDecoder(),
      { onOutput }
    );
    writeJson(child, { type: "turn.started" });
    child.stdout.write("not a record\n");
    writeJson(child, {
      type: "item.completed",
      item: { type: "agent_message", text: "finished" },
    });
    writeJson(child, { type: "turn.completed" });
    child.emit("close", 0);

    await expect(run).resolves.toEqual({ text: "finished", meta: {} });
    expect(onOutput).toHaveBeenCalledTimes(3);
  });

  it("kills and rejects on a provider failure event", async () => {
    const run = streamDocker(
      [],
      join(root, "failure.ndjson"),
      createCodexDecoder()
    );
    writeJson(child, { type: "error", message: "auth missing" });

    await expect(run).rejects.toThrow("auth missing");
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(removals()).toEqual([]);
  });

  it("removes the named container it abandons on a provider failure", async () => {
    const run = streamDocker(
      [],
      join(root, "failure-named.ndjson"),
      createCodexDecoder(),
      { container }
    );
    writeJson(child, { type: "error", message: "auth missing" });

    await expect(run).rejects.toThrow("auth missing");
    expect(removals()).toEqual([
      [
        "docker",
        ["rm", "-f", container.name],
        expect.objectContaining({ detached: true, stdio: "ignore" }),
      ],
    ]);
    expect(child.unref).toHaveBeenCalled();
  });

  it("removes the named container when the stage is aborted", async () => {
    const abort = new AbortController();
    const run = streamDocker(
      [],
      join(root, "abort-named.ndjson"),
      createCodexDecoder(),
      { container, signal: abort.signal }
    );

    abort.abort();

    await expect(run).rejects.toThrow();
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(removals().map((call) => call[1])).toEqual([
      ["rm", "-f", container.name],
    ]);
  });

  it("survives a transient reconnect notice and still completes", async () => {
    const run = streamDocker(
      [],
      join(root, "reconnect.ndjson"),
      createCodexDecoder()
    );
    writeJson(child, { type: "error", message: "Reconnecting... 1/5" });
    writeJson(child, {
      type: "item.completed",
      item: { type: "agent_message", text: "finished" },
    });
    writeJson(child, { type: "turn.completed" });
    child.emit("close", 0);

    await expect(run).resolves.toEqual({ text: "finished", meta: {} });
    expect(child.kill).not.toHaveBeenCalled();
  });

  it.each(["", "   "])(
    "rejects a provider failure with an empty message before later completion",
    async (message) => {
      const run = streamDocker(
        [],
        join(root, "empty-failure.ndjson"),
        createCodexDecoder()
      );
      writeJson(child, { type: "error", message });
      writeJson(child, {
        type: "item.completed",
        item: { type: "agent_message", text: "finished" },
      });
      writeJson(child, { type: "turn.completed" });
      child.emit("close", 0);

      await expect(run).rejects.toThrow("codex error");
      expect(child.kill).toHaveBeenCalledTimes(1);
    }
  );

  it("rejects exit zero when the Codex terminal record is absent", async () => {
    const run = streamDocker(
      [],
      join(root, "incomplete.ndjson"),
      createCodexDecoder()
    );
    writeJson(child, {
      type: "item.completed",
      item: { type: "agent_message", text: "partial" },
    });
    child.emit("close", 0);

    await expect(run).rejects.toThrow("codex exited without turn.completed");
  });

  it("applies the existing grace timer and flags graceTimerFired", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    process.env.RALPH_RESULT_GRACE_MS = "10";
    const run = streamDocker(
      [],
      join(root, "grace.ndjson"),
      createCodexDecoder()
    );
    writeJson(child, {
      type: "item.completed",
      item: { type: "agent_message", text: "finished" },
    });
    writeJson(child, { type: "turn.completed" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(10);

    await expect(run).resolves.toEqual({
      text: "finished",
      meta: { graceTimerFired: true },
    });
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(removals()).toEqual([]);
  });

  it("removes the named container the grace timer gives up on", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    process.env.RALPH_RESULT_GRACE_MS = "10";
    const run = streamDocker(
      [],
      join(root, "grace-named.ndjson"),
      createCodexDecoder(),
      { container }
    );
    writeJson(child, {
      type: "item.completed",
      item: { type: "agent_message", text: "finished" },
    });
    writeJson(child, { type: "turn.completed" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(10);

    await expect(run).resolves.toMatchObject({ text: "finished" });
    expect(removals().map((call) => call[1])).toEqual([
      ["rm", "-f", container.name],
    ]);
  });

  it("survives a docker CLI that cannot be spawned for the removal", async () => {
    const run = streamDocker(
      [],
      join(root, "failure-nodocker.ndjson"),
      createCodexDecoder(),
      { container }
    );
    spawnMock.mockImplementation(() => {
      throw new Error("spawn docker ENOENT");
    });
    writeJson(child, { type: "error", message: "auth missing" });

    await expect(run).rejects.toThrow("auth missing");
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
