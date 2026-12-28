import { readFileSync } from "node:fs";
import { join, posix } from "node:path";

import type { Stage } from "../stages.js";
import { bold, dim, red, SYM } from "../stream-render.js";
import { record } from "./shared.js";
import type {
  AgentAdapter,
  AgentCommandContext,
  AgentDecodeResult,
  AgentRenderEvent,
  AgentStreamDecoder,
  StageMeta,
} from "./types.js";

/**
 * Pull the iteration-history metadata out of a Claude `result` record: cost,
 * turn count, and token usage as reported, plus the error signals that let the
 * loop record a rate-limited or otherwise failed turn as `error` rather than a
 * false success. Only fields actually present are set, so the history header
 * shows no placeholders and a clean result carries no `meta`.
 */
function claudeResultMeta(event: Record<string, unknown>): StageMeta {
  const meta: StageMeta = {};
  if (typeof event.total_cost_usd === "number") {
    meta.costUsd = event.total_cost_usd;
  }
  if (typeof event.num_turns === "number") meta.turns = event.num_turns;
  const usage = record(event.usage);
  if (usage) {
    if (typeof usage.input_tokens === "number") {
      meta.inputTokens = usage.input_tokens;
    }
    if (typeof usage.output_tokens === "number") {
      meta.outputTokens = usage.output_tokens;
    }
  }
  if (event.is_error === true) meta.isError = true;
  if (typeof event.api_error_status === "number") {
    meta.apiErrorStatus = event.api_error_status;
  }
  return meta;
}

export function createClaudeDecoder(): AgentStreamDecoder {
  let finalResult = "";

  return {
    decode(raw): AgentDecodeResult {
      const event = record(raw);
      if (!event || typeof event.type !== "string") return { events: [] };

      if (event.type === "system" && event.subtype === "init") {
        const model = typeof event.model === "string" ? event.model : "?";
        const cwd = typeof event.cwd === "string" ? event.cwd : "?";
        return {
          events: [{ type: "init", detail: `model=${model} cwd=${cwd}` }],
        };
      }

      if (event.type === "assistant") {
        const message = record(event.message);
        const content = Array.isArray(message?.content) ? message.content : [];
        const events: AgentRenderEvent[] = [];
        for (const value of content) {
          const block = record(value);
          if (!block || typeof block.type !== "string") continue;
          if (block.type === "text" && typeof block.text === "string") {
            events.push({ type: "assistant", text: block.text });
          } else if (block.type === "thinking") {
            events.push({ type: "thinking" });
          } else if (block.type === "tool_use") {
            events.push({
              type: "tool-start",
              id: typeof block.id === "string" ? block.id : undefined,
              name: typeof block.name === "string" ? block.name : "?",
              input: block.input,
            });
          }
        }
        return { events };
      }

      if (event.type === "user") {
        const message = record(event.message);
        const content = Array.isArray(message?.content) ? message.content : [];
        const events: AgentRenderEvent[] = [];
        for (const value of content) {
          const block = record(value);
          if (!block || block.type !== "tool_result") continue;
          events.push({
            type: "tool-result",
            id:
              typeof block.tool_use_id === "string"
                ? block.tool_use_id
                : undefined,
            content: block.content,
            isError: block.is_error === true,
          });
        }
        return { events };
      }

      if (event.type === "result") {
        if (typeof event.result === "string") finalResult = event.result;
        const meta = claudeResultMeta(event);
        const result: AgentDecodeResult = {
          events:
            event.is_error === true
              ? [
                  {
                    type: "diagnostic",
                    message: "result errored",
                    isError: true,
                  },
                ]
              : [],
          completion: finalResult,
        };
        if (Object.keys(meta).length > 0) result.meta = meta;
        return result;
      }

      return { events: [] };
    },
    finish() {
      return finalResult;
    },
  };
}

export function resolveModelArgs(raw: string | undefined): string[] {
  const model = raw?.trim();
  return model ? ["--model", model] : [];
}

export const DEFAULT_CLAUDE_MODEL = "claude-opus-5-5[1m]";

export type ClaudeModelResolution = {
  /** Undefined means: send no `--model` and let the container CLI resolve. */
  model?: string;
  modelSource:
    "RALPH_MODEL" | "host settings" | "Ralph default" | "host provider config";
};

/**
 * Third-party routing flags. When one is enabled in the host settings, model
 * identifiers are provider-specific (Bedrock uses inference-profile IDs such
 * as `us.anthropic.claude-opus-4-8`), so a first-party ID like
 * DEFAULT_CLAUDE_MODEL would be rejected.
 */
const PROVIDER_FLAGS = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;

export type HostClaudeModel = {
  /** Explicit model from the host settings, if any. */
  model?: string;
  /** Name of a third-party provider flag enabled in the host settings. */
  providerFlag?: string;
  /**
   * Set when a settings file exists but is unusable. Kept distinct from an
   * absent file because the two mean opposite things: no file means the user
   * chose nothing, while an unreadable one means their choice exists and Ralph
   * is about to override it with a default.
   */
  unreadable?: string;
};

// Settings env values are documented as strings, but JSON makes `1` or `true`
// an easy slip — and missing an enabled provider flag here would pin a
// first-party model onto a Bedrock/Vertex/Foundry host, failing every stage.
function envValue(env: unknown, key: string): string {
  const table = record(env);
  const value = table?.[key];
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return "";
}

/**
 * Read the model the host chose from `~/.claude/settings.json`. The `/model`
 * picker only stores a `model` key for an explicit pick: choosing its
 * "(default)" entry deletes the key, which leaves the host's effective model
 * unreadable from disk (`claude doctor` and `~/.claude.json` don't expose it
 * either). The literal "default" sentinel is treated the same as an absent
 * key.
 *
 * The settings `env` block is read too: it applies to the container session
 * through the bind-mounted settings file, and `ANTHROPIC_MODEL` set there
 * outranks the `model` key — but is itself outranked by the `--model` flag
 * Ralph passes, so it has to be honored here or it would be silently
 * overridden.
 *
 * Only `$HOME/.claude` is consulted; a host that relocates its config with
 * CLAUDE_CONFIG_DIR is not supported here, matching `credentialMounts`.
 */
export function readHostClaudeModel(home: string): HostClaudeModel {
  if (!home) return {};
  const joinHome = home.startsWith("/") ? posix.join : join;
  const settingsPath = joinHome(home, ".claude", "settings.json");

  let raw: string;
  try {
    raw = readFileSync(settingsPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return {};
    return { unreadable: `${settingsPath} (${code ?? "read failed"})` };
  }

  let parsed: { model?: unknown; env?: unknown };
  try {
    parsed = JSON.parse(raw) as { model?: unknown; env?: unknown };
  } catch {
    return { unreadable: `${settingsPath} (invalid JSON)` };
  }

  const providerFlag = PROVIDER_FLAGS.find((flag) => {
    const value = envValue(parsed.env, flag);
    return value !== "" && value !== "0" && value !== "false";
  });

  const envModel = envValue(parsed.env, "ANTHROPIC_MODEL");
  const settingsModel =
    typeof parsed.model === "string" ? parsed.model.trim() : "";
  const model = envModel || settingsModel;
  if (!model || model === "default") return { providerFlag };
  return { model, providerFlag };
}

/**
 * Resolve the model the sandbox should run: RALPH_MODEL, then whatever the
 * host settings pin, then Ralph's own default. The default exists because the
 * sandbox image's claude CLI is frozen at image build time and its built-in
 * default lags the host's (observed: host 2.1.220 defaults to Opus 5 while the
 * image's 2.1.216 defaults to Opus 4.8), so leaving the choice to the
 * container silently downgrades the model.
 *
 * The one case that still defers to the container is third-party routing,
 * where a first-party model ID would be rejected outright — there, the
 * container CLI resolves a provider-appropriate model as it did before.
 */
export function resolveClaudeModel(
  rawModel: string | undefined,
  host: HostClaudeModel | undefined
): ClaudeModelResolution {
  const explicit = rawModel?.trim();
  if (explicit) return { model: explicit, modelSource: "RALPH_MODEL" };
  const hostModel = host?.model?.trim();
  if (hostModel) return { model: hostModel, modelSource: "host settings" };
  if (host?.providerFlag) return { modelSource: "host provider config" };
  return { model: DEFAULT_CLAUDE_MODEL, modelSource: "Ralph default" };
}

/**
 * Directory added to Claude's workspace so it discovers the shipped skills
 * under `<root>/.claude/skills`; the mount lands there, not on the host tree.
 */
export const CLAUDE_SKILLS_ROOT = "/home/agent/ralph-skills";

/**
 * The image's claude CLI is frozen at build time while Claude Code releases
 * roughly daily, so every stage runs `claude update` first. The native
 * installer keeps its versions and launcher symlink under `~/.local`; that
 * directory is a named volume shared by every workspace on the host, so the
 * download (~200 MB) is paid once and every later stage costs a version check
 * (~2 s). `RALPH_CLAUDE_UPDATE=0` skips the update and the mount together: a
 * volume left mounted without updates would shadow a fresher image.
 */
export const CLAUDE_HOME_VOLUME = "ralph-claude-home";
export const CLAUDE_HOME_PATH = "/home/agent/.local";

export function claudeUpdateEnabled(): boolean {
  return process.env.RALPH_CLAUDE_UPDATE?.trim() !== "0";
}

// `claude update` reports on stdout, which the runner decodes as stream-json,
// so the report goes to stderr (shown on the host as `docker  …` lines). A
// failed update (offline, registry down) runs the version already installed.
const CLAUDE_UPDATE_SCRIPT = 'claude update 1>&2 || true; exec "$0" "$@"';

/** The update step and the CLI: how a stage's argv and the check's begin. */
function claudeLauncher(): string[] {
  return claudeUpdateEnabled()
    ? ["bash", "-c", CLAUDE_UPDATE_SCRIPT, "claude"]
    : ["claude"];
}

/**
 * No MCP tool is available to a stage unless the operator sets
 * `RALPH_CLAUDE_MCP=1`, which loads every MCP source of the login. The CLI can
 * still list a server that a plugin registers in-process, with no tool.
 */
export function claudeMcpEnabled(): boolean {
  return process.env.RALPH_CLAUDE_MCP?.trim() === "1";
}

function buildClaudeCommand(
  stage: Stage,
  promptInstruction: string,
  modelArgs: string[],
  skillsMounted = false,
  effortArgs: string[] = []
): string[] {
  const args = claudeLauncher();
  // `--add-dir <directories...>` is variadic, so it goes first: emitted right
  // before the prompt positional it would swallow it (the argv shape when
  // `--model` is omitted under third-party routing).
  if (skillsMounted) args.push("--add-dir", CLAUDE_SKILLS_ROOT);
  // `--disallowedTools` is variadic too, so `--verbose` has to follow it.
  if (!claudeMcpEnabled()) {
    args.push("--strict-mcp-config", "--disallowedTools", "mcp__*");
  }
  args.push("--verbose", "--print", "--output-format", "stream-json");
  if (stage.permissionMode) {
    args.push("--permission-mode", stage.permissionMode);
  }
  args.push(...modelArgs, ...effortArgs, promptInstruction);
  return args;
}

export function buildClaudeArgs(
  stage: Stage,
  promptContainerPath: string,
  modelArgs: string[]
): string[] {
  return buildClaudeCommand(
    stage,
    `Read the full instructions from the file ./${promptContainerPath} in the current workspace and execute them.`,
    modelArgs
  );
}

let unreadableSettingsWarned = false;

function buildFromContext(context: AgentCommandContext): string[] {
  const host = context.configSnapshot
    ? undefined
    : readHostClaudeModel(context.home);
  const unreadable =
    context.configSnapshot?.unreadableSettings ?? host?.unreadable;
  if (unreadable && !unreadableSettingsWarned) {
    unreadableSettingsWarned = true;
    process.stderr.write(
      `${red(SYM.bullet)} ${bold("host claude settings unreadable")} ${dim(
        `(${unreadable}) — any model set there is being ignored; pin one with RALPH_MODEL.`
      )}\n`
    );
  }
  const model = context.configSnapshot
    ? context.configSnapshot.model
    : resolveClaudeModel(context.rawModel, host).model;
  const effort = context.configSnapshot
    ? context.configSnapshot.effort
    : context.rawEffort;
  return buildClaudeCommand(
    context.stage,
    context.promptInstruction,
    model ? ["--model", model] : [],
    context.skillsMounted === true,
    effort ? ["--effort", effort] : []
  );
}

export const claudeAdapter = {
  name: "claude",
  get containerEnv(): Record<string, string> {
    return claudeMcpEnabled() ? {} : { ENABLE_CLAUDEAI_MCP_SERVERS: "false" };
  },
  // `ultracode` is left out deliberately: it starts workflow orchestration,
  // which an unattended stage has no way to steer.
  effortLevels: ["low", "medium", "high", "xhigh", "max"],
  credentialMounts(home) {
    const joinHome = home.startsWith("/") ? posix.join : join;
    return [
      {
        hostPath: joinHome(home, ".claude"),
        containerPath: "/home/agent/.claude",
      },
      {
        hostPath: joinHome(home, ".claude.json"),
        containerPath: "/home/agent/.claude.json",
      },
    ];
  },
  skillsMount(hostDir) {
    return {
      hostPath: hostDir,
      containerPath: `${CLAUDE_SKILLS_ROOT}/.claude/skills`,
      readOnly: true,
    };
  },
  volumeMounts() {
    if (!claudeUpdateEnabled()) return [];
    return [
      {
        name: CLAUDE_HOME_VOLUME,
        containerPath: CLAUDE_HOME_PATH,
        labels: ["ralph.kind=claude-home"],
      },
    ];
  },
  buildCommand: buildFromContext,
  checkCommand: () => [...claudeLauncher(), "--version"],
  createDecoder: createClaudeDecoder,
} satisfies AgentAdapter;
