import type { SandboxVolume } from "../sandbox-volumes.js";
import type { Stage } from "../stages.js";

export type AgentName = "claude" | "codex";
export type AgentSelectionSource = "--agent" | "RALPH_AGENT" | "default";

export type AgentSelection = {
  agent: AgentName;
  source: AgentSelectionSource;
};

/** Provider configuration resolved once for one stage attempt. */
export type AgentConfigSnapshot = {
  /** Absent when the provider resolves the model itself. */
  model?: string;
  modelSource: string;
  /** Absent when the provider resolves the effort itself. */
  effort?: string;
  effortSource: string;
  /** Claude settings read failure already observed while taking the snapshot. */
  unreadableSettings?: string;
};

export type AgentMount = {
  hostPath: string;
  containerPath: string;
  readOnly?: boolean;
};

export type AgentCommandContext = {
  stage: Stage;
  promptInstruction: string;
  rawModel: string | undefined;
  rawEffort: string | undefined;
  codexUserConfig: boolean;
  /** Host home dir (HOME || USERPROFILE); "" when neither is set. */
  home: string;
  /** True when runStage mounted the shipped skills directory into the container. */
  skillsMounted?: boolean;
  /** Pre-resolved per-attempt config; direct callers may omit it. */
  configSnapshot?: AgentConfigSnapshot;
};

export type AgentRenderEvent =
  | { type: "init"; detail: string }
  | { type: "assistant"; text: string }
  | { type: "thinking" }
  | {
      type: "tool-start";
      id?: string;
      name: string;
      input?: unknown;
    }
  | {
      type: "tool-result";
      id?: string;
      name?: string;
      content?: unknown;
      isError?: boolean;
    }
  | { type: "diagnostic"; message: string; isError?: boolean };

/**
 * Per-stage metadata surfaced to the loop alongside the completion text. Every
 * field is optional: the decoders fill what the provider reports and the stream
 * runner owns `graceTimerFired`. Consumed by the iteration-history writer.
 */
export type StageMeta = {
  costUsd?: number;
  turns?: number;
  inputTokens?: number;
  outputTokens?: number;
  isError?: boolean;
  apiErrorStatus?: number;
  graceTimerFired?: boolean;
};

export type AgentDecodeResult = {
  events: AgentRenderEvent[];
  completion?: string;
  failure?: string;
  meta?: StageMeta;
};

export interface AgentStreamDecoder {
  decode(raw: unknown): AgentDecodeResult;
  finish(): string;
}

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
  readonly name: AgentName;
  readonly containerEnv: Readonly<Record<string, string>>;
  /** Effort levels this agent's CLI accepts; checked before any stage runs. */
  readonly effortLevels: readonly string[];
  credentialMounts(home: string): AgentMount[];
  /** Read-only mount of the shipped skills directory where this provider discovers skills. */
  skillsMount(hostDir: string): AgentMount;
  /**
   * Named volumes mounted over image paths the provider writes to at runtime.
   * Docker creates each on first use and seeds it from the image, so the
   * mount needs no preparation. Empty when the provider keeps nothing.
   */
  volumeMounts(): SandboxVolume[];
  buildCommand(context: AgentCommandContext): string[];
  /**
   * What `--check-agent` runs after the image: the setup step a stage's
   * command starts with, then the CLI's `--version` instead of a turn.
   */
  checkCommand(): string[];
  createDecoder(): AgentStreamDecoder;
  /**
   * Name the cause of a failed attempt, and say whether a retry could change
   * it. Undefined leaves the runner's message and the retry as they are.
   */
  diagnoseFailure?(failure: AgentFailure): AgentDiagnosis | undefined;
}
