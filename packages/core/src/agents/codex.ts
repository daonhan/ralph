import { join, posix } from "node:path";

import { record } from "./shared.js";
import type {
  AgentAdapter,
  AgentCommandContext,
  AgentDecodeResult,
  AgentDiagnosis,
  AgentFailure,
  AgentStreamDecoder,
  StageMeta,
} from "./types.js";

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function failureMessage(
  event: Record<string, unknown>,
  fallback: string
): string {
  if (typeof event.message === "string") {
    return event.message.trim() ? event.message : fallback;
  }
  if (typeof event.error === "string") {
    return event.error.trim() ? event.error : fallback;
  }
  const error = record(event.error);
  const message = stringValue(error?.message);
  return message?.trim() ? message : fallback;
}

// Codex emits transient "Reconnecting... X/Y" notices as type:"error" while it
// retries a dropped stream; the turn continues afterward, so these must render
// as progress and not abort the stage. Every other error is a fatal failure.
const RECONNECT_NOTICE = /^\s*reconnecting\b/i;

const TOOL_ITEM_TYPES = new Set([
  "command_execution",
  "file_change",
  "mcp_tool_call",
  "web_search",
  "plan",
  "todo_list",
]);

function toolName(item: Record<string, unknown>): string {
  switch (item.type) {
    case "command_execution":
      return "command";
    case "file_change":
      return "file_change";
    case "mcp_tool_call": {
      const server = stringValue(item.server);
      const tool = stringValue(item.tool) ?? stringValue(item.name);
      return [server, tool].filter(Boolean).join(".") || "mcp";
    }
    case "web_search":
      return "web_search";
    case "plan":
    case "todo_list":
      return "plan";
    default:
      return "tool";
  }
}

function toolInput(item: Record<string, unknown>): unknown {
  switch (item.type) {
    case "command_execution":
      return { command: item.command };
    case "mcp_tool_call":
      return item.arguments;
    case "web_search":
      return { query: item.query };
    case "file_change":
      return item.changes;
    case "plan":
    case "todo_list":
      return item.text ?? item.items;
    default:
      return undefined;
  }
}

function toolOutput(item: Record<string, unknown>): unknown {
  return (
    item.aggregated_output ??
    item.output ??
    item.result ??
    item.error ??
    item.changes ??
    item.text ??
    item.items ??
    ""
  );
}

function toolFailed(item: Record<string, unknown>): boolean {
  return (
    item.status === "failed" ||
    item.status === "declined" ||
    (typeof item.exit_code === "number" && item.exit_code !== 0) ||
    item.error != null
  );
}

/**
 * Token usage from a Codex `turn.completed` record. Codex reports only the
 * usage block here (no cost or turn count), so the history header shows tokens
 * alone for Codex stages. Absent or non-numeric fields are left unset.
 */
function codexTurnMeta(event: Record<string, unknown>): StageMeta {
  const meta: StageMeta = {};
  const usage = record(event.usage);
  if (usage) {
    if (typeof usage.input_tokens === "number") {
      meta.inputTokens = usage.input_tokens;
    }
    if (typeof usage.output_tokens === "number") {
      meta.outputTokens = usage.output_tokens;
    }
  }
  return meta;
}

export function createCodexDecoder(): AgentStreamDecoder {
  // The final agent message is the stage's completion string — for the gate
  // stage, loop.ts sentinel-checks it for `<promise>NO MORE TASKS</promise>`.
  // Codex must therefore emit the sentinel in its terminal message (Claude
  // returns it via the `result` record).
  let lastAgentMessage: string | undefined;
  let turnCompleted = false;

  return {
    decode(raw): AgentDecodeResult {
      const event = record(raw);
      if (!event || typeof event.type !== "string") return { events: [] };

      if (event.type === "thread.started") {
        const thread = stringValue(event.thread_id) ?? "?";
        return {
          events: [{ type: "init", detail: `agent=codex thread=${thread}` }],
        };
      }

      if (event.type === "turn.started") {
        return {
          events: [{ type: "diagnostic", message: "turn started" }],
        };
      }

      if (event.type === "item.started" || event.type === "item.completed") {
        const item = record(event.item);
        if (!item || typeof item.type !== "string") return { events: [] };

        if (item.type === "agent_message") {
          if (
            event.type === "item.completed" &&
            typeof item.text === "string"
          ) {
            lastAgentMessage = item.text;
            return {
              events: [{ type: "assistant", text: item.text }],
            };
          }
          return { events: [] };
        }

        if (item.type === "reasoning") {
          return event.type === "item.started"
            ? { events: [{ type: "thinking" }] }
            : { events: [] };
        }

        if (!TOOL_ITEM_TYPES.has(item.type)) return { events: [] };
        const id = stringValue(item.id);
        const name = toolName(item);
        if (event.type === "item.started") {
          return {
            events: [
              {
                type: "tool-start",
                id,
                name,
                input: toolInput(item),
              },
            ],
          };
        }
        return {
          events: [
            {
              type: "tool-result",
              id,
              name,
              content: toolOutput(item),
              isError: toolFailed(item),
            },
          ],
        };
      }

      if (event.type === "turn.completed") {
        if (lastAgentMessage === undefined) {
          return {
            events: [],
            failure: "codex turn completed without a final agent message",
          };
        }
        turnCompleted = true;
        const meta = codexTurnMeta(event);
        const result: AgentDecodeResult = {
          events: [],
          completion: lastAgentMessage,
        };
        if (Object.keys(meta).length > 0) result.meta = meta;
        return result;
      }

      if (event.type === "turn.failed") {
        return {
          events: [],
          failure: failureMessage(event, "codex turn failed"),
        };
      }

      if (event.type === "error") {
        const message = failureMessage(event, "codex error");
        if (RECONNECT_NOTICE.test(message)) {
          return { events: [{ type: "diagnostic", message }] };
        }
        return { events: [], failure: message };
      }

      return { events: [] };
    },
    finish() {
      if (!turnCompleted) {
        throw new Error("codex exited without turn.completed");
      }
      if (lastAgentMessage === undefined) {
        throw new Error("codex turn completed without a final agent message");
      }
      return lastAgentMessage;
    },
  };
}

export const DEFAULT_CODEX_MODEL = "gpt-6-sol";
export const DEFAULT_CODEX_REASONING_EFFORT = "high";

export type CodexModelResolution = {
  model?: string;
  modelSource: "explicit" | "user config" | "Ralph default";
  reasoningEffort?: string;
  reasoningSource: "explicit" | "user config" | "Ralph default";
};

/**
 * Resolve model and effort independently: each is the explicit value when one
 * was tuned, else the Ralph default for an isolated run, else whatever the
 * inherited user config holds. Isolated Codex now always sends an effort,
 * whatever the model — an explicitly pinned model used to leave the effort to
 * the Codex CLI's own default.
 */
export function resolveCodexModel(
  rawModel: string | undefined,
  rawEffort: string | undefined,
  codexUserConfig: boolean
): CodexModelResolution {
  const model = rawModel?.trim();
  const effort = rawEffort?.trim();

  const resolution: CodexModelResolution = {
    modelSource: "user config",
    reasoningSource: "user config",
  };
  if (model) {
    resolution.model = model;
    resolution.modelSource = "explicit";
  } else if (!codexUserConfig) {
    resolution.model = DEFAULT_CODEX_MODEL;
    resolution.modelSource = "Ralph default";
  }
  if (effort) {
    resolution.reasoningEffort = effort;
    resolution.reasoningSource = "explicit";
  } else if (!codexUserConfig) {
    resolution.reasoningEffort = DEFAULT_CODEX_REASONING_EFFORT;
    resolution.reasoningSource = "Ralph default";
  }
  return resolution;
}

// CODEX_HOME must stay off the credential bind mount: Codex creates a unix
// socket and symlinks in its home at startup, which Docker Desktop for
// Windows bind mounts reject with "Operation not permitted (os error 1)"
// (fatal at app-server init). The host ~/.codex is instead mounted read-only
// at this staging path and the setup script copies the credential files into
// a container-local CODEX_HOME before exec'ing codex ($0="codex", $@=rest).
// Trade-off: an OAuth token refresh inside the container is not written back
// to the host; the host CLI re-refreshes on its next use.
const CODEX_CREDS_MOUNT = "/mnt/codex-creds";

// Codex scans $HOME/.agents/skills as a User-scope skills root even under
// --ignore-user-config and --ephemeral, so mounting there needs no flag.
export const CODEX_SKILLS_ROOT = "/home/agent/.agents/skills";

/**
 * The image's codex CLI is frozen at build time, and a stale one is not merely
 * old: the server refuses models it predates ("The 'gpt-6-astra' model requires
 * a newer version of Codex", HTTP 400), which kills every stage of a run. So
 * a stage runs `codex update` first, unless the guarded step below skips it.
 * npm owns the install, so the CLI lives under an agent-owned prefix rather
 * than the root-owned global one — that directory is a named volume shared by
 * every workspace on the host, so the installed CLI outlives the stage. npm's
 * download cache is not in the volume, so every stage's update downloads the
 * release again.
 * `RALPH_CODEX_UPDATE=0` skips the update and the mount together: a volume left
 * mounted without updates would shadow a fresher image.
 */
export const CODEX_CLI_VOLUME = "ralph-codex-cli";
export const CODEX_CLI_PATH = "/home/agent/.npm-global";

export function codexUpdateEnabled(): boolean {
  return process.env.RALPH_CODEX_UPDATE?.trim() !== "0";
}

// `codex update` reports on stdout, which the runner decodes as JSONL, so the
// report goes to stderr (shown on the host as `docker  …` lines). A failed
// update (offline, registry down) leaves the installed version in place.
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
 * package npm did not resolve (the launcher then throws `Missing optional
 * dependency @openai/codex-linux-x64`), or an install killed halfway, whose
 * leftover `.codex-*` directory makes every later `npm install -g` fail
 * ENOTEMPTY. A CLI that does not start cannot run `codex update`, so without
 * this step the volume stays broken for every later stage. `codex --version`
 * is the check: the launcher answers it only by starting the native binary,
 * though that does not prove a model turn will run. A check that exits
 * non-zero, or runs past its 10 s cut, counts as a CLI that does not start.
 *
 * Every workspace on the host shares the volume, so the step holds a `flock`
 * on a file in it; the kernel drops the lock when the stage ends, killed or
 * not. Under the lock it removes npm's leftovers, records the version that
 * starts, updates, and checks that the CLI still starts. When it does not, it
 * removes the package and its bin link and reinstalls the version that
 * started before the update (saying the update was rolled back), or the
 * latest when none did. A CLI that still does not start ends the stage with
 * exit 78 and one line naming the volume, so a stage that holds the lock
 * never execs a CLI that did not start. Each npm step is cut at 240 s (10 s
 * more to die) and each check at 10 s (5 s more), so the timed steps hold
 * the lock at most 545 s (the `rm -rf` removals are not timed), under the
 * 600 s a waiting stage gives it; a stage that cannot take the lock in
 * that time touches nothing, says so in one line and runs the installed
 * CLI. The lock is released before `exec`. A stage that execs a CLI it did
 * not repair first names it in one line with the update's outcome. A stage that cannot open
 * the lock file (a directory or a file the agent cannot write in its place)
 * names it in one line and runs the plain update. An image without the
 * agent-owned prefix (no `NPM_CONFIG_PREFIX`), `flock` or a `timeout` that
 * takes `-k` keeps the plain update.
 */
const CODEX_GUARDED_UPDATE_STEP =
  'if [ -n "$NPM_CONFIG_PREFIX" ] && command -v flock >/dev/null && timeout -k 1 1 true >/dev/null 2>&1; then ' +
  'if ! { : 9>>"$NPM_CONFIG_PREFIX/.ralph-codex-update.lock"; } 2>/dev/null; then ' +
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
  'rm -rf "$NPM_CONFIG_PREFIX/lib/node_modules/@openai/codex" "$NPM_CONFIG_PREFIX/bin/codex"; ' +
  'timeout -k 10 240 npm install -g "@openai/codex@$want" 1>&2; rc=$?; ' +
  "if ! v=$(timeout -k 5 10 codex --version 2>/dev/null); then " +
  'case $rc in 0) why="npm exit 0: the release may still be publishing its platform package"; when="in a few minutes" ;; ' +
  '124) why="npm install -g ran past 240 s"; when="once the npm registry answers" ;; ' +
  '*) why="npm exit $rc"; when="once the npm registry answers" ;; esac; ' +
  `echo "ralph: the Codex CLI in volume ${CODEX_CLI_VOLUME} does not start after npm install -g @openai/codex@$want ($why); rerun $when, or remove the volume when no Ralph run uses it: docker volume rm ${CODEX_CLI_VOLUME}" >&2; ` +
  "exit 78; " +
  "fi; " +
  'if [ -n "$prev" ]; then ' +
  `echo "ralph: codex update left the Codex CLI in volume ${CODEX_CLI_VOLUME} unable to start; rolled back to $v" >&2; ` +
  "else " +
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
  "fi; " +
  "else " +
  CODEX_UPDATE_STEP +
  "fi; ";

export function codexSetupScript(): string {
  return (
    'mkdir -p "$CODEX_HOME"; ' +
    (codexUpdateEnabled()
      ? CODEX_GUARDED_UPDATE_STEP
      : CODEX_IMAGE_VERSION_STEP) +
    "for f in auth.json config.toml AGENTS.md; do " +
    `if [ -f "${CODEX_CREDS_MOUNT}/$f" ]; then cp "${CODEX_CREDS_MOUNT}/$f" "$CODEX_HOME/"; fi; ` +
    "done; " +
    'exec "$0" "$@"'
  );
}

/** The setup step and the CLI: how a stage's argv and the check's begin. */
function codexLauncher(): string[] {
  return ["bash", "-c", codexSetupScript(), "codex"];
}

export function buildCodexArgs(context: AgentCommandContext): string[] {
  const args = [
    ...codexLauncher(),
    "exec",
    "--json",
    "--ephemeral",
    "--dangerously-bypass-approvals-and-sandbox",
  ];
  if (!context.codexUserConfig) {
    args.push("--ignore-user-config");
  }
  const resolution = context.configSnapshot
    ? {
        model: context.configSnapshot.model,
        reasoningEffort: context.configSnapshot.effort,
      }
    : resolveCodexModel(
        context.rawModel,
        context.rawEffort,
        context.codexUserConfig
      );
  if (resolution.model) {
    args.push("--model", resolution.model);
  }
  if (resolution.reasoningEffort) {
    args.push("-c", `model_reasoning_effort="${resolution.reasoningEffort}"`);
  }
  args.push(context.promptInstruction);
  return args;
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
  // One line: the stop line and the --notify text keep only the first.
  text = text.replace(/\s+/g, " ").trim();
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
  // Ultra is a Codex mode whose availability depends on the selected model.
  effortLevels: [
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
  ],
  containerEnv: {
    CODEX_HOME: "/home/agent/.codex",
  },
  credentialMounts(home) {
    const joinHome = home.startsWith("/") ? posix.join : join;
    return [
      {
        hostPath: joinHome(home, ".codex"),
        containerPath: CODEX_CREDS_MOUNT,
        readOnly: true,
      },
    ];
  },
  skillsMount(hostDir) {
    return {
      hostPath: hostDir,
      containerPath: CODEX_SKILLS_ROOT,
      readOnly: true,
    };
  },
  volumeMounts() {
    if (!codexUpdateEnabled()) return [];
    return [
      {
        name: CODEX_CLI_VOLUME,
        containerPath: CODEX_CLI_PATH,
        labels: ["ralph.kind=codex-cli"],
      },
    ];
  },
  buildCommand: buildCodexArgs,
  checkCommand: () => [...codexLauncher(), "--version"],
  createDecoder: createCodexDecoder,
  diagnoseFailure: diagnoseCodexFailure,
} satisfies AgentAdapter;
