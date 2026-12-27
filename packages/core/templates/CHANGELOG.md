# Changelog

## [0.11.0](https://github.com/daonhan/ralph/compare/ralph-sandbox-v0.10.0...ralph-sandbox-v0.11.0) (2026-12-27)


### Features

* **templates:** add unattended-run rules to every stage prompt ([1917fdd](https://github.com/daonhan/ralph/commit/1917fddc304b0b2f1790bae023179437cc5f4caa))
* **templates:** add unattended-run rules to every stage prompt ([b10b0ce](https://github.com/daonhan/ralph/commit/b10b0ceb40070e942348637167179db8e4db7580))


### Bug Fixes

* **review:** pin each limit and cover every text the agent reads ([65d8742](https://github.com/daonhan/ralph/commit/65d8742629a0cf97ba806bf42d171df8ef2886a8))

## [0.10.0](https://github.com/daonhan/ralph/compare/ralph-sandbox-v0.9.1...ralph-sandbox-v0.10.0) (2026-12-13)


### Features

* **core:** add --check-agent and bump the pinned Codex CLI ([ba5c232](https://github.com/daonhan/ralph/commit/ba5c232bef6daf15abaffb62cb4e20de443f59d8))


### Bug Fixes

* **sandbox:** bump pinned Codex CLI to 0.177.3 ([1a75100](https://github.com/daonhan/ralph/commit/1a7510026226873884b663ffa0db84035679afc4))

## [0.9.1](https://github.com/daonhan/ralph/compare/ralph-sandbox-v0.9.0...ralph-sandbox-v0.9.1) (2026-09-30)


### Miscellaneous Chores

* **repo:** prepare agents and streamline CI ([4e6b656](https://github.com/daonhan/ralph/commit/4e6b6564fde2e0099ef76e83a64d19c226c78a8c))
* **repo:** prepare agents and streamline CI ([41d3998](https://github.com/daonhan/ralph/commit/41d399846820a14f9d9991c9e883f9f1c73984fc))

## [0.9.0](https://github.com/daonhan/ralph/compare/ralph-sandbox-v0.8.1...ralph-sandbox-v0.9.0) (2026-09-23)


### Features

* **core:** default to Opus 5.5 and GPT-6 Sol; pin Codex 0.156.1 ([4849b25](https://github.com/daonhan/ralph/commit/4849b25cabeec8773d1440dad6d70eb4428ee830))
* **core:** default to Opus 5.5 and GPT-6 Sol; pin Codex 0.156.1 ([4ffd108](https://github.com/daonhan/ralph/commit/4ffd10828166818f3ce9b2095d25a6bc9a4177c2))

## [0.8.1](https://github.com/daonhan/ralph/compare/ralph-sandbox-v0.8.0...ralph-sandbox-v0.8.1) (2026-09-22)


### Bug Fixes

* **core:** render current GitHub issue context safely ([210d0bb](https://github.com/daonhan/ralph/commit/210d0bbf162d96d94e4bac98cc4c4bfb32fb96f5))
* **core:** render current GitHub issue context safely ([67b01ff](https://github.com/daonhan/ralph/commit/67b01ff60663037476e41c0552da1ca6a322c992))

## [0.8.0](https://github.com/daonhan/ralph/compare/ralph-sandbox-v0.7.1...ralph-sandbox-v0.8.0) (2026-09-12)


### Features

* **sandbox:** refresh the Codex CLI before every stage ([c42d603](https://github.com/daonhan/ralph/commit/c42d603c693d439b0940a3b5d3e046ac71372642))


### Bug Fixes

* **sandbox:** bump pinned Codex CLI to 0.154.0 ([d33c6d9](https://github.com/daonhan/ralph/commit/d33c6d9cab9ec205b2081c80beeb69364b7a8e61))

## [0.7.1](https://github.com/daonhan/ralph/compare/ralph-sandbox-v0.7.0...ralph-sandbox-v0.7.1) (2026-09-12)


### Bug Fixes

* **runner:** author sandbox commits with the host git identity ([5dc4a8a](https://github.com/daonhan/ralph/commit/5dc4a8aa941118e65a7ae6d047b7b3088218f7cd))

## [0.7.0](https://github.com/daonhan/ralph/compare/ralph-sandbox-v0.6.1...ralph-sandbox-v0.7.0) (2026-09-10)


### Features

* **skills:** mount the shipped skills and use ralph-tdd ([55231ec](https://github.com/daonhan/ralph/commit/55231ec0fa156c56be5d571b3a622345679b2036))
* **skills:** ship the ralph-tdd skill and mount it into every stage ([d9121f5](https://github.com/daonhan/ralph/commit/d9121f578bba75742219bddde7e0b172adcbae64))
* **skills:** ship the ralph-tdd skill in the core templates ([e50aa6a](https://github.com/daonhan/ralph/commit/e50aa6a4142e079db0f8e7b52ea2c33a781b9f88))


### Bug Fixes

* **review:** quote the ralph-tdd description so the YAML parses ([0771f88](https://github.com/daonhan/ralph/commit/0771f88367a600da2cc1754c5d55b0907f12cd83))

## [0.6.1](https://github.com/daonhan/ralph/compare/ralph-sandbox-v0.6.0...ralph-sandbox-v0.6.1) (2026-09-09)


### Bug Fixes

* **core:** gate only on a standalone NO MORE TASKS line ([246a4d8](https://github.com/daonhan/ralph/commit/246a4d80215d7eeca1ce0a98dd95078066500b38))

## [0.6.0](https://github.com/daonhan/ralph/compare/ralph-sandbox-v0.5.0...ralph-sandbox-v0.6.0) (2026-09-08)


### Features

* **core:** skip the reviewer stage when the implementer left HEAD unchanged ([1406a0c](https://github.com/daonhan/ralph/commit/1406a0c6b6707e22573d5f2d09aa990aa05faf65))

## [0.5.0](https://github.com/daonhan/ralph/compare/ralph-sandbox-v0.4.0...ralph-sandbox-v0.5.0) (2026-09-08)


### Features

* **core:** inject iteration history into implementer prompt ([20e8604](https://github.com/daonhan/ralph/commit/20e860445cbe5500249be879a56709b71e0a7172))
* **core:** iteration history under .ralph/history, injected as {{ HISTORY }} ([d488cb7](https://github.com/daonhan/ralph/commit/d488cb7e3bd65c0397de061f168ae69f16460bd5))

## [0.4.0](https://github.com/daonhan/ralph/compare/ralph-sandbox-v0.3.0...ralph-sandbox-v0.4.0) (2026-07-21)


### Features

* **sandbox:** install Codex CLI ([73f0b01](https://github.com/daonhan/ralph/commit/73f0b017f819d9df55637fac6021d0ed460d0497))

## [0.3.0](https://github.com/daonhan/ralph/compare/ralph-sandbox-v0.2.3...ralph-sandbox-v0.3.0) (2026-07-16)


### Features

* **sandbox:** add baseline Python runtime ([8e35576](https://github.com/daonhan/ralph/commit/8e3557665beb2e581f91611357440bc1d41f95f0))
* **sandbox:** add uv tooling ([2f42a4a](https://github.com/daonhan/ralph/commit/2f42a4a08c9f8b9ac0c3956a9575fb69edf15314))

## [0.2.3](https://github.com/daonhan/ralph/compare/ralph-sandbox-v0.2.2...ralph-sandbox-v0.2.3) (2026-06-05)


### Bug Fixes

* **ghafk:** fail loud on gh issue-fetch errors instead of false-completing ([74832b8](https://github.com/daonhan/ralph/commit/74832b80d44b3357c4d197e6d282048336d8cfa4))
* **ghafk:** remove silent fallbacks for issue list commands ([bd2b94d](https://github.com/daonhan/ralph/commit/bd2b94d1aa39f3d316fbd02ef3826f4c7e5c7f09))
* **ghafk:** surface issue fetch failures ([0e5d3a2](https://github.com/daonhan/ralph/commit/0e5d3a2b4910db22f1eef4907c9b105857a96340))

## [0.2.2](https://github.com/daonhan/ralph/compare/ralph-sandbox-v0.2.1...ralph-sandbox-v0.2.2) (2026-06-03)


### Bug Fixes

* retarget the plan/PRD playbook and dedup the shared playbook body ([d950995](https://github.com/daonhan/ralph/commit/d9509958fd4f7fd24c71c722953b99a493321737))

## [0.2.1](https://github.com/daonhan/ralph/compare/ralph-sandbox-v0.2.0...ralph-sandbox-v0.2.1) (2026-05-21)


### Bug Fixes

* **core:** spill heavy template output to side files ([0571a67](https://github.com/daonhan/ralph/commit/0571a67728a7ae4353a24ba1bfa0a2d2433952dd))

## [0.2.0](https://github.com/daonhan/ralph/compare/ralph-sandbox-v0.1.1...ralph-sandbox-v0.2.0) (2026-05-21)


### Features

* add ralph-sandbox synthetic image component ([ba29f18](https://github.com/daonhan/ralph/commit/ba29f18623fd75e873e7fd3e8f917c232f0ef230))
* global CLI install + container git fix ([fe6e181](https://github.com/daonhan/ralph/commit/fe6e181c47cc4f2caef9934ab7c50f8d7a906fb0))


### Code Refactoring

* restructure CLI scripts and templates ([6de08b2](https://github.com/daonhan/ralph/commit/6de08b2fd59ad0aeefefd636052addebda3d6a64))
* update templates to use try-shell syntax for improved error handling ([a50e504](https://github.com/daonhan/ralph/commit/a50e504dc013bc88709ec2563b5a6d9f25da1764))
