import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { EOL, tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  getAgentAdapter,
  parseAgentName,
  resolveAgentSelection,
  resolveAgentTuning,
  SHARED_EFFORT_LEVELS,
  validateAgentTuning,
} from "../agents/index.js";
import {
  buildClaudeArgs,
  CLAUDE_HOME_VOLUME,
  DEFAULT_CLAUDE_MODEL,
  readHostClaudeModel,
  resolveClaudeModel,
  resolveModelArgs,
} from "../agents/claude.js";
import {
  buildCodexArgs,
  codexSetupScript,
  DEFAULT_CODEX_MODEL,
  diagnoseCodexFailure,
  DEFAULT_CODEX_REASONING_EFFORT,
  resolveCodexModel,
} from "../agents/codex.js";

const stage = {
  name: "implementer",
  template: "afk.md",
  permissionMode: "bypassPermissions",
};
const promptInstruction =
  "Read the full instructions from the file ./.ralph-tmp/prompt.md in the current workspace and execute them.";

describe("agent selection", () => {
  it("defaults to Claude", () => {
    expect(resolveAgentSelection(undefined, undefined)).toEqual({
      agent: "claude",
      source: "default",
    });
    expect(resolveAgentSelection(undefined, "   ")).toEqual({
      agent: "claude",
      source: "default",
    });
  });

  it("uses RALPH_AGENT when no explicit flag exists", () => {
    expect(resolveAgentSelection(undefined, " codex ")).toEqual({
      agent: "codex",
      source: "RALPH_AGENT",
    });
  });

  it("lets the explicit flag win over RALPH_AGENT", () => {
    expect(resolveAgentSelection("claude", "codex")).toEqual({
      agent: "claude",
      source: "--agent",
    });
  });

  it("rejects unsupported names", () => {
    expect(() => parseAgentName("gemini")).toThrow(
      'Unsupported agent "gemini"; expected "claude" or "codex"'
    );
  });
});

describe("Claude adapter", () => {
  // The default-path cases assume the opt-in is unset, whatever the shell exports.
  const ambientMcp = process.env.RALPH_CLAUDE_MCP;
  beforeEach(() => {
    delete process.env.RALPH_CLAUDE_MCP;
  });
  afterAll(() => {
    if (ambientMcp !== undefined) process.env.RALPH_CLAUDE_MCP = ambientMcp;
  });

  it("preserves model pass-through parsing", () => {
    expect(resolveModelArgs(undefined)).toEqual([]);
    expect(resolveModelArgs("   ")).toEqual([]);
    expect(resolveModelArgs(" opus ")).toEqual(["--model", "opus"]);
  });

  // The update runs in the same container as the stage so a fresh CLI is
  // in place before claude starts; `$0` is the claude argv the script execs.
  it("preserves the complete Claude argv", () => {
    expect(
      buildClaudeArgs(stage, ".ralph-tmp/prompt.md", ["--model", "opus"])
    ).toEqual([
      "bash",
      "-c",
      'claude update 1>&2 || true; exec "$0" "$@"',
      "claude",
      "--strict-mcp-config",
      "--disallowedTools",
      "mcp__*",
      "--verbose",
      "--print",
      "--output-format",
      "stream-json",
      "--permission-mode",
      "bypassPermissions",
      "--model",
      "opus",
      promptInstruction,
    ]);
  });

  it("declares only Claude credentials", () => {
    const adapter = getAgentAdapter("claude");
    expect(adapter.credentialMounts("/home/me")).toEqual([
      {
        hostPath: "/home/me/.claude",
        containerPath: "/home/agent/.claude",
      },
      {
        hostPath: "/home/me/.claude.json",
        containerPath: "/home/agent/.claude.json",
      },
    ]);
    expect(adapter.containerEnv).toEqual({
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    });
  });

  // --disallowedTools is variadic: right before the prompt it would swallow it.
  it.each([{ modelArgs: [] }, { modelArgs: ["--model", "opus"] }])(
    "keeps the prompt out of the denied tools with model args $modelArgs",
    ({ modelArgs }) => {
      const args = buildClaudeArgs(stage, ".ralph-tmp/prompt.md", modelArgs);
      expect(args).toContain("mcp__*");
      expect(args[args.indexOf("mcp__*") + 1]).toMatch(/^--/);
      expect(args.at(-1)).toBe(promptInstruction);
    }
  );

  describe("with RALPH_CLAUDE_MCP", () => {
    it("loads every MCP source when it is 1", () => {
      process.env.RALPH_CLAUDE_MCP = " 1 ";
      const args = buildClaudeArgs(stage, ".ralph-tmp/prompt.md", []);
      expect(args).not.toContain("--strict-mcp-config");
      expect(args).not.toContain("--disallowedTools");
      expect(getAgentAdapter("claude").containerEnv).toEqual({});
    });

    it.each(["", "0", "true"])("keeps MCP off when it is %j", (value) => {
      process.env.RALPH_CLAUDE_MCP = value;
      const args = buildClaudeArgs(stage, ".ralph-tmp/prompt.md", []);
      expect(args).toContain("--strict-mcp-config");
      expect(args).toContain("--disallowedTools");
      expect(getAgentAdapter("claude").containerEnv).toEqual({
        ENABLE_CLAUDEAI_MCP_SERVERS: "false",
      });
    });
  });

  // ~/.local holds the native installer's versions dir and launcher symlink;
  // one host-wide volume there is what makes the per-stage update cheap.
  it("keeps the updated CLI in a host-wide volume over ~/.local", () => {
    expect(getAgentAdapter("claude").volumeMounts()).toEqual([
      {
        name: CLAUDE_HOME_VOLUME,
        containerPath: "/home/agent/.local",
        labels: ["ralph.kind=claude-home"],
      },
    ]);
  });

  describe("with RALPH_CLAUDE_UPDATE=0", () => {
    const original = process.env.RALPH_CLAUDE_UPDATE;
    afterEach(() => {
      if (original === undefined) delete process.env.RALPH_CLAUDE_UPDATE;
      else process.env.RALPH_CLAUDE_UPDATE = original;
    });

    // Both go together: a volume mounted without the update would shadow a
    // fresher image with whatever it last cached.
    it("runs the image's claude directly and mounts no volume", () => {
      process.env.RALPH_CLAUDE_UPDATE = "0";
      const args = buildClaudeArgs(stage, ".ralph-tmp/prompt.md", []);
      expect(args[0]).toBe("claude");
      expect(args).not.toContain("bash");
      expect(getAgentAdapter("claude").volumeMounts()).toEqual([]);
    });
  });

  it("mounts the shipped skills where Claude discovers them", () => {
    expect(
      getAgentAdapter("claude").skillsMount("/pkg/templates/skills")
    ).toEqual({
      hostPath: "/pkg/templates/skills",
      containerPath: "/home/agent/ralph-skills/.claude/skills",
      readOnly: true,
    });
  });

  // --add-dir is variadic: placed last it would swallow the prompt positional
  // (the argv shape when --model is omitted under third-party routing).
  it("adds --add-dir before --verbose when the skills are mounted", () => {
    const args = getAgentAdapter("claude").buildCommand({
      stage,
      promptInstruction,
      rawModel: "opus",
      rawEffort: undefined,
      codexUserConfig: false,
      home: "",
      skillsMounted: true,
    });
    expect(args.slice(3, 10)).toEqual([
      "claude",
      "--add-dir",
      "/home/agent/ralph-skills",
      "--strict-mcp-config",
      "--disallowedTools",
      "mcp__*",
      "--verbose",
    ]);
    expect(args.at(-1)).toBe(promptInstruction);
  });

  it("omits --add-dir when the skills are not mounted", () => {
    const context = {
      stage,
      promptInstruction,
      rawModel: "opus",
      rawEffort: undefined,
      codexUserConfig: false,
      home: "",
    };
    expect(
      getAgentAdapter("claude").buildCommand({
        ...context,
        skillsMounted: false,
      })
    ).not.toContain("--add-dir");
    expect(getAgentAdapter("claude").buildCommand(context)).not.toContain(
      "--add-dir"
    );
  });
});

describe("Claude host model resolution", () => {
  const homes: string[] = [];

  const makeHome = (settingsJson?: string): string => {
    const home = mkdtempSync(join(tmpdir(), "ralph-claude-home-"));
    homes.push(home);
    if (settingsJson !== undefined) {
      mkdirSync(join(home, ".claude"), { recursive: true });
      writeFileSync(join(home, ".claude", "settings.json"), settingsJson);
    }
    return home;
  };

  afterEach(() => {
    while (homes.length > 0) {
      rmSync(homes.pop() as string, { recursive: true, force: true });
    }
  });

  it("reads the model the host /model picker stored", () => {
    const home = makeHome('{ "model": " claude-opus-5[1m] " }');
    expect(readHostClaudeModel(home)).toEqual({ model: "claude-opus-5[1m]" });
  });

  it("reports no model for missing or non-string settings", () => {
    expect(readHostClaudeModel("")).toEqual({});
    expect(readHostClaudeModel(makeHome())).toEqual({});
    expect(readHostClaudeModel(makeHome('{ "model": 5 }'))).toEqual({});
    expect(readHostClaudeModel(makeHome("{}"))).toEqual({});
  });

  it("skips blank models and the default sentinel", () => {
    expect(readHostClaudeModel(makeHome('{ "model": "  " }'))).toEqual({});
    expect(readHostClaudeModel(makeHome('{ "model": "default" }'))).toEqual({});
  });

  // A present-but-broken settings file must not look like "user chose
  // nothing": that would silently swap their model for Ralph's default, the
  // exact failure this resolution chain exists to prevent.
  it("distinguishes an unusable settings file from an absent one", () => {
    const home = makeHome("not json");
    const result = readHostClaudeModel(home);
    expect(result.model).toBeUndefined();
    expect(result.unreadable).toContain("invalid JSON");
    expect(readHostClaudeModel(makeHome()).unreadable).toBeUndefined();
  });

  // ANTHROPIC_MODEL in the settings env block reaches the container through
  // the bind-mounted settings file, and --model outranks it — so ignoring it
  // would silently override the user's own pin.
  it("honors env.ANTHROPIC_MODEL over the model key", () => {
    expect(
      readHostClaudeModel(
        makeHome(
          '{ "model": "claude-opus-5", "env": { "ANTHROPIC_MODEL": " claude-fable-5[1m] " } }'
        )
      )
    ).toEqual({ model: "claude-fable-5[1m]", providerFlag: undefined });
  });

  it("detects third-party provider routing in the settings env block", () => {
    expect(
      readHostClaudeModel(
        makeHome('{ "env": { "CLAUDE_CODE_USE_BEDROCK": "1" } }')
      )
    ).toEqual({ providerFlag: "CLAUDE_CODE_USE_BEDROCK" });
    expect(
      readHostClaudeModel(
        makeHome('{ "env": { "CLAUDE_CODE_USE_VERTEX": "true" } }')
      )
    ).toEqual({ providerFlag: "CLAUDE_CODE_USE_VERTEX" });
    expect(
      readHostClaudeModel(
        makeHome('{ "env": { "CLAUDE_CODE_USE_BEDROCK": "0" } }')
      )
    ).toEqual({ providerFlag: undefined });
  });

  // JSON invites unquoted `1` / `true`; missing a flag written that way would
  // pin a first-party model onto a Bedrock host and fail every stage.
  it("detects provider flags written as JSON numbers or booleans", () => {
    expect(
      readHostClaudeModel(
        makeHome('{ "env": { "CLAUDE_CODE_USE_BEDROCK": 1 } }')
      )
    ).toEqual({ providerFlag: "CLAUDE_CODE_USE_BEDROCK" });
    expect(
      readHostClaudeModel(
        makeHome('{ "env": { "CLAUDE_CODE_USE_VERTEX": true } }')
      )
    ).toEqual({ providerFlag: "CLAUDE_CODE_USE_VERTEX" });
    expect(
      readHostClaudeModel(
        makeHome('{ "env": { "CLAUDE_CODE_USE_BEDROCK": 0 } }')
      )
    ).toEqual({ providerFlag: undefined });
    expect(
      readHostClaudeModel(
        makeHome('{ "env": { "CLAUDE_CODE_USE_FOUNDRY": false } }')
      )
    ).toEqual({ providerFlag: undefined });
  });

  it("prefers RALPH_MODEL, then host settings, then the Ralph default", () => {
    expect(
      resolveClaudeModel(" claude-opus-5 ", { model: "claude-fable-5[1m]" })
    ).toEqual({ model: "claude-opus-5", modelSource: "RALPH_MODEL" });
    expect(
      resolveClaudeModel(undefined, { model: "claude-opus-5[1m]" })
    ).toEqual({ model: "claude-opus-5[1m]", modelSource: "host settings" });
    expect(resolveClaudeModel("   ", undefined)).toEqual({
      model: DEFAULT_CLAUDE_MODEL,
      modelSource: "Ralph default",
    });
  });

  // Bedrock and friends use provider-specific model IDs, so forcing a
  // first-party default would fail a setup that worked before.
  it("leaves model resolution to the container under third-party routing", () => {
    expect(
      resolveClaudeModel(undefined, {
        providerFlag: "CLAUDE_CODE_USE_BEDROCK",
      })
    ).toEqual({ modelSource: "host provider config" });
    expect(
      resolveClaudeModel("us.anthropic.claude-opus-4-8", {
        providerFlag: "CLAUDE_CODE_USE_BEDROCK",
      })
    ).toEqual({
      model: "us.anthropic.claude-opus-4-8",
      modelSource: "RALPH_MODEL",
    });
    expect(
      resolveClaudeModel(undefined, {
        model: "us.anthropic.claude-opus-4-8",
        providerFlag: "CLAUDE_CODE_USE_BEDROCK",
      })
    ).toEqual({
      model: "us.anthropic.claude-opus-4-8",
      modelSource: "host settings",
    });
  });

  // The constant is the whole safety net; referencing it everywhere else means
  // only this assertion would catch an accidental edit.
  it("pins the Ralph default model value", () => {
    expect(DEFAULT_CLAUDE_MODEL).toBe("claude-opus-5-5[1m]");
  });

  it("passes the host-selected model to the sandbox argv", () => {
    const home = makeHome('{ "model": "claude-opus-5[1m]" }');
    const args = getAgentAdapter("claude").buildCommand({
      stage,
      promptInstruction,
      rawModel: undefined,
      rawEffort: undefined,
      codexUserConfig: false,
      home,
    });
    expect(args).toEqual(
      buildClaudeArgs(stage, ".ralph-tmp/prompt.md", [
        "--model",
        "claude-opus-5[1m]",
      ])
    );
  });

  it("lets RALPH_MODEL override the host settings model in argv", () => {
    const home = makeHome('{ "model": "claude-fable-5[1m]" }');
    const args = getAgentAdapter("claude").buildCommand({
      stage,
      promptInstruction,
      rawModel: " claude-opus-5 ",
      rawEffort: undefined,
      codexUserConfig: false,
      home,
    });
    expect(args).toContain("--model");
    expect(args[args.indexOf("--model") + 1]).toBe("claude-opus-5");
  });

  // The host /model picker deletes the `model` key when its "(default)" entry
  // is chosen, so an unpinned sandbox would fall back to the frozen image
  // CLI's own default (observed: claude-opus-4-8[1m]). Ralph must always send
  // --model so the container can never silently run an older model.
  it("falls back to the Ralph default instead of the sandbox CLI default", () => {
    const homes = [
      makeHome(), // no settings.json at all
      makeHome("{}"), // settings.json without a model key ("(default)" pick)
      makeHome('{ "model": "default" }'),
    ];
    for (const home of homes) {
      const args = getAgentAdapter("claude").buildCommand({
        stage,
        promptInstruction,
        rawModel: undefined,
        rawEffort: undefined,
        codexUserConfig: false,
        home,
      });
      expect(args).toContain("--model");
      expect(args[args.indexOf("--model") + 1]).toBe(DEFAULT_CLAUDE_MODEL);
    }
  });

  it("omits --model when host settings route to a third-party provider", () => {
    const args = getAgentAdapter("claude").buildCommand({
      stage,
      promptInstruction,
      rawModel: undefined,
      rawEffort: undefined,
      codexUserConfig: false,
      home: makeHome('{ "env": { "CLAUDE_CODE_USE_BEDROCK": "1" } }'),
    });
    expect(args).not.toContain("--model");
  });

  it("honors a provider-managed attempt snapshot without rereading host settings", () => {
    const home = makeHome('{ "model": "changed-after-snapshot" }');
    const args = getAgentAdapter("claude").buildCommand({
      stage,
      promptInstruction,
      rawModel: undefined,
      rawEffort: undefined,
      codexUserConfig: false,
      home,
      configSnapshot: {
        modelSource: "host provider config",
        effortSource: "Claude CLI default",
      },
    });

    expect(args).not.toContain("--model");
    expect(args).not.toContain("changed-after-snapshot");
  });

  it("sends --effort after --model and right before the prompt", () => {
    const args = getAgentAdapter("claude").buildCommand({
      stage,
      promptInstruction,
      rawModel: "claude-opus-5",
      rawEffort: "xhigh",
      codexUserConfig: false,
      home: makeHome(),
    });
    expect(args.slice(-5)).toEqual([
      "--model",
      "claude-opus-5",
      "--effort",
      "xhigh",
      promptInstruction,
    ]);
  });

  it("sends no --effort when none was tuned", () => {
    const args = getAgentAdapter("claude").buildCommand({
      stage,
      promptInstruction,
      rawModel: "claude-opus-5",
      rawEffort: undefined,
      codexUserConfig: false,
      home: makeHome(),
    });
    expect(args).not.toContain("--effort");
  });

  // Third-party routing drops --model, so --effort becomes the last flag
  // before the prompt positional — and --add-dir, being variadic, must still
  // lead or it would swallow that prompt.
  it("sends --effort with no --model under third-party routing", () => {
    const args = getAgentAdapter("claude").buildCommand({
      stage,
      promptInstruction,
      rawModel: undefined,
      rawEffort: "max",
      codexUserConfig: false,
      home: makeHome('{ "env": { "CLAUDE_CODE_USE_BEDROCK": "1" } }'),
      skillsMounted: true,
    });
    expect(args).not.toContain("--model");
    expect(args.slice(-3)).toEqual(["--effort", "max", promptInstruction]);
    expect(args.indexOf("--add-dir")).toBe(args.indexOf("claude") + 1);
  });
});

describe("agent tuning", () => {
  const env = (extra: Record<string, string>): NodeJS.ProcessEnv => extra;

  it("prefers the flag, then the agent's variable, then the generic one", () => {
    expect(
      resolveAgentTuning(
        "codex",
        { effort: "low" },
        env({ RALPH_CODEX_EFFORT: "high", RALPH_EFFORT: "max" })
      ).effort
    ).toEqual({ value: "low", source: "--effort" });
    expect(
      resolveAgentTuning(
        "codex",
        {},
        env({ RALPH_CODEX_EFFORT: "high", RALPH_EFFORT: "max" })
      ).effort
    ).toEqual({ value: "high", source: "RALPH_CODEX_EFFORT" });
    expect(
      resolveAgentTuning("codex", {}, env({ RALPH_EFFORT: "max" })).effort
    ).toEqual({ value: "max", source: "RALPH_EFFORT" });
  });

  it("ignores the other agent's variables", () => {
    expect(
      resolveAgentTuning(
        "codex",
        {},
        env({ RALPH_CLAUDE_MODEL: "claude-opus-5", RALPH_CLAUDE_EFFORT: "max" })
      )
    ).toEqual({});
    expect(
      resolveAgentTuning(
        "claude",
        {},
        env({ RALPH_CODEX_MODEL: "gpt-5.6-sol", RALPH_CODEX_EFFORT: "ultra" })
      )
    ).toEqual({});
  });

  it("trims values and counts a blank one as unset", () => {
    expect(
      resolveAgentTuning(
        "claude",
        { model: "  " },
        env({ RALPH_CLAUDE_MODEL: "\t\n", RALPH_MODEL: "  claude-opus-5  " })
      ).model
    ).toEqual({ value: "claude-opus-5", source: "RALPH_MODEL" });
  });

  it("resolves model and effort independently", () => {
    expect(
      resolveAgentTuning(
        "claude",
        { effort: "max" },
        env({ RALPH_MODEL: "claude-opus-5" })
      )
    ).toEqual({
      model: { value: "claude-opus-5", source: "RALPH_MODEL" },
      effort: { value: "max", source: "--effort" },
    });
  });

  it("resolves Codex Ultra with trimming, precedence, and blank fallthrough", () => {
    expect(
      resolveAgentTuning(
        "codex",
        { effort: "low" },
        env({ RALPH_CODEX_EFFORT: " ultra " })
      ).effort
    ).toEqual({ value: "low", source: "--effort" });
    expect(
      resolveAgentTuning(
        "codex",
        { effort: "  " },
        env({ RALPH_CODEX_EFFORT: " ultra " })
      ).effort
    ).toEqual({ value: "ultra", source: "RALPH_CODEX_EFFORT" });
  });
});

describe("agent tuning validation", () => {
  const fromFlag = (value: string) => ({
    effort: { value, source: "--effort" },
  });

  it("accepts every level each adapter declares", () => {
    for (const agent of ["claude", "codex"] as const) {
      for (const level of getAgentAdapter(agent).effortLevels) {
        expect(validateAgentTuning(agent, fromFlag(level))).toBeUndefined();
      }
    }
  });

  it("accepts explicit Ultra for Codex", () => {
    expect(validateAgentTuning("codex", fromFlag("ultra"))).toBeUndefined();
  });

  it("keeps Ultra Codex-specific", () => {
    expect(validateAgentTuning("claude", fromFlag("ultra"))).toBe(
      "--effort=ultra is not a claude effort level; expected one of low|medium|high|xhigh|max"
    );
    for (const agent of ["claude", "codex"] as const) {
      expect(
        validateAgentTuning(agent, {
          effort: { value: "ultra", source: "RALPH_EFFORT" },
        })
      ).toBe(
        "RALPH_EFFORT=ultra is not an effort level every agent accepts; expected one of low|medium|high|xhigh|max; set RALPH_CODEX_EFFORT=ultra for a codex effort level"
      );
    }
  });

  it("accepts a tuning with no effort, and never checks the model", () => {
    expect(validateAgentTuning("claude", {})).toBeUndefined();
    expect(
      validateAgentTuning("claude", {
        model: { value: "no-such-model", source: "--model" },
      })
    ).toBeUndefined();
  });

  // ultracode starts workflow orchestration, which an unattended stage cannot
  // steer — so it is deliberately absent from the Claude list.
  it("rejects ultracode for Claude, naming the flag and the levels", () => {
    expect(validateAgentTuning("claude", fromFlag("ultracode"))).toBe(
      "--effort=ultracode is not a claude effort level; expected one of low|medium|high|xhigh|max"
    );
  });

  it("checks a per-agent variable against that agent's own levels (B)", () => {
    expect(
      validateAgentTuning("codex", {
        effort: { value: "ultracode", source: "RALPH_CODEX_EFFORT" },
      })
    ).toBe(
      "RALPH_CODEX_EFFORT=ultracode is not a codex effort level; expected one of none|minimal|low|medium|high|xhigh|max|ultra"
    );
    expect(
      validateAgentTuning("codex", {
        effort: { value: "none", source: "RALPH_CODEX_EFFORT" },
      })
    ).toBeUndefined();
  });

  // The gate on SHARED_EFFORT_LEVELS: Claude's five levels are a strict subset
  // of Codex's seven, so every Claude-side assertion here reads the same if the
  // intersection were never computed. Mutation: replace the intersection with
  // `getAgentAdapter(agent).effortLevels` — this case must go red.
  it("rejects a Codex-only level from the generic variable, with the hint (A1)", () => {
    expect(
      validateAgentTuning("codex", {
        effort: { value: "none", source: "RALPH_EFFORT" },
      })
    ).toBe(
      "RALPH_EFFORT=none is not an effort level every agent accepts; expected one of low|medium|high|xhigh|max; set RALPH_CODEX_EFFORT=none for a codex effort level"
    );
  });

  it("drops the hint when no adapter accepts the level (A2)", () => {
    expect(
      validateAgentTuning("codex", {
        effort: { value: "turbo", source: "RALPH_EFFORT" },
      })
    ).toBe(
      "RALPH_EFFORT=turbo is not an effort level every agent accepts; expected one of low|medium|high|xhigh|max"
    );
  });

  it("shares only the levels every adapter declares", () => {
    expect([...SHARED_EFFORT_LEVELS]).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });
});

describe("Codex adapter", () => {
  it("resolves the isolated Sol/high default", () => {
    expect(resolveCodexModel(undefined, undefined, false)).toEqual({
      model: DEFAULT_CODEX_MODEL,
      modelSource: "Ralph default",
      reasoningEffort: DEFAULT_CODEX_REASONING_EFFORT,
      reasoningSource: "Ralph default",
    });
  });

  it("leaves model and effort to inherited user config", () => {
    expect(resolveCodexModel(undefined, undefined, true)).toEqual({
      modelSource: "user config",
      reasoningSource: "user config",
    });
  });

  it("resolves an explicit model with the Ralph high default", () => {
    expect(resolveCodexModel(" gpt-custom ", undefined, false)).toEqual({
      model: "gpt-custom",
      modelSource: "explicit",
      reasoningEffort: DEFAULT_CODEX_REASONING_EFFORT,
      reasoningSource: "Ralph default",
    });
    expect(resolveCodexModel(" gpt-custom ", undefined, true)).toEqual({
      model: "gpt-custom",
      modelSource: "explicit",
      reasoningSource: "user config",
    });
  });

  it("resolves an explicit effort over both defaults", () => {
    expect(resolveCodexModel(undefined, " minimal ", false)).toEqual({
      model: DEFAULT_CODEX_MODEL,
      modelSource: "Ralph default",
      reasoningEffort: "minimal",
      reasoningSource: "explicit",
    });
    expect(resolveCodexModel(undefined, "minimal", true)).toEqual({
      modelSource: "user config",
      reasoningEffort: "minimal",
      reasoningSource: "explicit",
    });
  });

  // CODEX_HOME lives inside the container; the setup script copies credentials
  // from the read-only staging mount before exec'ing codex ($0="codex",
  // $@=rest). A bind-mounted CODEX_HOME breaks on Docker Desktop for Windows
  // (EPERM on the unix socket / symlinks Codex creates at startup).
  const setupScript =
    'mkdir -p "$CODEX_HOME"; ' +
    'if [ -n "$NPM_CONFIG_PREFIX" ] && command -v flock >/dev/null && timeout -k 1 1 true >/dev/null 2>&1; then ' +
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
    'timeout -k 10 240 npm install -g "@openai/codex@$want" 1>&2; rc=$?; ' +
    "if ! v=$(timeout -k 5 10 codex --version 2>/dev/null); then " +
    'case $rc in 0) why="npm exit 0: the release may still be publishing its platform package"; when="in a few minutes" ;; ' +
    '124) why="npm install -g ran past 240 s"; when="once the npm registry answers" ;; ' +
    '*) why="npm exit $rc"; when="once the npm registry answers" ;; esac; ' +
    'echo "ralph: the Codex CLI in volume ralph-codex-cli does not start after npm install -g @openai/codex@$want ($why); rerun $when, or remove the volume when no Ralph run uses it: docker volume rm ralph-codex-cli" >&2; ' +
    "exit 78; " +
    "fi; " +
    'if [ -n "$prev" ]; then ' +
    'echo "ralph: codex update left the Codex CLI in volume ralph-codex-cli unable to start; rolled back to $v" >&2; ' +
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
    "else codex update 1>&2 || true; fi; " +
    "for f in auth.json config.toml AGENTS.md; do " +
    'if [ -f "/mnt/codex-creds/$f" ]; then cp "/mnt/codex-creds/$f" "$CODEX_HOME/"; fi; ' +
    "done; " +
    'exec "$0" "$@"';

  it("builds isolated default args", () => {
    expect(
      buildCodexArgs({
        stage,
        promptInstruction,
        rawModel: undefined,
        rawEffort: undefined,
        codexUserConfig: false,
        home: "",
      })
    ).toEqual([
      "bash",
      "-c",
      setupScript,
      "codex",
      "exec",
      "--json",
      "--ephemeral",
      "--dangerously-bypass-approvals-and-sandbox",
      "--ignore-user-config",
      "--model",
      "gpt-6-sol",
      "-c",
      'model_reasoning_effort="high"',
      promptInstruction,
    ]);
  });

  it("builds inherited-config args without model overrides", () => {
    expect(
      buildCodexArgs({
        stage,
        promptInstruction,
        rawModel: undefined,
        rawEffort: undefined,
        codexUserConfig: true,
        home: "",
      })
    ).toEqual([
      "bash",
      "-c",
      setupScript,
      "codex",
      "exec",
      "--json",
      "--ephemeral",
      "--dangerously-bypass-approvals-and-sandbox",
      promptInstruction,
    ]);
  });

  it("builds explicit-model args with the high default", () => {
    expect(
      buildCodexArgs({
        stage,
        promptInstruction,
        rawModel: " gpt-custom ",
        rawEffort: undefined,
        codexUserConfig: false,
        home: "",
      })
    ).toEqual([
      "bash",
      "-c",
      setupScript,
      "codex",
      "exec",
      "--json",
      "--ephemeral",
      "--dangerously-bypass-approvals-and-sandbox",
      "--ignore-user-config",
      "--model",
      "gpt-custom",
      "-c",
      'model_reasoning_effort="high"',
      promptInstruction,
    ]);
  });

  it("builds explicit-effort args", () => {
    expect(
      buildCodexArgs({
        stage,
        promptInstruction,
        rawModel: undefined,
        rawEffort: "xhigh",
        codexUserConfig: false,
        home: "",
      })
    ).toEqual([
      "bash",
      "-c",
      setupScript,
      "codex",
      "exec",
      "--json",
      "--ephemeral",
      "--dangerously-bypass-approvals-and-sandbox",
      "--ignore-user-config",
      "--model",
      DEFAULT_CODEX_MODEL,
      "-c",
      'model_reasoning_effort="xhigh"',
      promptInstruction,
    ]);
  });

  it("passes Ultra through exactly in isolated mode", () => {
    const args = buildCodexArgs({
      stage,
      promptInstruction,
      rawModel: "gpt-future",
      rawEffort: "ultra",
      codexUserConfig: false,
      home: "",
    });
    expect(args).toContain("--ignore-user-config");
    expect(args.slice(args.indexOf("--model"), -1)).toEqual([
      "--model",
      "gpt-future",
      "-c",
      'model_reasoning_effort="ultra"',
    ]);
  });

  it("sends an explicit effort and no model under --codex-user-config", () => {
    expect(
      buildCodexArgs({
        stage,
        promptInstruction,
        rawModel: undefined,
        rawEffort: "low",
        codexUserConfig: true,
        home: "",
      })
    ).toEqual([
      "bash",
      "-c",
      setupScript,
      "codex",
      "exec",
      "--json",
      "--ephemeral",
      "--dangerously-bypass-approvals-and-sandbox",
      "-c",
      'model_reasoning_effort="low"',
      promptInstruction,
    ]);
  });

  it("passes Ultra through without a model under --codex-user-config", () => {
    const args = buildCodexArgs({
      stage,
      promptInstruction,
      rawModel: undefined,
      rawEffort: "ultra",
      codexUserConfig: true,
      home: "",
    });
    expect(args).not.toContain("--ignore-user-config");
    expect(args).not.toContain("--model");
    expect(args.slice(-3)).toEqual([
      "-c",
      'model_reasoning_effort="ultra"',
      promptInstruction,
    ]);
  });

  it("caches the updated CLI in a named volume", () => {
    expect(getAgentAdapter("codex").volumeMounts()).toEqual([
      {
        name: "ralph-codex-cli",
        containerPath: "/home/agent/.npm-global",
        labels: ["ralph.kind=codex-cli"],
      },
    ]);
  });

  describe("with RALPH_CODEX_UPDATE=0", () => {
    const original = process.env.RALPH_CODEX_UPDATE;
    afterEach(() => {
      if (original === undefined) delete process.env.RALPH_CODEX_UPDATE;
      else process.env.RALPH_CODEX_UPDATE = original;
    });

    // Both go together: a volume mounted without the update would shadow a
    // fresher image with whatever it last cached.
    it("skips the update step and mounts no volume", () => {
      process.env.RALPH_CODEX_UPDATE = "0";
      const args = buildCodexArgs({
        stage,
        promptInstruction,
        rawModel: undefined,
        rawEffort: undefined,
        codexUserConfig: false,
        home: "",
      });
      expect(args[2]).not.toContain("codex update");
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

  it("declares only Codex credentials and CODEX_HOME", () => {
    const adapter = getAgentAdapter("codex");
    expect(adapter.credentialMounts("/home/me")).toEqual([
      {
        hostPath: "/home/me/.codex",
        containerPath: "/mnt/codex-creds",
        readOnly: true,
      },
    ]);
    expect(adapter.containerEnv).toEqual({
      CODEX_HOME: "/home/agent/.codex",
    });
  });

  it("mounts the shipped skills where Codex discovers them", () => {
    expect(
      getAgentAdapter("codex").skillsMount("/pkg/templates/skills")
    ).toEqual({
      hostPath: "/pkg/templates/skills",
      containerPath: "/home/agent/.agents/skills",
      readOnly: true,
    });
  });

  // Codex scans $HOME/.agents/skills on its own; the mount alone is enough.
  it("builds the same argv whether or not the skills are mounted", () => {
    const context = {
      stage,
      promptInstruction,
      rawModel: undefined,
      rawEffort: undefined,
      codexUserConfig: false,
      home: "",
    };
    expect(buildCodexArgs({ ...context, skillsMounted: true })).toEqual(
      buildCodexArgs({ ...context, skillsMounted: false })
    );
  });
});

// The real setup script under bash, with stub `codex` and `npm`. The stub
// codex lives in the volume's bin, as the real one does, so the repair's
// `rm -rf` removes it and only the stub npm puts it back. Stub state lives in
// files: `state` is the installed CLI (a version, `broken`: the launcher
// throws, `loud`: it prints a line on stdout and exits 1, or `hangs`: it never
// answers, so only a cut keeps it from logging `hung`), `update` what
// `codex update` installs (a version, `broken` or `fail`), `registry` how npm
// answers (`up`, `down`, or `lagging`: exit 0 without the platform package),
// `latest` what npm installs for `@latest` (a version or `hangs`).
// Both stubs log the lock if they run without it. Linux only: the script needs
// flock and timeout, and bash on a Windows PATH may be WSL's.
const CODEX_STUB = [
  "#!/usr/bin/env bash",
  'lock="$NPM_CONFIG_PREFIX/.ralph-codex-update.lock"',
  'state=$(cat "$STUB/state")',
  'if [ "$1" != --version ]; then echo "$1" >> "$STUB/calls"; fi',
  'if [ "$state" = broken ]; then',
  '  echo "Error: Missing optional dependency @openai/codex-linux-x64." >&2',
  "  exit 1",
  "fi",
  'if [ "$state" = loud ]; then echo "node: launcher failed"; exit 1; fi',
  'if [ "$state" = hangs ]; then echo "hung $1" >> "$STUB/calls"; exit 1; fi',
  'if [ "$1" = --version ]; then echo "codex-cli $state"; exit 0; fi',
  'if [ "$1" = update ]; then',
  '  echo "codex update report"',
  '  if [ -n "$NPM_CONFIG_PREFIX" ] && command -v flock >/dev/null && flock -n "$lock" true; then echo "update unlocked" >> "$STUB/calls"; fi',
  '  for left in "$NPM_CONFIG_PREFIX"/lib/node_modules/@openai/.codex-*; do',
  '    if [ -e "$left" ]; then echo "npm error ENOTEMPTY" >&2; exit 1; fi',
  "  done",
  '  next=$(cat "$STUB/update")',
  '  if [ "$next" = fail ]; then exit 1; fi',
  '  echo "$next" > "$STUB/state"',
  "  exit 0",
  "fi",
  'if [ -n "$NPM_CONFIG_PREFIX" ] && command -v flock >/dev/null && ! flock -n "$lock" true; then echo "exec locked" >> "$STUB/calls"; fi',
  'echo "EXEC $*"',
  "",
].join(EOL);

const NPM_STUB = [
  "#!/usr/bin/env bash",
  'echo "npm report"',
  'echo "$*" >> "$STUB/npm.log"',
  'if flock -n "$NPM_CONFIG_PREFIX/.ralph-codex-update.lock" true; then echo "npm unlocked" >> "$STUB/npm.log"; fi',
  'for left in "$NPM_CONFIG_PREFIX"/lib/node_modules/@openai/codex "$NPM_CONFIG_PREFIX"/lib/node_modules/@openai/.codex-* "$NPM_CONFIG_PREFIX"/bin/codex; do',
  '  if [ -e "$left" ]; then echo "npm left $(basename "$left")" >> "$STUB/npm.log"; fi',
  "done",
  'registry=$(cat "$STUB/registry")',
  'if [ "$registry" = down ]; then echo "npm error network" >&2; exit 1; fi',
  'cp "$STUB/codex" "$NPM_CONFIG_PREFIX/bin/codex"',
  'if [ "$registry" = lagging ]; then echo broken > "$STUB/state"; exit 0; fi',
  "want=${3#@openai/codex@}",
  'if [ "$want" = latest ]; then want=$(cat "$STUB/latest"); fi',
  'echo "$want" > "$STUB/state"',
  "",
].join(EOL);

// Stands in for flock when another stage holds the lock past the wait: the
// script's `-w` wait fails as a timeout would, and the stubs' own lock probes
// still reach the real flock.
const BUSY_FLOCK_STUB = [
  "#!/usr/bin/env bash",
  'if [ "$1" = -w ]; then exit 1; fi',
  'exec /usr/bin/flock "$@"',
  "",
].join(EOL);

// Stands in for `timeout -k <grace> <limit> <command>`: the npm step named in
// `$STUB/hang` is cut as if it ran past 240 s (a cut `codex update` leaves the
// launcher without its native package), a `codex --version` of a CLI that
// `hangs` is cut at its 10 s, and every other command runs.
const HANG_TIMEOUT_STUB = [
  "#!/usr/bin/env bash",
  "limit=$3",
  "shift 3",
  'if [ "$limit" = 240 ] && [ "$1" = "$(cat "$STUB/hang")" ]; then',
  '  if [ "$1" = codex ]; then echo broken > "$STUB/state"; fi',
  '  echo "timeout $1" >> "$STUB/calls"',
  "  exit 124",
  "fi",
  'if [ "$limit" = 10 ] && [ "$2" = --version ] && [ "$(cat "$STUB/state")" = hangs ]; then',
  '  echo "timeout $1 $2" >> "$STUB/calls"',
  "  exit 124",
  "fi",
  'exec "$@"',
  "",
].join(EOL);

// Stands in for an old BusyBox `timeout`, which rejects `-k`.
const NO_KILL_TIMEOUT_STUB = [
  "#!/usr/bin/env bash",
  'if [ "$1" = -k ]; then exit 125; fi',
  "shift",
  'exec "$@"',
  "",
].join(EOL);

describe.skipIf(process.platform !== "linux")(
  "Codex setup script under bash",
  () => {
    const roots: string[] = [];
    afterEach(() => {
      for (const root of roots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
      }
    });

    type Volume = {
      state: string;
      update?: string;
      registry?: "up" | "down" | "lagging";
      /** `hangs`: npm's latest release never answers `codex --version`. */
      latest?: "hangs";
      /** npm's `.codex-*` directory left by an install killed halfway. */
      leftover?: boolean;
      /** false: an image without the agent-owned npm prefix. */
      prefix?: boolean;
      /** false: an image without flock. */
      flock?: boolean;
      /** false: an image with flock but without timeout; `rejects -k`: an
       * image whose timeout rejects `-k`. */
      timeout?: false | "rejects -k";
      /** Another stage holds the update lock past the 600 s wait. */
      busy?: boolean;
      /** The npm step that runs past its 240 s cut. */
      hang?: "codex" | "npm";
      /** A directory where the lock file goes, so it cannot be opened. */
      lockDir?: boolean;
    };

    function runSetup(volume: Volume) {
      const root = mkdtempSync(join(tmpdir(), "ralph-codex-setup-"));
      roots.push(root);
      const stub = join(root, "stub");
      const tools = join(root, "tools");
      const system = join(root, "system");
      const prefix = join(root, "prefix");
      const scope = join(prefix, "lib", "node_modules", "@openai");
      mkdirSync(stub);
      mkdirSync(tools);
      mkdirSync(system);
      mkdirSync(join(prefix, "bin"), { recursive: true });
      mkdirSync(join(scope, "codex"), { recursive: true });
      if (volume.leftover) mkdirSync(join(scope, ".codex-3VTs2Vhq"));
      const lock = join(prefix, ".ralph-codex-update.lock");
      if (volume.lockDir) mkdirSync(lock);
      const tool = (name: string, body: string) => {
        writeFileSync(join(tools, name), body);
        chmodSync(join(tools, name), 0o755);
      };
      writeFileSync(join(stub, "codex"), CODEX_STUB);
      chmodSync(join(stub, "codex"), 0o755);
      tool("npm", NPM_STUB);
      if (volume.busy) tool("flock", BUSY_FLOCK_STUB);
      if (
        volume.hang ||
        volume.state === "hangs" ||
        volume.latest === "hangs"
      ) {
        tool("timeout", HANG_TIMEOUT_STUB);
      }
      if (volume.timeout === "rejects -k") {
        tool("timeout", NO_KILL_TIMEOUT_STUB);
      }
      const codex =
        volume.prefix === false
          ? join(tools, "codex")
          : join(prefix, "bin", "codex");
      copyFileSync(join(stub, "codex"), codex);
      chmodSync(codex, 0o755);
      writeFileSync(join(stub, "state"), volume.state);
      writeFileSync(join(stub, "update"), volume.update ?? "fail");
      writeFileSync(join(stub, "registry"), volume.registry ?? "up");
      writeFileSync(join(stub, "latest"), volume.latest ?? "0.177.3");
      writeFileSync(join(stub, "hang"), volume.hang ?? "");
      // Without flock or timeout the system directories cannot be on PATH, so
      // only the commands the plain update path runs are linked in, plus the
      // `true` the timeout gate and the stubs' lock probes run, and whichever
      // of flock and timeout the image has, so each case lacks only one.
      const linked = ["bash", "cat", "mkdir", "true"];
      if (volume.flock !== false) linked.push("flock");
      if (volume.timeout !== false) linked.push("timeout");
      for (const name of linked) {
        const found = spawnSync("bash", ["-c", `type -P ${name}`], {
          encoding: "utf8",
        }).stdout.trim();
        symlinkSync(found, join(system, name));
      }
      // Built from scratch: the sandbox's own NPM_CONFIG_PREFIX holds a real
      // Codex install that the repair must never reach.
      const env: Record<string, string> = {
        PATH: [
          join(prefix, "bin"),
          tools,
          ...(volume.flock === false || volume.timeout === false
            ? [system]
            : ["/usr/bin", "/bin"]),
        ].join(":"),
        STUB: stub,
        CODEX_HOME: join(root, "codex-home"),
      };
      if (volume.prefix !== false) env.NPM_CONFIG_PREFIX = prefix;
      const result = spawnSync(
        "bash",
        ["-c", codexSetupScript(), "codex", "exec", "--json", "go"],
        { env, encoding: "utf8" }
      );
      const lines = (name: string) =>
        existsSync(join(stub, name))
          ? readFileSync(join(stub, name), "utf8").split(EOL).filter(Boolean)
          : [];
      return {
        status: result.status,
        stdout: result.stdout,
        lastError: result.stderr.trimEnd().split(EOL).at(-1),
        errors: result.stderr.trimEnd().split(EOL),
        calls: lines("calls"),
        npm: lines("npm.log"),
        state: readFileSync(join(stub, "state"), "utf8").trim(),
        leftover: existsSync(join(scope, ".codex-3VTs2Vhq")),
        lockFile: existsSync(lock),
        lock,
      };
    }

    const exec = "EXEC exec --json go" + EOL;

    it("updates a working CLI without npm and execs it unlocked", () => {
      const run = runSetup({ state: "0.156.1", update: "0.177.3" });
      expect(run.status).toBe(0);
      expect(run.stdout).toBe(exec);
      expect(run.calls).toEqual(["update", "exec"]);
      expect(run.npm).toEqual([]);
      expect(run.state).toBe("0.177.3");
      expect(run.lastError).toBe(
        "ralph: Codex CLI in volume ralph-codex-cli: codex-cli 0.177.3 (codex update exit 0)"
      );
    });

    it("keeps a working CLI when the update fails", () => {
      const run = runSetup({ state: "0.156.1", update: "fail" });
      expect(run.status).toBe(0);
      expect(run.stdout).toBe(exec);
      expect(run.calls).toEqual(["update", "exec"]);
      expect(run.npm).toEqual([]);
      expect(run.state).toBe("0.156.1");
      expect(run.lastError).toBe(
        "ralph: Codex CLI in volume ralph-codex-cli: codex-cli 0.156.1 (codex update exit 1)"
      );
    });

    it("clears a killed install's leftover so the update runs", () => {
      const run = runSetup({
        state: "0.156.1",
        update: "0.177.3",
        leftover: true,
      });
      expect(run.status).toBe(0);
      expect(run.stdout).toBe(exec);
      expect(run.calls).toEqual(["update", "exec"]);
      expect(run.npm).toEqual([]);
      expect(run.state).toBe("0.177.3");
      expect(run.leftover).toBe(false);
      expect(run.lastError).toBe(
        "ralph: Codex CLI in volume ralph-codex-cli: codex-cli 0.177.3 (codex update exit 0)"
      );
    });

    it("reinstalls the latest CLI over a launcher that throws", () => {
      const run = runSetup({ state: "broken", update: "0.177.3" });
      expect(run.status).toBe(0);
      expect(run.stdout).toBe(exec);
      expect(run.calls).toEqual(["exec"]);
      expect(run.npm).toEqual(["install -g @openai/codex@latest"]);
      expect(run.lastError).toBe(
        "ralph: repaired the Codex CLI in volume ralph-codex-cli: codex-cli 0.177.3"
      );
    });

    it("reinstalls the latest CLI over a launcher that prints and exits 1", () => {
      const run = runSetup({ state: "loud", update: "0.177.3" });
      expect(run.status).toBe(0);
      expect(run.stdout).toBe(exec);
      expect(run.calls).toEqual(["exec"]);
      expect(run.npm).toEqual(["install -g @openai/codex@latest"]);
      expect(run.lastError).toBe(
        "ralph: repaired the Codex CLI in volume ralph-codex-cli: codex-cli 0.177.3"
      );
    });

    it("counts a codex --version cut at 10 s as a CLI that does not start", () => {
      const run = runSetup({ state: "hangs", update: "0.177.3" });
      expect(run.status).toBe(0);
      expect(run.stdout).toBe(exec);
      expect(run.calls).toEqual([
        "timeout codex --version",
        "timeout codex --version",
        "exec",
      ]);
      expect(run.npm).toEqual(["install -g @openai/codex@latest"]);
      expect(run.lastError).toBe(
        "ralph: repaired the Codex CLI in volume ralph-codex-cli: codex-cli 0.177.3"
      );
    });

    it("rolls back to the version that started when the update breaks it", () => {
      const run = runSetup({ state: "0.156.1", update: "broken" });
      expect(run.status).toBe(0);
      expect(run.stdout).toBe(exec);
      expect(run.calls).toEqual(["update", "exec"]);
      expect(run.npm).toEqual(["install -g @openai/codex@0.156.1"]);
      expect(run.state).toBe("0.156.1");
      expect(run.lastError).toBe(
        "ralph: codex update left the Codex CLI in volume ralph-codex-cli unable to start; rolled back to codex-cli 0.156.1"
      );
    });

    it("cuts an update that runs past 240 s and rolls back", () => {
      const run = runSetup({
        state: "0.156.1",
        update: "0.177.3",
        hang: "codex",
      });
      expect(run.status).toBe(0);
      expect(run.stdout).toBe(exec);
      expect(run.calls).toEqual(["timeout codex", "exec"]);
      expect(run.npm).toEqual(["install -g @openai/codex@0.156.1"]);
      expect(run.state).toBe("0.156.1");
      expect(run.lastError).toBe(
        "ralph: codex update left the Codex CLI in volume ralph-codex-cli unable to start; rolled back to codex-cli 0.156.1"
      );
    });

    it("stops with exit 78 and one line when npm cannot reach the registry", () => {
      const run = runSetup({ state: "broken", registry: "down" });
      expect(run.status).toBe(78);
      expect(run.stdout).toBe("");
      expect(run.calls).toEqual([]);
      expect(run.npm).toEqual(["install -g @openai/codex@latest"]);
      expect(run.lastError).toBe(
        "ralph: the Codex CLI in volume ralph-codex-cli does not start after npm install -g @openai/codex@latest (npm exit 1); rerun once the npm registry answers, or remove the volume when no Ralph run uses it: docker volume rm ralph-codex-cli"
      );
    });

    it("stops with exit 78 when the reinstall runs past 240 s", () => {
      const run = runSetup({ state: "broken", hang: "npm" });
      expect(run.status).toBe(78);
      expect(run.stdout).toBe("");
      expect(run.calls).toEqual(["timeout npm"]);
      expect(run.npm).toEqual([]);
      expect(run.lastError).toBe(
        "ralph: the Codex CLI in volume ralph-codex-cli does not start after npm install -g @openai/codex@latest (npm install -g ran past 240 s); rerun once the npm registry answers, or remove the volume when no Ralph run uses it: docker volume rm ralph-codex-cli"
      );
    });

    it("stops when npm installs a release without its platform package", () => {
      const run = runSetup({ state: "broken", registry: "lagging" });
      expect(run.status).toBe(78);
      expect(run.stdout).toBe("");
      expect(run.calls).toEqual([]);
      expect(run.npm).toEqual(["install -g @openai/codex@latest"]);
      expect(run.lastError).toBe(
        "ralph: the Codex CLI in volume ralph-codex-cli does not start after npm install -g @openai/codex@latest (npm exit 0: the release may still be publishing its platform package); rerun in a few minutes, or remove the volume when no Ralph run uses it: docker volume rm ralph-codex-cli"
      );
    });

    it("stops with exit 78 when the reinstalled CLI's check runs past 10 s", () => {
      const run = runSetup({ state: "broken", latest: "hangs" });
      expect(run.status).toBe(78);
      expect(run.stdout).toBe("");
      expect(run.calls).toEqual(["timeout codex --version"]);
      expect(run.npm).toEqual(["install -g @openai/codex@latest"]);
      expect(run.lastError).toBe(
        "ralph: the Codex CLI in volume ralph-codex-cli does not start after npm install -g @openai/codex@latest (npm exit 0: the release may still be publishing its platform package); rerun in a few minutes, or remove the volume when no Ralph run uses it: docker volume rm ralph-codex-cli"
      );
    });

    it("touches nothing and runs the installed CLI when the lock stays busy", () => {
      const run = runSetup({
        state: "0.156.1",
        update: "0.177.3",
        leftover: true,
        busy: true,
      });
      expect(run.status).toBe(0);
      expect(run.stdout).toBe(exec);
      expect(run.calls).toEqual(["exec"]);
      expect(run.npm).toEqual([]);
      expect(run.state).toBe("0.156.1");
      expect(run.leftover).toBe(true);
      expect(run.errors.slice(-2)).toEqual([
        "ralph: could not take the Codex CLI update lock in volume ralph-codex-cli within 600 s; this stage skips the update",
        "ralph: Codex CLI in volume ralph-codex-cli: codex-cli 0.156.1 (codex update skipped: the lock stayed busy)",
      ]);
    });

    it("names the lock file and runs the plain update when it cannot open it", () => {
      const run = runSetup({
        state: "0.156.1",
        update: "0.177.3",
        lockDir: true,
      });
      expect(run.status).toBe(0);
      expect(run.stdout).toBe(exec);
      expect(run.calls).toEqual(["update", "update unlocked", "exec"]);
      expect(run.npm).toEqual([]);
      expect(run.state).toBe("0.177.3");
      expect(run.errors).toEqual([
        `ralph: could not open the Codex CLI update lock file ${run.lock} in volume ralph-codex-cli; this stage runs codex update without the lock, check or repair`,
        "codex update report",
        "ralph: Codex CLI in volume ralph-codex-cli: codex-cli 0.177.3 (codex update ran without the lock)",
      ]);
    });

    it("runs the plain update on an image without the agent-owned prefix", () => {
      const run = runSetup({
        state: "0.156.1",
        update: "0.177.3",
        prefix: false,
      });
      expect(run.status).toBe(0);
      expect(run.stdout).toBe(exec);
      expect(run.calls).toEqual(["update", "exec"]);
      expect(run.npm).toEqual([]);
      expect(run.state).toBe("0.177.3");
      expect(run.errors).not.toContainEqual(expect.stringMatching(/^ralph:/));
    });

    it("runs the plain update on an image without flock", () => {
      const run = runSetup({
        state: "0.156.1",
        update: "0.177.3",
        flock: false,
      });
      expect(run.status).toBe(0);
      expect(run.stdout).toBe(exec);
      expect(run.calls).toEqual(["update", "exec"]);
      expect(run.npm).toEqual([]);
      expect(run.state).toBe("0.177.3");
      expect(run.lockFile).toBe(false);
    });

    it("runs the plain update on an image without timeout", () => {
      const run = runSetup({
        state: "0.156.1",
        update: "0.177.3",
        timeout: false,
      });
      expect(run.status).toBe(0);
      expect(run.stdout).toBe(exec);
      expect(run.calls).toEqual(["update", "update unlocked", "exec"]);
      expect(run.npm).toEqual([]);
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
        update: "0.177.3",
        timeout: "rejects -k",
      });
      expect(run.status).toBe(0);
      expect(run.stdout).toBe(exec);
      expect(run.calls).toEqual(["update", "update unlocked", "exec"]);
      expect(run.npm).toEqual([]);
      expect(run.state).toBe("0.177.3");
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

  it("keeps a refusal that holds a line break on one line", () => {
    updatesOff();
    const wrapped =
      "The 'gpt-0-ralph-probe' model is not supported\nwhen using Codex with a ChatGPT account.";
    expect(decoder(wrapped, [image])).toEqual({
      message: `ralph: Codex refused the model gpt-0-ralph-probe: ${bare} This stage ran codex-cli 0.156.1 with updates off (RALPH_CODEX_UPDATE=0); ${hint}`,
      final: true,
    });
  });

  it("names a refusal that breaks the line between the model and its verb", () => {
    updatesOff();
    const wrapped =
      "The 'gpt-0-ralph-probe' model\nis not supported when using Codex with a ChatGPT account.";
    expect(decoder(wrapped, [image])).toEqual({
      message: `ralph: Codex refused the model gpt-0-ralph-probe: ${bare} This stage ran codex-cli 0.156.1 with updates off (RALPH_CODEX_UPDATE=0); ${hint}`,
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
