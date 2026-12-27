# CANNESS

[English](README.en.md) · [文档索引](docs/README.md) · [下载 v1.2.0-rc.1](https://github.com/Hanerson/CANNESS/releases/tag/v1.2.0-rc.1) · [更新日志](CHANGELOG.md) · [1.2.0 升级说明](docs/contracts/1.2.0-migration.md)

![CI](https://github.com/Hanerson/CANNESS/actions/workflows/ci.yml/badge.svg)
![version](https://img.shields.io/badge/version-1.2.0--rc.1-blue)
![license](https://img.shields.io/badge/license-MIT-green)
![node](https://img.shields.io/badge/node-%E2%89%A524.22.3-brightgreen)

CANNESS 是面向昇腾 CANN 算子开发的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（dsh）插件。
它把「算子规格 → kernel → 可复现测试包 → 远端 NPU 评测 → 预算内迭代 → CANNBench 提交」连成一条可审计的闭环：
每个结论都能追溯到源码、包指纹和远端报告，而不是散落在一次性脚本里的日志。

## 核心能力

| 能力 | 说明 |
|---|---|
| 规格与目标硬件 | `submit_spec` 声明张量契约、属性、性能目标与目标硬件（`pinned` / `portable`）。探测型号与声明不一致时先返回 `declared`/`detected`，需要人工确认时，由用户将 `approvalId` 填入设置，再确认并创建 generation。 |
| 本地预检 | `preflight_evaluation` 校验包指纹、编译真实 `golden.h` 并与独立参考比对、按 dtype 变体做 kernel 语法检查。不占用远端、不消耗评测预算。 |
| 打包与来源 | `build_test_package` 生成构建契约 v1、`manifest.json`、`run_once.sh`、`config.json` 与来源记录；`sha256` 可对照源文件核验。`lib/` 过期时导出与评测直接拒绝。 |
| 远端评测 | `run_evaluation` 通过 SSH 上传测试包，在目标机编译、跑精度、采真实 `msprof`。支持设备锁、共享超时预算、断线续跑、同包结果复用和 `compile_only` 诊断。 |
| 迭代控制 | 按预算与停机策略推进（有效迭代、编译重试、停滞检测、超时次数）；续轮只在评测归属的会话内发生，验收结果可选择计入完成条件。 |
| 提交物验收 | `validate_submission` 构建 wheel、在隔离环境安装、调用公开接口，并按 `cases_file` 逐 case 回归，报告收敛为 `validated`/`partial`/`unsupported`/`blocked`/`failed`。 |
| CANNBench 导出 | `export_submission` 生成 `direct_launch` 源工程、ZIP 与 `provenance.json`；导出前按评分规则自检（host 拷贝预算、拷贝顺序、tiling 生命周期、编码与签名）。 |
| 知识库 | `kb_search` 按算子、关键词、硬件、dtype、布局检索带适用条件与证据等级的结构化条目；`probe_run` 的实测结论可回写为独立条目。 |
| 工作台与连接 | CANNESS 工作台隔离 CANNESS 会话，侧栏提供添加工作目录和服务器配置入口；服务器配置统一管理 SSH 或 CANNLab 云端环境、主机密钥指纹、设备与锁、远端目录、超时与预算；密码走 dsh 凭据存储，不写入配置。工作台绑定内置不可变的基础系统提示词，并支持新增和切换用户行为模板。 |

## 环境要求

| 位置 | 需要 |
|---|---|
| 本地 | Node.js 24.22.3+（或 26.13.1+）、pnpm 11、dsh 0.4.x |
| 目标 NPU | Linux 昇腾环境，含 Bash、Python 3、`tar`、`base64`，以及带 `bisheng` 与 `msprof` 的 CANN |
| 可选 | CANNLab 云端环境（浏览器授权 + 官方 Dev Space 转发 helper 建立本地 SSH 隧道） |

知识检索、打包、导出和本地预检离线可用；模型调用由 dsh 配置决定；真机评测需要一条可达的 SSH 端点。

## 安装

[GitHub Release](https://github.com/Hanerson/CANNESS/releases/tag/v1.2.0-rc.1) 提供预构建插件包 `dsh-canness-1.2.0-rc.1.tgz` 和 SHA-256 校验文件。下面的命令从同一版本的源码构建并加载插件。

```bash
git clone --branch v1.2.0-rc.1 https://github.com/Hanerson/CANNESS.git
cd CANNESS
pnpm --dir plugin install --frozen-lockfile
pnpm --dir plugin build

dsh --profile canness-web --from-default-profile web --dump-config
dsh plugin --profile canness-web add "/absolute/path/to/CANNESS/plugin"
dsh --profile canness-web
```

把安装路径换成实际的绝对路径。启动后进入 CANNESS 工作台，在侧栏“服务器”项配置连接：

- **直接 SSH**：填主机、端口、用户名与认证方式，并填写经独立核验的 OpenSSH SHA256 主机密钥指纹（`hostFingerprint`）。直连与手工转发默认必须固定指纹，错钥会拒绝连接并同时显示期望与收到的指纹。
- **CANNLab**：在连接页完成浏览器授权，选择环境后由插件建立本地转发；主机密钥按托管转发方式处理。
- **远端目录与设备**：设置 `inbox`、`outbox`、`device` 与 `deviceLock`。可见设备由远端容器或调度器分配，`device` 仅作兼容诊断编号，`deviceLock` 配置共享锁。临时目录会收到持久性提示，跨环境重启需改用持久路径。

默认使用插件包内的知识库，自定义语料可在 profile 指定绝对路径。完整步骤见[安装与配置](docs/guides/setup.md)，从旧版本升级见[1.2.0 升级说明](docs/contracts/1.2.0-migration.md)。

## 工作流

需要测试基线、候选恢复和独立验收时，在 `submit_spec` 后调用 `operator_workflow` 的 `start`。详见[算子开发工作流](docs/guides/operator-workflow.md)，其中包含并行规划、模型配置和本地报告的使用方法。

1. **声明规格。** `submit_spec` 定义输入输出张量、属性、精度容差、性能目标与目标硬件。目标硬件写 `arch_family`，或用 910B / A3 / 950 的短名与部件名；其余型号需显式声明可移植模式。
2. **写 kernel 并打包。** 用 `write_operator` 写入 kernel（可附 host、API、plugin 源码作为记录），用 `write_package_file` 提供精度参考 `golden.h`，再执行 `build_test_package`。需要表达能力边界时用 `spec.support` 声明 dtype × 属性矩阵与对齐要求。
3. **本地预检。** `preflight_evaluation` 检查包与 golden；需要核对目标机时传入 `remote: true`，查看端点、运行时环境、CANN 版本与工具链路径。
4. **远端评测与迭代。** `run_evaluation` 上传并运行测试包，返回编译、精度、性能与诊断；未达标时按策略继续迭代，修复连接或环境后在同一工作区重试当前包。进入 `transport` 或 `infrastructure` 停机状态后，使用 `resume: true` 保留预算并恢复。
5. **导出与验收。** `export_submission` 产出 CANNBench 工程；在目标环境构建 wheel 并安装后，用 `validate_submission` 或官方任务评测器验证，结果可并入同一份报告。

## 工作原理

- **dsh** 提供模型调用、会话、工具调度、事件与凭据存储。
- **CANNESS** 拥有算子契约、工作区布局、打包、评测编排、预算与停止规则，以及 CANNESS 工作台、服务器配置和 CANNLab 路由。
- **远端 runner** 只做一件事：在目标机按契约编译、执行并产生可核对的编译 / 精度 / 性能证据。

工作区就是会话目录：`operators/` 保存各代源码，`packages/` 保存测试包，`submissions/` 保存导出工程，`.canness/` 保存当前状态与按代归档的结果。状态写入是原子的，换代不会覆盖上一代的报告。详见[插件架构](docs/design/05-plugin-architecture.md)。

## 仓库结构

```
plugin/src            dsh 服务：规格、打包、评测、续轮、CANNLab 路由、工作台与提示词策略
plugin/remote         目标机执行的 runner 与提交验收器
plugin/templates      构建契约、CANNBench 导出模板、本地校验模板
plugin/knowledge_base 结构化知识条目与根笔记
plugin/tests          Vitest 套件与远端脚本的 Python 回归
docs/                 使用指南、参考、设计与历史归档
tickets/              验收记录与待办
```

## 验证状态与已知限制

已验证：

- 端到端真机链路：导出包在目标环境构建、安装，并通过对应版本的官方任务评测器精度校验；该次运行为无性能模式，官方性能评分仍需按任务核对。
- 构建契约在真机上完成编译与链接，多 dtype × 多属性组合的 kernel 语法检查、`golden.h` 本地比对与提交物验收（`validated`）均有记录。
- 远端迭代能力有真机记录：连接恢复后在同一工作区续跑、会话级续轮、同包去重与停滞停止。
- CI 在 Ubuntu 与 Windows 上执行类型检查、Vitest、Python 回归、知识库校验、构建与产物新鲜性检查。

已知限制：

- 自动导出要求所有输入输出张量同形状；形状变化或几何依赖输入的任务需要自定义 wrapper 与独立验收。
- host、API、plugin 层随包保存并计入来源记录，但默认评测只编译 kernel 与通用驱动。
- 一次评测的远端输出上限为 8 MiB；超限时保留有界前缀与故障分类，完整日志不再保留。
- 直连与手工转发的 SSH 必须固定主机密钥；托管隧道沿用其连接方式，不在插件侧重复校验。
- 性能数字来自目标机 `msprof` 采样，评测口径与官方评分规则需按任务版本核对。

## 本地开发

```bash
cd plugin
pnpm install --frozen-lockfile
pnpm check        # host 与 client 类型检查
pnpm test         # Vitest
pnpm build        # 生成 lib/（dsh 加载的就是它）
pnpm kb:validate  # 知识库条目校验
```

修改插件源码后必须重新 `pnpm build` 并重载 dsh；`build_test_package`、`export_submission` 与 `run_evaluation` 会在 `staleBuild` 时拒绝继续。远端脚本的回归用 `python -m unittest discover -s tests -p 'test_*.py'`，CI 已包含该步骤。

## 文档

- [安装、profile 与连接配置](docs/guides/setup.md)
- [远端评测与故障定位](docs/guides/remote-evaluation.md)
- [工具与算子规格参考](docs/reference/tools.md)
- [配置参考](docs/reference/configuration.md)
- [知识库设计](docs/design/06-knowledge-base.md)与[条目编写](docs/guides/knowledge-base-authoring.md)
- [插件架构](docs/design/05-plugin-architecture.md)
- [CANNESS 工作台、会话隔离与系统提示词策略](docs/design/07-workbench.md)
- [文档索引](docs/README.md)、[历史归档](docs/archive/README.md)、[验收记录](tickets/TODO.md)

## 贡献与安全

欢迎提交 issue 与 pull request。改动请附带可复现的验证命令；涉及远端行为的改动需说明使用的 CANN 版本与硬件。请勿在 issue、测试夹具或提交里放入真实主机地址、账号、私钥或令牌；凭据通过 dsh 凭据存储与 `hostFingerprint` 管理。

## 许可

[MIT](LICENSE)
