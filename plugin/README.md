# dsh-canness

The [CANNESS](../README.en.md) 1.2.0-rc.1 plugin package for DeepSeek Harness 0.4.x (current compatibility target: 0.4.0-rc.1). It provides operator generation, local packaging and checks, remote Ascend NPU evaluation, and CANNBench export.

## Build and load

Run these commands from this package directory. Node.js 24.22.3+ (or 26.13.1+) and pnpm 11 are used for development.

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm build
node lib/health.js
pnpm kb:validate
```

Link this directory into a dsh profile with `dsh plugin --profile canness-web add "/absolute/path/to/CANNESS/plugin"`. The Web profile provides the CANNESS workbench: the sidebar exposes overview, task workbench, template library, server configuration and history; the overview provides a task composer, quick actions, statistics and recent tasks. It also covers one-way session isolation, working-directory management, task templates, and user behavior templates for the dedicated system prompt, together with the CANNLab connection service. See the [setup guide](../docs/guides/setup.md) for profile creation, path resolution, and credentials, and the [workbench design](../docs/design/07-workbench.md) for data locations and the prompt strategy.

dsh loads `lib/`. Rebuild and reload after editing `src/`. The next tool call reads changes to knowledge entries and package templates from disk.

The health command reports `CANNESS_HEALTH` with the status of the built bundles and installed peer ABI. See the [1.2.0 upgrade guide](../docs/contracts/1.2.0-migration.md) for DSH 0.4 compatibility and workbench migration.

## Tool groups

- `canness-knowledge` provides `kb_search`.
- `canness-generator` provides `submit_spec`, `write_operator`, `build_test_package`, `write_package_file`, and `export_submission`.
- `canness-eval` provides `preflight_evaluation`, `run_evaluation`, and `fetch_remote_file`.
- `canness-loop` applies the session-scoped iteration policy. `canness` and `canness-remote` provide the Web workbench and the host-side connection routes. `canness-workbench` owns CANNESS workbench membership and the behavior-template routes, and binds the dedicated system prompt to registered CANNESS sessions.

See the [tool reference](../docs/reference/tools.md) for arguments, the kernel ABI, and artifact formats, and the [remote guide](../docs/guides/remote-evaluation.md) for runner behavior.

## Package layout

- `src/` contains the plugin entries, tool schemas, and evaluation and knowledge logic. `src/client/` contains the workbench UI, server configuration panel, and behavior-template manager. `src/workbench/` contains the Host membership store and prompt strategy/injection modules.
- `templates/build-contract/` contains the test harness. `templates/cannbench/` contains the direct-launch export skeleton.
- `remote/runner.py` executes the test package on the NPU host.
- `knowledge_base/` contains structured entries and legacy notes. Add entries with the [authoring guide](../docs/guides/knowledge-base-authoring.md).
- `tests/` contains unit tests and local integration fixtures.

[MIT License](../LICENSE)
