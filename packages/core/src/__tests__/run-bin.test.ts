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

import { runBin, type RunBinConfig } from "../run-bin.js";

const stage = { name: "implementer", template: "afk.md" };

function config(takesInputArg: boolean): RunBinConfig {
  return {
    bin: takesInputArg ? "ralph-afk" : "ralph-ghafk",
    usage: takesInputArg ? "<plan-and-prd> <iterations>" : "<iterations>",
    desc: "test",
    stages: [stage],
    takesInputArg,
  };
}

afterEach(() => {
  runLoopMock.mockReset();
  checkAgentCliMock.mockReset();
  delete process.env.RALPH_AGENT;
  process.exitCode = undefined;
});

describe("runBin exit status", () => {
  it.each([
    ["no-more-tasks", undefined],
    ["cap", undefined],
    ["failed", 1],
    ["refused", 75],
  ])("maps a %s run to exit code %s", async (reason, code) => {
    runLoopMock.mockResolvedValue(reason);
    await runBin(["2"], config(false));
    expect(process.exitCode).toBe(code);
  });
});

describe("runBin agent forwarding", () => {
  it("forwards explicit Codex settings for ralph-afk", async () => {
    await runBin(
      ["--agent", "codex", "--codex-user-config", "plan.md", "2"],
      config(true)
    );
    expect(runLoopMock).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: "codex",
        codexUserConfig: true,
        inputs: "plan.md",
        iterations: 2,
      })
    );
  });

  it("forwards RALPH_AGENT for ralph-ghafk", async () => {
    process.env.RALPH_AGENT = "codex";
    await runBin(["2"], config(false));
    expect(runLoopMock).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: "codex",
        codexUserConfig: false,
        inputs: "",
        iterations: 2,
      })
    );
  });

  it("forwards --model and --effort", async () => {
    await runBin(["--model", "m", "--effort", "high", "2"], config(false));
    expect(runLoopMock).toHaveBeenCalledWith(
      expect.objectContaining({ model: "m", effort: "high" })
    );
  });

  it.each([
    [true, ["--agent", "codex", "--effort", "ultra", "plan.md", "2"]],
    [false, ["--agent", "codex", "--effort", "ultra", "2"]],
  ])("forwards Ultra through either bin", async (takesInputArg, argv) => {
    await runBin(argv, config(takesInputArg));
    expect(runLoopMock).toHaveBeenCalledWith(
      expect.objectContaining({ agent: "codex", effort: "ultra" })
    );
  });

  it("keeps Claude as the default", async () => {
    await runBin(["plan.md", "1"], config(true));
    expect(runLoopMock).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: "claude",
        codexUserConfig: false,
      })
    );
  });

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

  it("refuses a flag the parser rejects with exit 64 and the check's usage", async () => {
    await expect(
      runBin(["--check-agent", "--model"], config(false))
    ).resolves.toBeUndefined();
    expect(process.exitCode).toBe(64);
    expect(vi.mocked(console.error).mock.calls).toEqual([
      ["--model requires a value"],
      ["Usage: ralph-ghafk --check-agent [--agent <claude|codex>]"],
    ]);
    expect(checkAgentCliMock).not.toHaveBeenCalled();
  });

  it("refuses Codex user config with Claude with exit 64 and the check's usage", async () => {
    await expect(
      runBin(["--check-agent", "--codex-user-config"], config(true))
    ).resolves.toBeUndefined();
    expect(process.exitCode).toBe(64);
    expect(vi.mocked(console.error).mock.calls).toEqual([
      [
        "--codex-user-config requires Codex; select it with --agent codex or RALPH_AGENT=codex",
      ],
      ["Usage: ralph-afk --check-agent [--agent <claude|codex>]"],
    ]);
    expect(checkAgentCliMock).not.toHaveBeenCalled();
  });

  it("refuses an unsupported RALPH_AGENT with exit 64 and the check's usage", async () => {
    process.env.RALPH_AGENT = "bogus";
    await expect(
      runBin(["--check-agent"], config(false))
    ).resolves.toBeUndefined();
    expect(process.exitCode).toBe(64);
    expect(vi.mocked(console.error).mock.calls).toEqual([
      ['Unsupported agent "bogus"; expected "claude" or "codex"'],
      ["Usage: ralph-ghafk --check-agent [--agent <claude|codex>]"],
    ]);
    expect(checkAgentCliMock).not.toHaveBeenCalled();
  });

  it("still throws an unsupported RALPH_AGENT for a run", async () => {
    process.env.RALPH_AGENT = "bogus";
    await expect(runBin(["1"], config(false))).rejects.toThrow(
      'Unsupported agent "bogus"; expected "claude" or "codex"'
    );
    expect(process.exitCode).toBeUndefined();
    expect(runLoopMock).not.toHaveBeenCalled();
  });

  it("still throws a flag the parser rejects for a run", async () => {
    await expect(runBin(["--model"], config(false))).rejects.toThrow(
      "--model requires a value"
    );
    expect(process.exitCode).toBeUndefined();
  });

  it("lets --print-config win", async () => {
    await runBin(["--print-config", "--check-agent"], config(false));
    expect(checkAgentCliMock).not.toHaveBeenCalled();
    expect(written(stdout)).toContain("resolved config");
  });

  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)(
    "aborts the check on %s, exits %s and removes its handlers",
    async (name, code) => {
      const before = process.listenerCount(name);
      checkAgentCliMock.mockImplementation(
        async (_agent: string, _dir: string, signal: AbortSignal) => {
          const listeners = process.listeners(name);
          const onSignal = listeners[listeners.length - 1] as (
            signal: NodeJS.Signals
          ) => void;
          onSignal(name);
          expect(signal.aborted).toBe(true);
          throw Object.assign(new Error("aborted"), { name: "AbortError" });
        }
      );
      await runBin(["--check-agent"], config(false));
      expect(process.exitCode).toBe(code);
      expect(process.listenerCount(name)).toBe(before);
      expect(written(stdout) + written(stderr)).toBe("");
    }
  );
});
