import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
  type AgentSelection,
} from "./agents/index.js";
import { detachAndExit } from "./detach.js";
import { runLoop } from "./loop.js";
import { checkAgentCli, type AgentCheck } from "./runner.js";
import type { RunEndReason } from "./run-log.js";
import type { Stage } from "./stages.js";

/**
 * Exit status per run end, so a supervisor can tell a failed run or a refused
 * launch from success. Unlisted ends (`no-more-tasks`, `cap`) exit 0; signals
 * exit 130 / 143 from loop.ts; a thrown error exits 1 from the bin's catch.
 * 75 is EX_TEMPFAIL: another run is live, try again later.
 */
export const EXIT_CODES: Partial<Record<RunEndReason, number>> = {
  failed: 1,
  refused: 75,
};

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
  /** Bin name for usage/version/config output (e.g. "ralph-afk"). */
  bin: string;
  /** Positional-arg usage string (e.g. "<plan-and-prd> <iterations>"). */
  usage: string;
  /** One-line description for --help. */
  desc: string;
  /** Stage chain; first stage is the gate. */
  stages: [Stage, ...Stage[]];
  /**
   * Whether the bin takes a leading input positional before <iterations>.
   * `true`  → argv is `<inputs> <iterations>` (ralph-afk; inputs = rest[0]).
   * `false` → argv is `<iterations>`          (ralph-ghafk; inputs = "").
   */
  takesInputArg: boolean;
  cliVersion?: string;
};

/**
 * Shared entry for the AFK bins: parse flags, handle --version/--help/--print-config,
 * resolve the workspace / docker-context / package dirs, validate the positional args,
 * optionally fork into the background (--detach), then drive runLoop. --check-agent
 * skips those last three steps and runs one check container instead of runLoop.
 */
export async function runBin(argv: string[], cfg: RunBinConfig): Promise<void> {
  let flags: CliFlags;
  try {
    flags = parseFlags(argv);
  } catch (err) {
    if (!argv.includes("--check-agent")) throw err;
    process.exitCode = checkUsage(
      cfg.bin,
      err instanceof Error ? err.message : String(err)
    );
    return;
  }

  if (flags.version) {
    printVersion(cfg.bin, cfg.cliVersion);
    return;
  }
  if (flags.help) {
    printHelp(cfg.bin, cfg.usage, cfg.desc);
    return;
  }

  let selection: AgentSelection;
  try {
    selection = resolveAgentSelection(flags.agent, process.env.RALPH_AGENT);
  } catch (err) {
    if (!flags.checkAgent) throw err;
    process.exitCode = checkUsage(
      cfg.bin,
      err instanceof Error ? err.message : String(err)
    );
    return;
  }
  if (flags.codexUserConfig && selection.agent !== "codex") {
    if (!flags.checkAgent) throw new Error(CODEX_USER_CONFIG_REQUIRES_CODEX);
    process.exitCode = checkUsage(cfg.bin, CODEX_USER_CONFIG_REQUIRES_CODEX);
    return;
  }

  // run-bin.js ships in the same dist/ dir as the bin entrypoints, so ".." is
  // the installed @daonhan/ralph-core package dir (which holds templates/).
  const here = dirname(fileURLToPath(import.meta.url));
  const packageDir = resolve(here, "..");
  const workspaceDir = resolve(process.env.RALPH_WORKSPACE ?? process.cwd());
  const ralphDir = resolve(process.env.RALPH_DOCKER_CONTEXT ?? packageDir);

  const detachLogPath = flags.detach
    ? (flags.log ??
      join(workspaceDir, ".ralph-tmp", "logs", `detached-${process.pid}.log`))
    : undefined;

  if (flags.printConfig) {
    printConfig(cfg.bin, workspaceDir, ralphDir, packageDir, {
      cliVersion: cfg.cliVersion,
      noKeepAlive: flags.noKeepAlive,
      maxRetries: flags.maxRetries,
      detach: flags.detach,
      detachLogPath,
      notify: flags.notify,
      agent: selection.agent,
      agentSource: selection.source,
      codexUserConfig: flags.codexUserConfig,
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

  const inputs = cfg.takesInputArg ? flags.rest[0] : "";
  const iterationsArg = cfg.takesInputArg ? flags.rest[1] : flags.rest[0];
  if ((cfg.takesInputArg && !inputs) || !iterationsArg) {
    console.error(`Usage: ${cfg.bin} ${cfg.usage}`);
    console.error(`       ${cfg.bin} --help`);
    process.exit(1);
  }
  const iterations = Number.parseInt(iterationsArg, 10);
  if (!Number.isFinite(iterations) || iterations < 1) {
    console.error(`Invalid iterations: ${iterationsArg}`);
    process.exit(1);
  }

  if (flags.detach && detachLogPath) {
    detachAndExit({
      logPath: detachLogPath,
      argv,
      binEntry: process.argv[1],
    });
  }

  const reason = await runLoop({
    stages: cfg.stages,
    inputs: inputs ?? "",
    iterations,
    ralphDir,
    workspaceDir,
    packageDir,
    noKeepAlive: flags.noKeepAlive,
    maxRetries: flags.maxRetries,
    notify: flags.notify,
    bin: cfg.bin,
    cliVersion: cfg.cliVersion,
    agent: selection.agent,
    codexUserConfig: flags.codexUserConfig,
    model: flags.model,
    effort: flags.effort,
  });
  const exitCode = EXIT_CODES[reason];
  if (exitCode !== undefined) process.exitCode = exitCode;
}

/**
 * `--check-agent`: start the selected agent's CLI once in the sandbox and say
 * in one line whether it starts. It takes no positionals: given the same bare
 * argv, a Ralph that predates the flag exits 1 without starting a loop
 * (`ralph-afk` with its usage, `ralph-ghafk` with
 * `Invalid iterations: --check-agent`). Returns the exit status.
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
  if (flags.rest.length > 0 || problem) return checkUsage(bin, problem);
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

/** Print `problem` and the check's usage line; returns the usage exit status. */
function checkUsage(bin: string, problem?: string): number {
  if (problem) console.error(problem);
  console.error(`Usage: ${bin} --check-agent [--agent <claude|codex>]`);
  return CHECK_EXIT_CODES.usage;
}
