# PRD: Claude stages get no MCP tool unless the operator opts in

> Slice ID: `claude-stage-mcp-isolation` · 2026-12-27 · Built on 2026-12-28. The [three decisions](#decisions-for-the-owner) were taken as recommended: MCP is off by default, `RALPH_CLAUDE_MCP=1` opts in, and the version follows `RELEASING.md`, so the commit carries `Release-As: 1.0.0`. Plan: [claude-stage-mcp-isolation](../plans/claude-stage-mcp-isolation.md).

## Problem

A Claude stage loads every MCP server and every claude.ai connector that the operator's own login has. Three kept Claude stage logs from a local run in another repository, on 2026-12-26 with Claude Code 2.1.358, each list 660 tools in their `system/init` event. Of those, 631 are MCP tools, from 112 configured servers of which 20 were connected. Connectors can expose tools that act outside the repository, such as sending email.

- The stage command passes no MCP flag (`packages/core/src/agents/claude.ts:301-311`).
- The adapter mounts the host's `~/.claude` and `~/.claude.json` (`claude.ts:363-375`), so the CLI finds the operator's servers, plugins and login.
- `claude -p` also connects the servers in the target repository's `.mcp.json`, with no approval prompt ([headless](https://code.claude.com/docs/en/headless)).
- claude.ai connectors are on by default for a logged-in user ([env-vars](https://code.claude.com/docs/en/env-vars)).

Stages run with `bypassPermissions`, so nothing asks before a tool call. The `# UNATTENDED RUN` block forbids email, chat messages and calendar invitations (`packages/core/templates/prompt.md:7`), but the loop does not check that the agent follows it (`docs/ARCHITECTURE.md:271`).

Codex stages already ignore the operator's configuration unless `--codex-user-config` is set. `SECURITY.md:49-51` says so for Codex and says nothing about MCP in Claude stages.

## Outcome

- By default, no MCP tool is available to a Claude stage. Its `system/init` event lists no `mcp__*` tool, no configured MCP server and no claude.ai connector. A tool server that a plugin registers in-process can still be listed in `mcp_servers`, with no tool.
- `RALPH_CLAUDE_MCP=1` restores today's behavior: every source loads. Any other value, or none, keeps MCP off.
- `--print-config` shows a `claude mcp` row for Claude runs, with the state and the variable.
- The login, model, effort, skills, hooks, plugins (apart from their MCP tools) and the target repository's `CLAUDE.md` work as they do today. Codex stages do not change.

## User stories

1. As an operator with connectors on my account, I run Ralph unattended and no stage starts with them loaded.
2. As an operator whose stages need an MCP server, I set `RALPH_CLAUDE_MCP=1` and my stages work as before.
3. As an operator whose MCP tools are missing after an upgrade, I find the opt-in in the release note, in `--print-config` and in the README.
4. As a reader of SECURITY.md, I learn what a Claude stage loads from my login and what it does not.

## Implementation decisions

- **Three switches, all in `agents/claude.ts`.** The stage command gains `--strict-mcp-config` and `--disallowedTools "mcp__*"`, and the container gets `ENABLE_CLAUDEAI_MCP_SERVERS=false`.
  - The flag skips servers from `.mcp.json`, `~/.claude.json` and plugins ([cli-reference](https://code.claude.com/docs/en/cli-reference)), and servers that subagent files declare ([sub-agents](https://code.claude.com/docs/en/sub-agents)).
  - The variable stops the CLI from fetching connectors ([env-vars](https://code.claude.com/docs/en/env-vars)). The Agent SDK page says its strict option also skips connectors ([typescript](https://code.claude.com/docs/en/agent-sdk/typescript)). The CLI page does not name them. In the live check the flag alone removed them. Ralph still sets the variable, so connectors do not depend on the flag alone.
  - The deny rule removes every MCP tool ([cli-reference](https://code.claude.com/docs/en/cli-reference)) and holds in `bypassPermissions` ([permission-modes](https://code.claude.com/docs/en/permission-modes)). It covers a tool server that a plugin registers in-process, which the other two switches leave in place with its tools. The server stays in `mcp_servers`, with no tool.
  - `--disallowedTools` takes a list, so it would swallow a prompt that follows it. The three tokens of the two flags go directly before `--verbose`.
- **`containerEnv` becomes a getter on the Claude adapter.** Today it is a constant (`claude.ts:359`). The getter reads `RALPH_CLAUDE_MCP` when a stage starts, as `claudeUpdateEnabled()` does for its variable. The `AgentAdapter` type (`agents/types.ts:112`) does not change, and `resolveAgentRuntimeArgs` (`runner.ts:589-591`) already passes the entries to `docker run`.
- **No change to `loop.ts`, `runner.ts` or `render.ts`.**

Rejected:

- `--bare` does not use the subscription login ([headless](https://code.claude.com/docs/en/headless)).
- `--safe-mode` also drops the target repository's `CLAUDE.md` and skills ([debug-your-config](https://code.claude.com/docs/en/debug-your-config)).
- An empty `managed-mcp.json` makes the CLI exit at startup when `--strict-mcp-config` is passed ([managed-mcp](https://code.claude.com/docs/en/managed-mcp)).
- `disableClaudeAiConnectors` in the user settings would also change the operator's interactive sessions, because the stage mounts the host's own `~/.claude`.

## Decisions for the owner

1. **Turn MCP off by default.** Recommended. The cost is that a run that relies on an MCP server, including one from the target repository's `.mcp.json`, loses it until the operator opts in.
2. **The form of the opt-in.** Recommended: `RALPH_CLAUDE_MCP=1`. It needs no new mount and restores a behavior operators already have. The cost is that it is all or nothing: an operator who needs one server gets every server and connector back. The alternative is an operator file passed through `--mcp-config`, which loads only the servers it names. It costs a new mount, a path contract across Windows, WSL and Linux, and a file that may hold server credentials inside the sandbox. It can be added later without changing the variable.
3. **The version.** `RELEASING.md:129-137` says that a breaking change on 0.x forces `1.0.0`, and this change breaks runs that rely on MCP. Recommended: follow that rule. The cost is that this change alone takes `ralph-core` to 1.0.0. The alternative is a minor release, as an exception the owner makes to that rule.

## Testing decisions

- The live check comes before any code. It compares `system/init` with and without the switches, on a login that has connectors and plugin servers.
- Unit tests come first in each file: the full stage command, the container variable, the opt-in, the values that do not opt in, and the `--print-config` row.
- After the build, one real stage repeats the proof from its kept log.

## Exclusions

- Plugin hooks and skills still load, and the credential mounts stay as they are.
- No allowlist of single servers and no new CLI flag.
- No change to Codex stages, templates or the sandbox image.

## Risks

- **The switches set a default. They are not a boundary.** They bind the CLI that Ralph starts. A stage agent has a shell and the mounted login, so it can start another CLI without them (inferred, not run). The change keeps MCP tools out of the stage's own tool list. It does not contain an agent that sets out to load them.
- **A settings file can override the variable.** An `env` value in a settings file overrides the container's value ([env-vars](https://code.claude.com/docs/en/env-vars)), and an earlier stage can write such a file in the target repository. The flag covers this case: in the live check, a repository settings file that set the variable to `true` brought no connector back while the flag was passed. The `pg17` image variant also exports the lines of the workspace's `.ralph/db.env`, which can set the variable in the same way. The two flags are arguments, so neither route removes them.
- **A server can stay listed.** A tool server that a plugin registers in-process stays in `mcp_servers` under all three switches, with no tool. A check of this default counts `mcp__*` tools, not servers. The CLI docs say that the built-in `claude-artifacts` server can also load under the strict flag ([cli-reference](https://code.claude.com/docs/en/cli-reference)). The live check did not list it.
- **A CLI that does not know the flag.** Such a CLI probably rejects it and fails every stage (unverified). The two CLIs in the live check, 2.1.346 and 2.1.358, accept both flags. Older images were not tried.
- **A custom image with a `managed-mcp.json`.** Its stages exit at startup with the strict flag ([managed-mcp](https://code.claude.com/docs/en/managed-mcp)). `RALPH_CLAUDE_MCP=1` avoids the flag.

## Rollback

Revert the merge. No run log, history format, volume or image changes. Until a release ships the revert, `RALPH_CLAUDE_MCP=1` restores the old behavior.

## Evidence and what is unverified

- **Offline probe, 2026-12-27.** The sandbox image ran with no network, no login and a throwaway home directory. With one user, one local and one project server configured, `system/init` listed 3 servers. With `--strict-mcp-config` and no `--mcp-config` it listed 0. With `--disallowedTools "mcp__*"` alone, a configured server stayed in the list.
- **Trial of the plan's code, 2026-12-27.** In a scratch copy of `main` at 4a67240 on Windows, the new tests failed 8 cases before the source edits and passed after them. The whole core suite passed (490 passed, 19 Linux-only cases skipped), and the typecheck was clean.
- **Live check, 2026-12-28.** The plan's Phase A ran on a login with connectors and plugin servers, against the image's CLI and the updated CLI. Calls 5 to 7 were added to the plan's four. Each result reads: MCP tools / servers (claude.ai connectors, plugin servers, project servers).

| Call | Switches                                                                                  | Image CLI 2.1.346     | Updated CLI 2.1.358   |
| ---- | ----------------------------------------------------------------------------------------- | --------------------- | --------------------- |
| 1    | none (control)                                                                            | 676 / 114 (14, 98, 1) | 673 / 114 (14, 98, 1) |
| 2    | `--strict-mcp-config`                                                                     | 2 / 1 (0, 0, 0)       | 2 / 1 (0, 0, 0)       |
| 3    | call 2 and `ENABLE_CLAUDEAI_MCP_SERVERS=false`                                            | 2 / 1 (0, 0, 0)       | 2 / 1 (0, 0, 0)       |
| 4    | call 3, with a repository `.claude/settings.json` whose `env` sets the variable to `true` | 2 / 1 (0, 0, 0)       | 2 / 1 (0, 0, 0)       |
| 5    | call 3 and `--disallowedTools "mcp__*"`                                                   | 0 / 1 (0, 0, 0)       | 0 / 1 (0, 0, 0)       |
| 6    | call 4 and `--disallowedTools "mcp__*"`                                                   | 0 / 1 (0, 0, 0)       | 0 / 1 (0, 0, 0)       |
| 7    | `ENABLE_CLAUDEAI_MCP_SERVERS=false` alone                                                 | 212 / 107 (0, 105, 1) | 184 / 107 (0, 105, 1) |

The flag removes every configured server in both CLIs: plugin servers, the project server and the connectors. The one server left is a tool server that a plugin registers in-process. The deny rule removes its 2 tools.

- **Final proof, 2026-12-28.** The built `ralph-afk` ran one stage in a throwaway repository, on CLI 2.1.358. By default its `system/init` event listed 0 MCP tools among 26 tools, and 1 server, the in-process one, with 0 connectors and 0 plugin servers. The stage completed. With `RALPH_CLAUDE_MCP=1` it listed 673 MCP tools and 113 servers, of which 14 were connectors and 98 plugin servers, as in call 1 without the probe server.

Still unverified:

- Whether the switches hold inside sub-agents. The live check read only the main agent's `system/init` event.
- Whether a CLI older than 2.1.346 accepts the two flags.
