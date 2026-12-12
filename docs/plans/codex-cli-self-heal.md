# Plan: the Codex setup script heals a broken CLI volume

> Slice ID: `codex-cli-self-heal` · Slice 182 ([issue #182](https://github.com/daonhan/ralph/issues/182), [issue #183](https://github.com/daonhan/ralph/issues/183)).

**Goal:** a Codex stage repairs a volume whose CLI does not start, rolls back an update that breaks it, clears a killed install's leftovers, serialises all of it on a kernel lock, and ends with exit 78 and one `ralph:` line when it cannot repair.

**Spec:** [PRD](../prd/codex-cli-self-heal.md).

**Base:** `main` at cde0f48.

## Architectural decisions

- Only `codexSetupScript()` in `packages/core/src/agents/codex.ts` changes. `loop.ts`, `runner.ts` and `render.ts` do not, so no agent-name branch appears outside `packages/core/src/agents/`.
- The guarded step runs only when updates are on and `NPM_CONFIG_PREFIX` is set and `flock` exists. Otherwise the script is byte-for-byte today's.
- The lock is `flock -w 600` on `$NPM_CONFIG_PREFIX/.ralph-codex-update.lock` through file descriptor 9. Each npm step is cut with `timeout -k 10 240`.
- Exit 78 means "Codex CLI unrepairable". Every new message starts `ralph: ` and goes to stderr. stdout stays the JSONL the runner decodes.
- `RALPH_CODEX_UPDATE=0` is unchanged.

## Invariants

- Provider differences stay in `packages/core/src/agents/`.
- Commit identity is harness-owned. Never set `user.*` or pass `--author`.
- No consumer repository name and no host path from the owner's evidence appears in code, docs or commits.
- Historical records stay untouched: other PRDs and plans, `docs/superpowers`, `docs/reviews`, CHANGELOGs.
- Never run a Ralph Codex stage, and never touch the Docker volume `ralph-codex-cli` or `ralph-codex-cli-repro-20261212`. The sandbox has no docker CLI anyway.

---

## Phase A: guarded update, repair and lock in the setup script

**User stories:** 1-7.

### What to build

The tests come first. Apply the four test edits, run the file and see it red. Then apply the three source edits and see it green. The blocks below were cut from the files they were executed in at plan time. Apply them unchanged. Ralph's reviewer still commits a `fix(review):` for a defect it confirms in dictated code, with the failing case first, rather than leaving it for REVIEW because the text was dictated.

**Test edit 1.** In `packages/core/src/__tests__/agents.test.ts`, replace the import lines before `import { afterEach, describe, expect, it } from "vitest";`:

```ts
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
```

with:

```ts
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
```

**Test edit 2.** In the same file's import from `"../agents/codex.js"`, add `codexSetupScript,` on its own line after `buildCodexArgs,`.

**Test edit 3.** Replace the whole `const setupScript =` literal in the `Codex adapter` describe (it ends with `'exec "$0" "$@"';`) with:

<!-- prettier-ignore -->
```ts
  const setupScript =
    'mkdir -p "$CODEX_HOME"; ' +
    'if [ -n "$NPM_CONFIG_PREFIX" ] && command -v flock >/dev/null; then ' +
    "{ if flock -w 600 9; then " +
    'rm -rf "$NPM_CONFIG_PREFIX"/lib/node_modules/@openai/.codex-*; ' +
    "prev=$(codex --version 2>/dev/null); prev=${prev#codex-cli }; " +
    'if [ -n "$prev" ]; then timeout -k 10 240 codex update 1>&2 || true; fi; ' +
    "if ! codex --version >/dev/null 2>&1; then " +
    'case "$prev" in [0-9]*) want=$prev ;; *) want=latest ;; esac; ' +
    'rm -rf "$NPM_CONFIG_PREFIX/lib/node_modules/@openai/codex" "$NPM_CONFIG_PREFIX/bin/codex"; ' +
    'timeout -k 10 240 npm install -g "@openai/codex@$want" 1>&2; rc=$?; ' +
    "if ! codex --version >/dev/null 2>&1; then " +
    'case $rc in 0) why="npm exit 0: the release may still be publishing its platform package"; when="in a few minutes" ;; ' +
    '*) why="npm exit $rc"; when="once the npm registry answers" ;; esac; ' +
    'echo "ralph: the Codex CLI in volume ralph-codex-cli does not start after npm install -g @openai/codex@$want ($why); rerun $when, or remove the volume when no Ralph run uses it: docker volume rm ralph-codex-cli" >&2; ' +
    "exit 78; " +
    "fi; " +
    'if [ -n "$prev" ]; then ' +
    'echo "ralph: codex update left the Codex CLI in volume ralph-codex-cli unable to start; rolled back to $(codex --version)" >&2; ' +
    "else " +
    'echo "ralph: repaired the Codex CLI in volume ralph-codex-cli: $(codex --version)" >&2; ' +
    "fi; " +
    "fi; " +
    "else " +
    'echo "ralph: another stage held the Codex CLI update lock in volume ralph-codex-cli for 600 s; this stage skips the update" >&2; ' +
    "fi; " +
    '} 9>>"$NPM_CONFIG_PREFIX/.ralph-codex-update.lock"; ' +
    "else codex update 1>&2 || true; fi; " +
    "for f in auth.json config.toml AGENTS.md; do " +
    'if [ -f "/mnt/codex-creds/$f" ]; then cp "/mnt/codex-creds/$f" "$CODEX_HOME/"; fi; ' +
    "done; " +
    'exec "$0" "$@"';
```

**Test edit 4.** In the test that asserts `expect(args[2]).not.toContain("codex update");`, add these two lines right after that line:

<!-- prettier-ignore -->
```ts
      expect(args[2]).not.toContain("npm install");
      expect(args[2]).not.toContain("flock");
```

**Test edit 5.** Append this to the end of the file:

```ts
// The real setup script under bash, with stub `codex` and `npm`. The stub
// codex lives in the volume's bin, as the real one does, so the repair's
// `rm -rf` removes it and only the stub npm puts it back. Stub state lives in
// files: `state` is the installed CLI (a version, or `broken`: the launcher
// throws), `update` what `codex update` installs (a version, `broken` or
// `fail`), `registry` how npm answers (`up`, `down`, or `lagging`: exit 0
// without the platform package). Both stubs log the lock if they run without
// it. Linux only: the script needs flock and timeout, and bash on a Windows
// PATH may be WSL's.
const CODEX_STUB = [
  "#!/usr/bin/env bash",
  'lock="$NPM_CONFIG_PREFIX/.ralph-codex-update.lock"',
  'state=$(cat "$STUB/state")',
  'if [ "$1" != --version ]; then echo "$1" >> "$STUB/calls"; fi',
  'if [ "$state" = broken ]; then',
  '  echo "Error: Missing optional dependency @openai/codex-linux-x64." >&2',
  "  exit 1",
  "fi",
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

// Stands in for `timeout -k 10 240 <command>`: the command named in
// `$STUB/hang` is cut as if it ran past 240 s (a cut `codex update` leaves the
// launcher without its native package), and every other command runs.
const HANG_TIMEOUT_STUB = [
  "#!/usr/bin/env bash",
  "shift 3",
  'if [ "$1" = "$(cat "$STUB/hang")" ]; then',
  '  if [ "$1" = codex ]; then echo broken > "$STUB/state"; fi',
  '  echo "timeout $1" >> "$STUB/calls"',
  "  exit 124",
  "fi",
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
      /** npm's `.codex-*` directory left by an install killed halfway. */
      leftover?: boolean;
      /** false: an image without the agent-owned npm prefix. */
      prefix?: boolean;
      /** false: an image without flock. */
      flock?: boolean;
      /** Another stage holds the update lock past the 600 s wait. */
      busy?: boolean;
      /** The npm step that runs past its 240 s cut. */
      hang?: "codex" | "npm";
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
      const tool = (name: string, body: string) => {
        writeFileSync(join(tools, name), body);
        chmodSync(join(tools, name), 0o755);
      };
      writeFileSync(join(stub, "codex"), CODEX_STUB);
      chmodSync(join(stub, "codex"), 0o755);
      tool("npm", NPM_STUB);
      if (volume.busy) tool("flock", BUSY_FLOCK_STUB);
      if (volume.hang) tool("timeout", HANG_TIMEOUT_STUB);
      const codex =
        volume.prefix === false
          ? join(tools, "codex")
          : join(prefix, "bin", "codex");
      copyFileSync(join(stub, "codex"), codex);
      chmodSync(codex, 0o755);
      writeFileSync(join(stub, "state"), volume.state);
      writeFileSync(join(stub, "update"), volume.update ?? "fail");
      writeFileSync(join(stub, "registry"), volume.registry ?? "up");
      writeFileSync(join(stub, "latest"), "0.177.3");
      writeFileSync(join(stub, "hang"), volume.hang ?? "");
      // Without flock the system directories cannot be on PATH, so only the
      // commands the plain update path runs are linked in.
      for (const name of ["bash", "cat", "mkdir"]) {
        const found = spawnSync("bash", ["-c", `command -v ${name}`], {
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
          ...(volume.flock === false ? [system] : ["/usr/bin", "/bin"]),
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
        calls: lines("calls"),
        npm: lines("npm.log"),
        state: readFileSync(join(stub, "state"), "utf8").trim(),
        leftover: existsSync(join(scope, ".codex-3VTs2Vhq")),
        lockFile: existsSync(join(prefix, ".ralph-codex-update.lock")),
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
    });

    it("keeps a working CLI when the update fails", () => {
      const run = runSetup({ state: "0.156.1", update: "fail" });
      expect(run.status).toBe(0);
      expect(run.stdout).toBe(exec);
      expect(run.calls).toEqual(["update", "exec"]);
      expect(run.npm).toEqual([]);
      expect(run.state).toBe("0.156.1");
    });

    it("clears a killed install's leftover so the update runs", () => {
      const run = runSetup({
        state: "0.156.1",
        update: "0.177.3",
        leftover: true,
      });
      expect(run.status).toBe(0);
      expect(run.stdout).toBe(exec);
      expect(run.npm).toEqual([]);
      expect(run.state).toBe("0.177.3");
      expect(run.leftover).toBe(false);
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
        "ralph: the Codex CLI in volume ralph-codex-cli does not start after npm install -g @openai/codex@latest (npm exit 124); rerun once the npm registry answers, or remove the volume when no Ralph run uses it: docker volume rm ralph-codex-cli"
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
      expect(run.lastError).toBe(
        "ralph: another stage held the Codex CLI update lock in volume ralph-codex-cli for 600 s; this stage skips the update"
      );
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
  }
);
```

Run the per-phase command below. Expected red, measured at plan time against today's `codex.ts`: 15 of 72 fail: the five setup-script literal cases (`builds isolated default args` and four siblings) and 10 of the 12 bash cases. The two plain-update cases pass on today's script.

**Source edit 1.** In `packages/core/src/agents/codex.ts`, in the comment above `export const CODEX_CLI_VOLUME`, replace:

```ts
 * directory is a named volume shared by every workspace on the host, so the
 * download is paid once and every later stage costs a version check.
```

with:

```ts
 * directory is a named volume shared by every workspace on the host, so the
 * installed CLI outlives the stage. npm's download cache is not in the volume,
 * so every stage's update downloads the release again.
```

**Source edit 2.** Insert this block right after the line `const CODEX_UPDATE_STEP = "codex update 1>&2 || true; ";` and its blank line, before `export function codexSetupScript(): string {`:

```ts
/**
 * npm can leave the volume's CLI unable to start: a release whose platform
 * package npm did not resolve (the launcher then throws `Missing optional
 * dependency @openai/codex-linux-x64`), or an install killed halfway, whose
 * leftover `.codex-*` directory makes every later `npm install -g` fail
 * ENOTEMPTY. A CLI that does not start cannot run `codex update`, so without
 * this step the volume stays broken for every later stage. `codex --version`
 * is the check: the launcher answers it only by starting the native binary,
 * though that does not prove a model turn will run.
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
 * more to die), so the lock is held well under the 600 s a waiting stage
 * gives it; a stage whose wait runs out touches nothing, says so in one line
 * and runs the installed CLI. The lock is released before `exec`. An image
 * without the agent-owned prefix (no `NPM_CONFIG_PREFIX`) or without `flock`
 * keeps the plain update.
 */
const CODEX_GUARDED_UPDATE_STEP =
  'if [ -n "$NPM_CONFIG_PREFIX" ] && command -v flock >/dev/null; then ' +
  "{ if flock -w 600 9; then " +
  'rm -rf "$NPM_CONFIG_PREFIX"/lib/node_modules/@openai/.codex-*; ' +
  "prev=$(codex --version 2>/dev/null); prev=${prev#codex-cli }; " +
  'if [ -n "$prev" ]; then timeout -k 10 240 codex update 1>&2 || true; fi; ' +
  "if ! codex --version >/dev/null 2>&1; then " +
  'case "$prev" in [0-9]*) want=$prev ;; *) want=latest ;; esac; ' +
  'rm -rf "$NPM_CONFIG_PREFIX/lib/node_modules/@openai/codex" "$NPM_CONFIG_PREFIX/bin/codex"; ' +
  'timeout -k 10 240 npm install -g "@openai/codex@$want" 1>&2; rc=$?; ' +
  "if ! codex --version >/dev/null 2>&1; then " +
  'case $rc in 0) why="npm exit 0: the release may still be publishing its platform package"; when="in a few minutes" ;; ' +
  '*) why="npm exit $rc"; when="once the npm registry answers" ;; esac; ' +
  `echo "ralph: the Codex CLI in volume ${CODEX_CLI_VOLUME} does not start after npm install -g @openai/codex@$want ($why); rerun $when, or remove the volume when no Ralph run uses it: docker volume rm ${CODEX_CLI_VOLUME}" >&2; ` +
  "exit 78; " +
  "fi; " +
  'if [ -n "$prev" ]; then ' +
  `echo "ralph: codex update left the Codex CLI in volume ${CODEX_CLI_VOLUME} unable to start; rolled back to $(codex --version)" >&2; ` +
  "else " +
  `echo "ralph: repaired the Codex CLI in volume ${CODEX_CLI_VOLUME}: $(codex --version)" >&2; ` +
  "fi; " +
  "fi; " +
  "else " +
  `echo "ralph: another stage held the Codex CLI update lock in volume ${CODEX_CLI_VOLUME} for 600 s; this stage skips the update" >&2; ` +
  "fi; " +
  '} 9>>"$NPM_CONFIG_PREFIX/.ralph-codex-update.lock"; ' +
  "else " +
  CODEX_UPDATE_STEP +
  "fi; ";
```

**Source edit 3.** In `codexSetupScript()`, replace:

```ts
    (codexUpdateEnabled() ? CODEX_UPDATE_STEP : "") +
```

with:

```ts
    (codexUpdateEnabled() ? CODEX_GUARDED_UPDATE_STEP : "") +
```

### Per-phase verification

```bash
pnpm --filter @daonhan/ralph-core exec vitest run src/__tests__/agents.test.ts
pnpm --filter @daonhan/ralph-core typecheck
```

### Acceptance criteria

- [ ] Before the source edits, the vitest command above is red: 15 of 72 fail: the five setup-script literal cases (`builds isolated default args` and four siblings) and 10 of the 12 bash cases. The two plain-update cases pass on today's script.
- [ ] After them it is green: 72 tests in `agents.test.ts` (60 before this slice, plus 12), the 12 under `Codex setup script under bash`. Typecheck passes.
- [ ] `grep -c 'CODEX_GUARDED_UPDATE_STEP' packages/core/src/agents/codex.ts` prints 2 (the declaration and its one use).
- [ ] `grep -c 'exit 78' packages/core/src/agents/codex.ts` prints 2 (the comment and the script).
- [ ] `git diff --stat` for the phase names only `packages/core/src/agents/codex.ts` and `packages/core/src/__tests__/agents.test.ts`.
- [ ] Commit subject: `fix(core): heal a broken Codex CLI volume before each stage`.

---

## Phase B: docs

**User stories:** 8. **Blocked by** Phase A.

### What to build

Delegate this docs pass to a sub-agent and review its diff for accuracy against Phase A's code, scope and links before committing. Each item says what the page must state, not the words. Keep every page's existing style and wrap width. Name no consumer repository and no host path.

1. `README.md`, the paragraph that starts `The Codex CLI works the same way` (Requirements section): after the update sentence, say that each stage then checks `codex --version`. A CLI that does not start is reinstalled with npm: the version that ran before the update (a rollback), else `latest`. Stages on one host take turns through a lock file in the volume. A CLI that still does not start ends the stage with exit code 78.
2. `README.md`, the troubleshooting bullet ``**`docker  …` Codex update chatter before every Codex stage**``: replace its sentence `If the update fails (offline, registry down) the stage runs with whatever version is installed.` A failed update leaves a CLI that still starts in place; a CLI that does not start is repaired or rolled back as above, and the stage says so in one `ralph:` line.
3. `README.md`, a new troubleshooting bullet right after the ``**Codex update fails with `EACCES` …**`` bullet. Its lead names `` `Missing optional dependency @openai/codex-linux-x64` `` (or `-linux-arm64`) and the exit-78 line `ralph: the Codex CLI in volume ralph-codex-cli does not start after npm install -g @openai/codex@<version> …`. Its body states:
   - the cause: the volume holds the Codex launcher without its native package, from a release npm installed before its platform package resolved, or from an install killed halfway;
   - current Ralph repairs it on the next Codex stage under the lock, and prints `ralph: repaired …` or `ralph: codex update left … rolled back to …`;
   - on exit 78: `npm exit 0` means the release may still be publishing, so rerun in a few minutes; any other npm exit means rerun once the registry answers; as a last resort `docker volume rm ralph-codex-cli` when no Ralph run uses it (refused while one does), after which the next stage re-seeds the volume from the image;
   - `ralph: another stage held the Codex CLI update lock …` means another stage on the host held the lock for 600 s, and this stage ran the installed CLI;
   - Ralph releases before this change cannot repair the volume, and they take no lock, so upgrade every Ralph install on a host together.
4. `docs/ARCHITECTURE.md`, the module table row for `agents/codex.ts`: name the CLI check, repair and update lock beside "per-stage `codex update`".
5. `docs/ARCHITECTURE.md`, the argv-shape block line `bash -c 'mkdir -p "$CODEX_HOME"; codex update 1>&2 || true; <copy creds into $CODEX_HOME>; exec "$0" "$@"' \`: replace the update with a placeholder that names the guarded step (lock, update, check, repair or exit 78), and keep the comment above it true.
6. `docs/ARCHITECTURE.md`, the paragraph that starts `Codex works the same way, for a sharper reason`: describe the guarded step as in item 1, plus the lock (`flock -w 600` on `.ralph-codex-update.lock` in the volume root, released by the kernel when a stage dies), the 240 s cut on each npm step, the plain update kept for images without `NPM_CONFIG_PREFIX` or `flock`, and the `ralph:` lines on stderr.
7. `docs/ARCHITECTURE.md`, the `**Codex CLI volume:**` bullet: add the lock file in the volume root.
8. `SECURITY.md`, the bullet `**The Codex sandbox does the same.**`: add that when the CLI does not start, the setup script removes the package from that prefix and reinstalls it with `npm install -g @openai/codex@<version>`, with the same npm trust.

Leave these alone: `CONTEXT.md` (its line stays true), the `--print-config` text in `cli-help.ts`, the README env table row for `RALPH_CODEX_UPDATE`, every CHANGELOG and every historical PRD and plan.

### Per-phase verification

```bash
grep -cF 'Missing optional dependency' README.md
grep -cF 'linux-arm64' README.md
grep -cE 'exit (code )?78' README.md
grep -cF 'ralph-codex-update.lock' docs/ARCHITECTURE.md
grep -cF 'codex update 1>&2 || true; <copy creds' docs/ARCHITECTURE.md
npx prettier --check README.md docs/ARCHITECTURE.md SECURITY.md
```

### Acceptance criteria

- [ ] The first four greps each print at least 1. Each prints 0 before this phase.
- [ ] The fifth grep prints 0. It prints 1 before this phase.
- [ ] Prettier check is clean.
- [ ] `git diff --stat` for the phase names only `README.md`, `docs/ARCHITECTURE.md` and `SECURITY.md`.
- [ ] Commit subject: `docs: describe the Codex CLI check, repair and update lock`.

---

## REVIEW-owned checks

BUILD does not run these, and no issue body carries them.

- Whole gate on the host: `pnpm -r typecheck`, `pnpm -r build`, `pnpm -r test`, `pnpm test`. On Windows the new suite is skipped, so CI's Linux run is its host gate.
- The strip battery recorded in the PRD's property census, rerun on the built branch's `codex.ts`.
- Live proof on throwaway copies of `ralph-codex-cli-repro-20261212`, with the script taken from the built `dist` by `node` (never retyped) and run as `docker run --rm -e CODEX_HOME=/home/agent/.codex -v <throwaway>:/home/agent/.npm-global --entrypoint bash daonhan/ralph-sandbox:latest -c "<script>" codex --version`. Record before and after for: copy A online (heals, exit 0, the repaired line, then a plain `codex --version` prints a version); copy B with `--network none` (exit 78, empty stdout, the exit-78 line last); copy C online while another container holds `flock` on the copy's lock file (the stage waits, then proceeds once the holder ends). Remove every throwaway, then show the repro still reads `0.173.0` with an empty `@openai/` directory. Never mount `ralph-codex-cli`.
- No Ralph Codex stage runs on this host for this slice.

## BUILD notes (recurring sandbox blockers)

- The sandbox has no docker CLI. Every docker check is REVIEW's.
- Core tests outside `agents.test.ts` carry known sandbox-only failures (git identity, the CRLF skill-name case). They are not this slice's, and the phases do not run those files.
- The bind-mounted checkout shows many unrelated files modified (CRLF on the mount). Stage this phase's files by explicit path, never `-a`.
- The pre-commit hook needs `prek`, which the sandbox lacks. Run its steps by hand (`pnpm exec prettier --check <the phase's files>`, `pnpm typecheck`), then commit with `-c core.hooksPath=/dev/null`.

## Rollback

Revert the merge. Nothing persisted changes. The empty lock file left in the volume is read by nothing once the change is gone.
