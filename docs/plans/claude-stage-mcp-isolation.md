# Plan: Claude stages get no MCP tool unless the operator opts in

> Slice ID: `claude-stage-mcp-isolation` · 2026-12-27 · Built on 2026-12-28, after the live check ([Phase A result](#phase-a-result)), with the three decisions taken as recommended.

**Goal:** no MCP tool is available to a Claude stage unless the operator sets `RALPH_CLAUDE_MCP=1`.

**Spec:** [PRD](../prd/claude-stage-mcp-isolation.md).

**Base:** `main` at 4a67240.

## Architectural decisions

- `agents/claude.ts` owns the three switches and the opt-in, through one exported function, `claudeMcpEnabled()`.
- `containerEnv` on the Claude adapter becomes a getter. The `AgentAdapter` type stays as it is.
- `cli-help.ts` prints a `claude mcp` row next to the `claude update` row.
- This plan assumes the PRD's recommended decisions. If the owner picks the operator file instead of the variable, rewrite Phase B first.

## Invariants

- Provider differences stay in `packages/core/src/agents/`. `loop.ts`, `runner.ts` and `render.ts` do not change.
- No template, skill, image or Codex change.
- Records of the live check hold counts only, never the names of servers or accounts.

---

## Phase A: live check in the sandbox image

**User stories:** 1.

No code that relies on a switch lands before this phase passes.

The owner runs it on the host, or approves each run. A Ralph stage cannot run it, because the sandbox has no docker CLI. It needs `jq` and a Claude login with at least one claude.ai connector and one plugin that ships an MCP server. Each `stage` call is one short model turn on that login. It runs in `bypassPermissions`, as a stage does, and call 1 loads every connector. The CLI writes to the mounted `~/.claude` and `~/.claude.json`, as every stage does.

Run it in the shell that launches Ralph. In Git Bash, also set `MSYS_NO_PATHCONV=1` and point `W` at a new, empty directory on a Windows drive.

```bash
IMG=<the image your stages use>
VOLUME=            # the image's CLI
W=$(mktemp -d) && chmod 755 "$W"
echo '{"mcpServers":{"probe":{"command":"node","args":["-e","setInterval(()=>{},1e9)"]}}}' > "$W/.mcp.json"

stage() { # $1: ENABLE_CLAUDEAI_MCP_SERVERS, empty for unset; the rest: CLI flags
  local connectors=$1
  shift
  docker run --rm ${VOLUME:+--mount "$VOLUME"} \
    -v "$HOME/.claude:/home/agent/.claude" \
    -v "$HOME/.claude.json:/home/agent/.claude.json" \
    -v "$W:/home/agent/workspace" -w /home/agent/workspace \
    ${connectors:+-e "ENABLE_CLAUDEAI_MCP_SERVERS=$connectors"} "$IMG" \
    claude "$@" --verbose --print --output-format stream-json \
    --permission-mode bypassPermissions "Reply with the word ok." |
    jq -c 'select(.type == "system" and .subtype == "init") | {
      version: .claude_code_version,
      mcpTools: ([.tools[] | select(startswith("mcp__"))] | length),
      servers: (.mcp_servers | length),
      connectors: ([.mcp_servers[].name | select(startswith("claude.ai "))] | length),
      plugins: ([.mcp_servers[].name | select(startswith("plugin:"))] | length),
      project: ([.mcp_servers[].name | select(. == "probe")] | length)
    }'
}

stage ""                          # 1. control: what a stage loads today
stage "" --strict-mcp-config      # 2. the flag alone
stage false --strict-mcp-config   # 3. both switches

# 4. both switches, against a repository settings file that turns connectors back on
mkdir "$W/.claude"
echo '{"env":{"ENABLE_CLAUDEAI_MCP_SERVERS":"true"}}' > "$W/.claude/settings.json"
stage false --strict-mcp-config
```

Then remove `$W/.claude` and repeat the four calls against the updated CLI that stages use by default:

```bash
VOLUME=type=volume,source=ralph-claude-home,target=/home/agent/.local
```

Remove `$W` afterwards.

### Acceptance criteria

- [ ] Call 1 reports at least 1 for `connectors`, `plugins` and `project`, and `mcpTools` above 0. If it does not, the check proves nothing. Use a login that has those sources.
- [ ] Calls 3 and 4 report `"mcpTools":0,"servers":0` for the image's CLI and for the updated CLI.
- [ ] The counts of all eight calls and both CLI versions are in the PR description. The result of call 2 says whether the flag alone removes connectors.

### If call 3 fails

| What call 3 shows                          | What to do                                                                                                                                                                       |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The CLI exits with an unknown-option error | Stop. Phase B would fail every stage on that CLI. Publish an image with a newer CLI first.                                                                                       |
| The only server left is `claude-artifacts` | Add `CLAUDE_CODE_DISABLE_ARTIFACT: "1"` to the record that `containerEnv` returns ([artifacts](https://code.claude.com/docs/en/artifacts)). Run call 3 again with that variable. |
| Any other server or `mcp__*` tool is left  | Add the `--disallowedTools "mcp__*"` backstop and run `stage false --strict-mcp-config --disallowedTools "mcp__*"`.                                                              |
| The backstop still leaves an `mcp__*` tool | Stop and return to the owner with the counts.                                                                                                                                    |

The backstop changes two things in Phase B:

- **The argument order.** The option takes a list, so it would swallow a prompt that follows it. Push it directly before `--verbose`, and update the test that pins `--add-dir` before `--verbose`.
- **The claim.** The deny rule removes the tools, but in the offline probe the server stayed in `mcp_servers`. The PRD outcome, the code comment and SECURITY.md must then say "no MCP tool is available" instead of "no MCP server starts".

### If call 4 fails

Call 4 passes when it reports the same zeros as call 3. If it lists a connector that call 3 did not, the repository's settings file overrode the variable. Keep the file and run:

```bash
stage false --strict-mcp-config --settings '{"disableClaudeAiConnectors":true}'
```

The docs say that `true` from any scope is honored for that setting ([settings](https://code.claude.com/docs/en/settings)), and the flag touches no host file. If the call reports 0 servers, return to the owner: Phase B then passes that flag instead of setting the variable, and the PRD's implementation decisions change. If it still lists a connector, stop and return to the owner with the counts.

### Phase A result

Run on 2026-12-28. Calls 5 to 7 were added to the four above. Each result reads: MCP tools / servers (claude.ai connectors, plugin servers, project servers).

| Call | Switches                                                                                  | Image CLI 2.1.346     | Updated CLI 2.1.358   |
| ---- | ----------------------------------------------------------------------------------------- | --------------------- | --------------------- |
| 1    | none (control)                                                                            | 676 / 114 (14, 98, 1) | 673 / 114 (14, 98, 1) |
| 2    | `--strict-mcp-config`                                                                     | 2 / 1 (0, 0, 0)       | 2 / 1 (0, 0, 0)       |
| 3    | call 2 and `ENABLE_CLAUDEAI_MCP_SERVERS=false`                                            | 2 / 1 (0, 0, 0)       | 2 / 1 (0, 0, 0)       |
| 4    | call 3, with a repository `.claude/settings.json` whose `env` sets the variable to `true` | 2 / 1 (0, 0, 0)       | 2 / 1 (0, 0, 0)       |
| 5    | call 3 and `--disallowedTools "mcp__*"`                                                   | 0 / 1 (0, 0, 0)       | 0 / 1 (0, 0, 0)       |
| 6    | call 4 and `--disallowedTools "mcp__*"`                                                   | 0 / 1 (0, 0, 0)       | 0 / 1 (0, 0, 0)       |
| 7    | `ENABLE_CLAUDEAI_MCP_SERVERS=false` alone                                                 | 212 / 107 (0, 105, 1) | 184 / 107 (0, 105, 1) |

- Call 3 left one server with 2 tools, so the third row of the "If call 3 fails" table applied. A plugin registers that server in-process.
- Call 5 is the backstop. It left no MCP tool, and the server stayed listed. Phase B therefore ships the deny rule, and the claim is "no MCP tool is available".
- Call 4 matched call 3, so the "If call 4 fails" step was not needed.

---

## Phase B: the default and the opt-in

**User stories:** 1-3. **Blocked by** Phase A.

Apply the test edits, run the command below and see it red. Then apply the source edits and see it green.

The shipped diff pushes `--strict-mcp-config`, `--disallowedTools` and `mcp__*` directly before `--verbose`, in place of the placement shown below.

### Test edits

`packages/core/src/__tests__/agents.test.ts`:

```diff
@@ -104,2 +104,3 @@
       "stream-json",
+      "--strict-mcp-config",
       "--permission-mode",
@@ -124,3 +125,31 @@
     ]);
-    expect(adapter.containerEnv).toEqual({});
+    expect(adapter.containerEnv).toEqual({
+      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
+    });
+  });
+
+  describe("with RALPH_CLAUDE_MCP", () => {
+    const original = process.env.RALPH_CLAUDE_MCP;
+    afterEach(() => {
+      if (original === undefined) delete process.env.RALPH_CLAUDE_MCP;
+      else process.env.RALPH_CLAUDE_MCP = original;
+    });
+
+    it("loads every MCP source when it is 1", () => {
+      process.env.RALPH_CLAUDE_MCP = " 1 ";
+      expect(buildClaudeArgs(stage, ".ralph-tmp/prompt.md", [])).not.toContain(
+        "--strict-mcp-config"
+      );
+      expect(getAgentAdapter("claude").containerEnv).toEqual({});
+    });
+
+    it.each(["", "0", "true"])("keeps MCP off when it is %j", (value) => {
+      process.env.RALPH_CLAUDE_MCP = value;
+      expect(buildClaudeArgs(stage, ".ralph-tmp/prompt.md", [])).toContain(
+        "--strict-mcp-config"
+      );
+      expect(getAgentAdapter("claude").containerEnv).toEqual({
+        ENABLE_CLAUDEAI_MCP_SERVERS: "false",
+      });
+    });
   });
```

`packages/core/src/__tests__/runner.test.ts`:

```diff
@@ -157,2 +157,3 @@
       expect(claudeArgs.join(" ")).not.toContain(".codex");
+      expect(claudeArgs).toContain("ENABLE_CLAUDEAI_MCP_SERVERS=false");
```

`packages/core/src/__tests__/cli-help.test.ts`:

```diff
@@ -396,2 +396,38 @@

+describe("printConfig claude mcp", () => {
+  const KNOB = "RALPH_CLAUDE_MCP";
+  const original = process.env[KNOB];
+
+  function capture(agent: "claude" | "codex"): string {
+    const write = vi
+      .spyOn(process.stdout, "write")
+      .mockImplementation(() => true);
+    printConfig("ralph-afk", "/repo", "/ctx", "/pkg", { agent });
+    return write.mock.calls.map((call) => String(call[0])).join("");
+  }
+
+  afterEach(() => {
+    if (original === undefined) delete process.env[KNOB];
+    else process.env[KNOB] = original;
+  });
+
+  it("reports MCP off by default and names the opt-in", () => {
+    delete process.env[KNOB];
+    expect(capture("claude")).toContain(
+      "claude mcp            off (RALPH_CLAUDE_MCP=1 to load the MCP servers and claude.ai connectors of this login)"
+    );
+  });
+
+  it("reports the variable turning MCP on", () => {
+    process.env[KNOB] = "1";
+    expect(capture("claude")).toContain(
+      "claude mcp            on (RALPH_CLAUDE_MCP=1)"
+    );
+  });
+
+  it("prints no row for Codex", () => {
+    expect(capture("codex")).not.toContain("claude mcp");
+  });
+});
+
 describe("printConfig codex update", () => {
```

### Source edits

`packages/core/src/agents/claude.ts`:

```diff
@@ -293,2 +293,10 @@

+/**
+ * A stage loads no MCP server and no claude.ai connector unless the operator
+ * sets `RALPH_CLAUDE_MCP=1`, which restores every source the login has.
+ */
+export function claudeMcpEnabled(): boolean {
+  return process.env.RALPH_CLAUDE_MCP?.trim() === "1";
+}
+
 function buildClaudeCommand(
@@ -306,2 +314,3 @@
   args.push("--verbose", "--print", "--output-format", "stream-json");
+  if (!claudeMcpEnabled()) args.push("--strict-mcp-config");
   if (stage.permissionMode) {
@@ -358,3 +367,5 @@
   name: "claude",
-  containerEnv: {},
+  get containerEnv(): Record<string, string> {
+    return claudeMcpEnabled() ? {} : { ENABLE_CLAUDEAI_MCP_SERVERS: "false" };
+  },
   // `ultracode` is left out deliberately: it starts workflow orchestration,
```

`packages/core/src/cli-help.ts`:

```diff
@@ -15,2 +15,3 @@
   CLAUDE_HOME_VOLUME,
+  claudeMcpEnabled,
   claudeUpdateEnabled,
@@ -541,2 +542,8 @@

+  const claudeMcpStatus = claudeMcpEnabled()
+    ? "on (RALPH_CLAUDE_MCP=1)"
+    : "off (RALPH_CLAUDE_MCP=1 to load the MCP servers and claude.ai connectors of this login)";
+  const claudeMcpLine =
+    agent === "claude" ? `  claude mcp            ${claudeMcpStatus}\n` : "";
+
   const codexUpdateStatus = codexUpdateEnabled()
@@ -576,3 +583,3 @@
   node_modules          ${nodeModulesStatus}
-${claudeUpdateLine}${codexUpdateLine}  keep-alive            ${keepAliveStatus}
+${claudeUpdateLine}${claudeMcpLine}${codexUpdateLine}  keep-alive            ${keepAliveStatus}
   max-retries           ${maxRetries}
```

### Verification

```bash
pnpm --filter @daonhan/ralph-core exec vitest run src/__tests__/agents.test.ts src/__tests__/runner.test.ts src/__tests__/cli-help.test.ts src/__tests__/agent-check.test.ts
git diff --check
pnpm -r typecheck
pnpm -r build
pnpm -r test
pnpm test
```

### Acceptance criteria

- [ ] After the test edits, 8 cases fail: 5 in `agents.test.ts`, 1 in `runner.test.ts` and 2 in `cli-help.test.ts`. The opt-in case and the Codex row case pass before and after, because they pin today's behavior.
- [ ] After the source edits, every command above passes.
- [ ] `git diff --stat` names only the two source files and the three test files.
- [ ] Commit subject: `feat(core)!: run Claude stages without MCP unless RALPH_CLAUDE_MCP=1`.

### Release note

release-please builds the changelog from the commit, so the commit names the opt-in. If the owner follows the version rule in `RELEASING.md:129-137`, add these footers:

```
BREAKING CHANGE: Claude stages no longer get MCP tools or claude.ai connectors. Set RALPH_CLAUDE_MCP=1 to load them as before.
Release-As: 1.0.0
```

If the owner chooses a minor release, drop the `!` and both footers. The subject still names the opt-in.

---

## Phase C: docs

**User stories:** 3 and 4. **Blocked by** Phase B. Ship it in the same pull request.

Delegate this pass to a sub-agent and review its diff against Phase B's code. Each item says what the page must state, not the words.

1. `SECURITY.md`, the bullet `Selected-provider host credentials are bind-mounted`: a Claude stage loads no MCP server and no claude.ai connector by default, and `RALPH_CLAUDE_MCP=1` loads all of them without interactive approval. The plugins and hooks of the mounted `~/.claude` still load, and the credentials stay readable. The page says that this is a default and not a boundary: a stage agent with a shell and the mounted login can start its own CLI without the switches.
2. `SECURITY.md`, `### Reducing blast radius`: leave `RALPH_CLAUDE_MCP` unset unless a stage needs an MCP server.
3. `README.md`, the environment-variable table: a `RALPH_CLAUDE_MCP` row after `RALPH_CLAUDE_UPDATE`. Default off, only `1` turns it on, all sources or none, ignored for Codex.
4. `README.md`, troubleshooting: a bullet next to `Codex config, MCP servers, or hooks are missing` for MCP tools missing from a Claude stage. It names the variable and the `claude mcp` row of `--print-config`. It also says that a custom image with a `managed-mcp.json` needs the variable, because the strict flag makes that CLI exit at startup.
5. `docs/ARCHITECTURE.md`: the `agents/claude.ts` row of the module table, the Claude command block (`[--strict-mcp-config]` after `--output-format stream-json`), one paragraph after that block on the two switches and the opt-in, and a `RALPH_CLAUDE_MCP` row in the environment-variable table.

Leave `CONTEXT.md`, the templates, the CHANGELOGs and other PRDs and plans alone.

### Acceptance criteria

- [ ] `grep -c RALPH_CLAUDE_MCP README.md SECURITY.md docs/ARCHITECTURE.md` prints at least 2 for each file. It prints 0 for each on `main` at 4a67240.
- [ ] `pnpm exec prettier --check README.md SECURITY.md docs/ARCHITECTURE.md` is clean.
- [ ] Commit subject: `docs: describe MCP isolation in Claude stages`.

---

## Final proof

The owner runs this, or approves each run: each stage is a real model turn on the owner's login. Run the built `ralph-afk` for one iteration in a throwaway git repository with `RALPH_DOCKER_SOCK=0`, first without the variable and then with `RALPH_CLAUDE_MCP=1`. Count the `system/init` event of each kept log in `.ralph-tmp/logs/` with the `jq` filter from Phase A.

- [x] Without the variable, the event reports 0 MCP tools, 0 connectors, 0 plugin servers and 0 project servers, and the stage completes. A tool server that a plugin registers in-process can still count in `servers`. Result on 2026-12-28, CLI 2.1.358: 0 MCP tools among 26 tools, 1 server listed, and the stage completed.
- [x] With the variable, it reports the sources of Phase A's call 1, apart from the `probe` server. Result: 673 MCP tools and 113 servers, of which 14 were connectors and 98 plugin servers.

## Rollback

Revert the merge. No run log, history format, volume or image changes.
