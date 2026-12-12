---
name: shared-volume-self-heal
description: A self-heal step that rm -rf's and reinstalls into a host-wide shared volume (ralph-codex-cli, ralph-claude-home) must be checked against concurrent stages and against "still runs but can never update" states
metadata:
  type: feedback
---

A repair that deletes and reinstalls a CLI inside a named volume shared by every workspace on the host is safe only when nothing else is writing that volume. Another workspace's stage may be mid-update at the same time. Its half-written state looks "broken" to the healer, which then deletes the other stage's in-progress install and races a second `npm install -g` into the same prefix. A transient race becomes thrash, and the "unrepairable" hint (`docker volume rm`) is refused while the volume is in use.

A "does the CLI start" health check also misses a working CLI that can never update again. For example, a leftover npm retired dir (`@openai/.codex-XXXX`) makes every later install fail with ENOTEMPTY, while `codex --version` still passes. The CLI then ages silently until the server refuses it.

**Why:** 2026-12-12 codex-cli-self-heal plan (slice-182) dismissed locking as "unevidenced" while adding `rm -rf` of the shared prefix. The README already documents two loops sharing these volumes. Related: [[cache-volume-shadows-new-image]], [[guard-vs-own-leftovers]].

**How to apply:** For any setup-script repair on a shared volume, require a cross-container lock (`flock` on a file in the volume) around update, verify and repair. Also require the health check to cover "update blocked by leftovers" as well as "CLI does not start". Check that the failure hint is correct when the cause is network, not corruption.
