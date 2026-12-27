# CANNESS

[简体中文](README.md) · [Documentation](docs/README.md) · [Download v1.2.0-rc.1](https://github.com/Hanerson/CANNESS/releases/tag/v1.2.0-rc.1) · [Changelog](CHANGELOG.md) · [1.2.0 migration](docs/contracts/1.2.0-migration.md)

![CI](https://github.com/Hanerson/CANNESS/actions/workflows/ci.yml/badge.svg)
![version](https://img.shields.io/badge/version-1.2.0--rc.1-blue)
![license](https://img.shields.io/badge/license-MIT-green)
![node](https://img.shields.io/badge/node-%E2%89%A524.22.3-brightgreen)

CANNESS is a [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (dsh) plugin for Ascend CANN operator
development. It connects *operator specification → kernel → reproducible test package → remote NPU evaluation →
budgeted iteration → CANNBench submission* into one auditable loop, so every conclusion traces back to source, a package
fingerprint and a remote report instead of logs scattered across one-off scripts.

## Capabilities

| Area | What it does |
|---|---|
| Specification and target | `submit_spec` declares tensor contracts, attributes, the performance goal and the target hardware (`pinned` / `portable`). When the detected SoC disagrees with the declaration, the tool returns `declared`/`detected` and waits for the user to save the `approvalId` in settings before confirming. |
| Local preflight | `preflight_evaluation` checks the package fingerprint, compiles the real `golden.h` against independent reference vectors and runs a per-dtype kernel syntax check. Remote budget is untouched. |
| Packaging and provenance | `build_test_package` renders build contract v1, `manifest.json`, `run_once.sh`, `config.json` and provenance records; declared `sha256` values can be verified against source files. A stale `lib/` makes export and evaluation refuse to run. |
| Remote evaluation | `run_evaluation` uploads the package over SSH, compiles on the target, checks correctness and samples real `msprof` data. It supports device locks, one shared timeout budget, resume after interruption, duplicate reuse and `compile_only` diagnostics. |
| Iteration control | Budget and stop policy (valid iterations, compile retries, stall detection, timeout count). Continuation only fires in the session that owns the evaluation, and submission validation can be required for completion. |
| Submission validation | `validate_submission` builds the wheel, installs it in an isolated environment, calls the public entry point and replays `cases_file` case by case, reporting `validated`/`partial`/`unsupported`/`blocked`/`failed`. |
| CANNBench export | `export_submission` produces a `direct_launch` source tree, a ZIP and `provenance.json`, after self-checking the rules that matter for scoring (host copy budget, copy ordering, tiling lifetime, encoding and signature). |
| Knowledge base | `kb_search` retrieves structured entries by operator, keyword, hardware, dtype and layout, each carrying applicability and an evidence level; conclusions from `probe_run` can be recorded as separate entries. |
| Workbench and connectivity | The CANNESS workbench isolates CANNESS sessions, offers the add-working-directory flow and the server configuration entry in its sidebar, and lets users switch behavior templates over an immutable built-in system prompt. Server configuration manages SSH or a CANNLab cloud environment, host key fingerprints, device and lock, remote directories, timeouts and budgets. Passwords live in the dsh credential store and never in the config. |

## Requirements

| Where | What |
|---|---|
| Local | Node.js 24.22.3+ (or 26.13.1+), pnpm 11, dsh 0.4.x |
| Target NPU | Linux Ascend environment with Bash, Python 3, `tar`, `base64`, and a CANN install providing `bisheng` and `msprof` |
| Optional | A CANNLab cloud environment (browser authorization plus the official Dev Space forwarding helper for a local SSH tunnel) |

Knowledge search, packaging, export and local preflight work offline. Model calls follow the dsh configuration, and
hardware evaluation needs a reachable SSH endpoint.

## Install

The [GitHub Release](https://github.com/Hanerson/CANNESS/releases/tag/v1.2.0-rc.1) includes the prebuilt `dsh-canness-1.2.0-rc.1.tgz` and its SHA-256 checksum. The commands below build and load the plugin from the same tagged source.

```bash
git clone --branch v1.2.0-rc.1 https://github.com/Hanerson/CANNESS.git
cd CANNESS
pnpm --dir plugin install --frozen-lockfile
pnpm --dir plugin build

dsh --profile canness-web --from-default-profile web --dump-config
dsh plugin --profile canness-web add "/absolute/path/to/CANNESS/plugin"
dsh --profile canness-web
```

Use your own absolute checkout path. Then enter the CANNESS workbench and open **Server** in its sidebar:

- **Direct SSH**: set host, port, username and authentication, and provide an independently verified OpenSSH SHA256 host
  key fingerprint (`hostFingerprint`). Direct and manually forwarded connections require a pin by default; a mismatch is
  rejected and shows both the expected and the received fingerprint.
- **CANNLab**: authorize in the browser, pick an environment, and let the plugin open the local forward; host key
  handling follows the managed tunnel.
- **Remote directories and device**: set `inbox`, `outbox`, `device` and `deviceLock`. Visible devices come from the
  remote container or scheduler; `device` is only a compatibility diagnostic label and `deviceLock` configures the shared
  lock. Temporary directories are flagged as non-persistent; use a durable path if artifacts must survive an environment
  restart.

The bundled knowledge base is used by default; a custom corpus can be pointed at by absolute path in the profile. See the
[setup guide](docs/guides/setup.md) and the [1.2.0 migration note](docs/contracts/1.2.0-migration.md) for upgrades.

## Workflow

1. **Declare the specification.** `submit_spec` defines inputs and outputs, attributes, accuracy tolerances, the
   performance goal and the target hardware. Write `arch_family`, or use the short or part names for 910B / A3 / 950;
   other parts must be declared portable explicitly.
2. **Write the kernel and package it.** Use `write_operator` for the kernel (optionally attaching host, API and plugin
   source as a record), `write_package_file` for the `golden.h` accuracy reference, then `build_test_package`. Declare
   capability limits with `spec.support` when dtype × attribute combinations or alignment matter.
3. **Preflight locally.** `preflight_evaluation` checks the package and golden; pass `remote: true` to inspect the
   endpoint, the runtime environment, the CANN version and the toolchain paths on the target.
4. **Evaluate and iterate.** `run_evaluation` uploads and runs the package and returns build, accuracy, performance and
   diagnostics. Unmet targets continue under the policy; after an interruption, retry the same package in the same
   workspace. After a `transport` or `infrastructure` stop, use `resume: true` to retry with the existing budget.
5. **Export and validate.** `export_submission` produces the CANNBench project. Build the wheel in the target
   environment and install it, then validate with `validate_submission` or the official task evaluator; results can be
   attached to the same report.

## How it works

- **dsh** provides model calls, sessions, tool dispatch, events and the credential store.
- **CANNESS** owns the operator contract, workspace layout, packaging, evaluation orchestration, budget and stop rules,
  the CANNESS workbench, server configuration, and the CANNLab routes.
- **The remote runner** does one job: compile and execute on the target according to the contract, and produce build,
  accuracy and performance evidence that can be checked.

The workspace *is* the session directory: `operators/` holds each generation's source, `packages/` the test packages,
`submissions/` the exported projects, and `.canness/` the current state plus per-generation archived results. State
writes are atomic, and a new generation never overwrites the previous one's report. See the
[plugin architecture](docs/design/05-plugin-architecture.md).

## Repository layout

```
plugin/src            dsh services: specification, packaging, evaluation, loop, CANNLab routes, workbench and prompt policy
plugin/remote         runner and submission validator executed on the target
plugin/templates      build contract, CANNBench export templates, local validation templates
plugin/knowledge_base structured knowledge entries and root notes
plugin/tests          Vitest suites plus Python regressions for the remote scripts
docs/                 guides, reference, design and archive
tickets/              acceptance records and open work
```

## Verification status and limitations

Verified:

- The end-to-end hardware path: an exported package was built and installed on the target and passed the official task
  evaluator's accuracy check for the matching task version. That run used the no-performance mode, so the official
  performance score still needs per-task verification.
- The build contract compiles and links on real hardware, and there are records for per-dtype kernel syntax checks,
  local `golden.h` comparison against independent references, and a submission validated as `validated`.
- Remote iteration on hardware: resume in the same workspace after a reconnect, session-scoped continuation, duplicate
  reuse and stall stop are all covered.
- CI performs type checks, Vitest, Python regressions, knowledge-base validation, a build and a freshness check on
  Ubuntu and Windows.

Known limitations:

- Automatic export requires every input and output tensor to share one shape; shape-changing tasks or tasks whose
  geometry depends on inputs need a custom wrapper and their own validation.
- Host, API and plugin layers are stored with the package and hashed for provenance, but the default evaluation only
  compiles the kernel and the generic driver.
- Remote output per evaluation is capped at 8 MiB; beyond that the bounded prefix and the fault classification are kept
  while the full log is dropped.
- Direct and manually forwarded SSH connections must pin a host key; managed tunnels keep their own connection model and
  are not re-verified by the plugin.
- Performance numbers come from `msprof` samples on the target; the measurement protocol and the official scoring rules
  must be checked against the task version.

## Local development

```bash
cd plugin
pnpm install --frozen-lockfile
pnpm check        # host and client type checks
pnpm test         # Vitest
pnpm build        # writes lib/, which is what dsh loads
pnpm kb:validate  # knowledge-base entry validation
```

Rebuild and reload dsh after changing plugin source; `build_test_package`, `export_submission` and `run_evaluation` refuse
to continue on `staleBuild`. Remote-script regressions run with
`python -m unittest discover -s tests -p 'test_*.py'`, and CI already includes that step.

## Documentation

- [Installation, profiles and connections](docs/guides/setup.md)
- [Remote evaluation and troubleshooting](docs/guides/remote-evaluation.md)
- [Tool and specification reference](docs/reference/tools.md)
- [Configuration reference](docs/reference/configuration.md)
- [Knowledge base design](docs/design/06-knowledge-base.md) and [authoring guide](docs/guides/knowledge-base-authoring.md)
- [Plugin architecture](docs/design/05-plugin-architecture.md)
- [CANNESS workbench, session isolation and system prompt policy](docs/design/07-workbench.md)
- [Documentation index](docs/README.md), [archive](docs/archive/README.md), [acceptance records](tickets/TODO.md)

## Contributing and security

Issues and pull requests are welcome. Please include a reproducible verification command, and state the CANN version and
hardware for anything that touches remote behavior. Never commit real host addresses, accounts, private keys or tokens;
credentials are managed through the dsh credential store and `hostFingerprint`.

## License

[MIT](LICENSE)
