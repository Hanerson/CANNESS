# 更新日志

本项目遵循[语义化版本](https://semver.org/lang/zh-CN/)。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## [Unreleased]

## [1.2.0-rc.1] - 2026-12-27

升级步骤见 [1.2.0 升级说明](docs/contracts/1.2.0-migration.md)。本候选版面向官方 DSH `0.4.0-rc.1`，不再支持 DSH 0.3.x。

### 变更

- 插件兼容目标升级到官方 DSH `0.4.0-rc.1`：`engines.dsh` 改为 `^0.4.0-rc.1`，peer 与开发依赖对齐 DSH `0.4.0-rc.1`、Cordis `4.3.0`、Schemastery `3.21.0`；Cordis 关联服务键改用 `:`，LLM 消息来源声明迁移到 `/types`，工作台会话登记改用 v0.4 的原生工作区 `sessionIds` 归属，并为 v0.4 客户端包补齐测试桩。
- 支持 DSH `0.3.0-rc.3`：`engines.dsh` 改为 `^0.3.0-rc.3`，peer 与开发依赖对齐 Cordis `4.2.1`、DSH `0.3.0-rc.3`、Schemastery `3.20.1` 与 React 19；客户端改用包的 `/client` 入口。Node.js 要求对齐 DSH 的 `^24.22.3 || >=26.13.1`。
- Web 路由改用 DSH 的 WebServer 认证策略（`auth: 'required'`），并只接受 owner Peer；移除对已删除的 `connection.requestRejection` 调用。
- 启动健康检查支持 `^` 与 `~` 版本范围。

### 修复

- Windows 导出优先调用系统自带 bsdtar，避免 PATH 中的 GNU tar 抢先处理导致 CANNBench ZIP 生成失败。
- 修复旧会话归属永久阻止新任务的问题：新增 `task_ownership` 的只读诊断、原 owner 显式完成与授权接管；完成后新会话以新预算启动独立新任务，旧 generation 的报告、计数、最佳结果和审计仍可追溯。接管以工作区独占锁、generation 与 `stateRevision` 比较交换防止并发覆盖，保留原预算与待恢复阶段；所有写入工具在独占锁内校验归属。状态 schema 向后兼容缺少新增字段的历史文件。
- 记录[同工作区任务隔离与设备互斥 RFC](docs/design/08-task-isolation.md)；多任务并行存储与设备租约仍待设计评审，不在本次修复中启用。

## [1.1.0] - 2026-12-17

升级步骤见 [1.1.0 升级说明](docs/contracts/1.1.0-migration.md)。CANNESS 工作台的设计文档见[工作台、会话隔离与系统提示词策略](docs/design/07-workbench.md)。

### 新增

- **CANNESS 工作台**：新增 `canness-workbench` 宿主入口与 `/canness/workbench`、`/canness/prompts` 路由，工作区/会话归属与用户行为模板保存在 `$DSH_HOME/canness/`。客户端提供 `canness` / `native` 两种模式；CANNESS 模式使用插件侧栏（总览、工作台、模板库、服务器、历史记录）并隔离普通会话。工作目录通过原生目录选择与 `workspaces.create` 添加，会话经 `sessions.create` 与 `sessionQuery.observeSession` 核对后登记。
- **系统提示词策略**：内置基础模板为不可修改的代码常量；用户行为模板支持新建、编辑、删除与切换。提示词通过 agent 作用域 section 只注入已登记的 CANNESS 会话，切换模板后下一次模型请求生效。
- **算子交付工作流**：新增 `operator_workflow`，支持 `start`、`design`、`blackbox`、`plan_parallel`、`freeze`、`rebaseline`、`whitebox`、`review`、`verify`、`reject`、`recover`、`disable`、`dashboard` 与 `status`。流程按 generation 在 `.canness/workflows/` 保存进度、候选与事件；评测前校验测试基线，导出前要求当前包通过审查，验收必须针对记录的导出源码提供独立 `test_script`，只有已验证且源码未变的当前包返回 `done: true`。默认不启用，未开启时沿用原流程。
- **并行规划与模型验收**：`canness-generator` 新增 `roleProvider`、`roleModel` 与 `verifierModel`。`plan_parallel` 并行请求架构与测试角色，两个请求均无工具、无历史，全部成功才写入；`verify` 将规格、kernel、Golden、测试驱动与评测证据交给验收模型，回复须以独立一行的 `PASS` 开头。配置 `verifierModel` 后禁用手工 `review`。
- **评测诊断**：`run_evaluation` 返回可选 `diagnosis`（`category`、`skill`、`steps`），按编译、精度、运行、性能与提交问题给出针对性排查步骤，并用于自动续轮提示与工作流报告。诊断不改变预算，也不授予重试权限。
- **基线与候选恢复**：测试基线对 spec、Golden、测试驱动与额外依赖整体计算指纹；评测后按 generation 归档候选与证据，仅保存可编译且精度通过的包快照；排名只比较同一基线、同一采样口径的候选。`recover` 校验证据与包哈希后复制快照到独立目录，不修改当前源码与预算。
- **离线工作流报告**：`operator_workflow({ action: "dashboard" })` 生成带内容安全策略的 HTML 报告，包含依赖图、下一步、候选排名、事件与最近诊断。
- **文档**：新增[算子开发工作流](docs/guides/operator-workflow.md)与[从 CANNBot 借鉴完成机制](docs/reference/cannbot-comparison.md)，补充 `operator_workflow`、诊断字段与模型配置的说明。

### 变更

- 远端 NPU 可见设备改由远端容器或调度器分配；runner 与提交验证器不再设置或清除 `ASCEND_VISIBLE_DEVICES` / `ASCEND_RT_VISIBLE_DEVICES`，构建契约使用逻辑设备 0。`--device` 仅作 SoC 探测与绑定的兼容诊断编号，默认共享锁固定为 `/tmp/canness/davinci7.lock`。
- 性能对照口径 `comparisonBasis` 纳入测试基线摘要，修改 Golden 或测试驱动后不再与旧结果混合比较。
- 原“设置 → CANNESS”配置卡移入 CANNESS 工作台侧栏“服务器”面板。
- 插件开发依赖对齐 DSH `0.2.2-rc.2` 与 Cordis `4.1.0`，新增 layout、sidebar、workspace、conversation 等客户端服务声明。

### 修复

- 重新评测、`reject` 或 `disable` 会清除当前包的审查、导出与验收记录，旧审批不再放行新结果。
- 工作流在 `review`、`export` 与 `validate` 阶段重新校验基线指纹与当前包的通过状态；验收还要求匹配记录的导出目录与源码哈希。
- 候选归档与恢复交叉核对包哈希、基线摘要、源码指纹与证据，拒绝损坏或不一致的快照。

## [1.0.0] - 2026-12-01

升级步骤见 [1.0.0 升级说明](docs/contracts/1.0.0-migration.md)。

### 变更

- 目标绑定记录 SSH 端点、主机密钥指纹、设备和 SoC。需要人工确认时，由用户在设置中保存 `approvalId`。
- SSH 或运行环境故障暂停自动续轮。修复故障后可用 `run_evaluation({ resume: true })` 保留预算并恢复任务。
- 工作区写入使用互斥锁，支持回收失效进程留下的锁。取消评测时，远端清理有时间上限。
- 目标确认、评测和验收统一使用解析后的 NPU 设备编号。

### 打包与验证

- 插件随包提供无原生扩展安装脚本的 SSH 运行时。
- 新增 `CANNESS_HEALTH` 启动诊断。CI 检查构建后的 bundle 和 peer ABI，并在全新目录安装 tarball 验证。

## [0.6.0] - 2026-11-30

这一轮把"目标硬件、能力边界、提交物验收"三件事从文档承诺变成插件能力，并让构建错误在导出前暴露。
这一版还收尾了 2026-11-27 的 30 条复核问题：预检区分端点与运行环境，评测回收与结果留存补齐，
0.6.0 的破坏性变更见[升级说明](docs/contracts/0.6.0-migration.md)。

### 新增

- **目标硬件声明与二次确认**：`target_platform` 支持 `arch_family`、`mode`（`pinned`/`portable`）与
  `confirmation`；`submit_spec` 新增 `detected_soc`、`confirm_target`，探测型号与声明不一致（或首次声明
  可移植目标）时先返回 `declared`/`detected`/`requiresConfirmation`，用户确认后才创建 generation。
  910B 与 A3（910C）映射到 `dav-2201`，950 映射到 `dav-3510`。
- **CANNBench 导出按微架构编译**：`build.sh` 用 `-xasc --npu-arch=…`，先用独立设备 TU 探测编译器方言，
  910B 保留 `-x cce --cce-soc-version=` 回退；`--soc` 接受短名与完整部件名，不再有白名单式 `exit 2`；
  构建结束把实际方言、参数与工具链写入 `dist/build-env.txt`。
- **导出可覆盖构建脚本**：`export_submission({ build_script })` 支持算子级 `build.sh`，
  `provenance.json` 记录脚本与模板 SHA-256；`export_submission({ target_soc })` 让可移植 generation
  选择目标微架构。
- **能力矩阵**：`spec.support` 声明 dtype × 属性组合、最小地址对齐与自定义 wrapper 参数，
  导出时生成守卫，不支持的组合抛 `UnsupportedConfiguration`（与 `failed` 区分）。
- **提交包验收**：`validate_submission({ cases_file })` 支持 CSv 驱动的多 case 回归（每 case 独立进程，
  通过 `CANNESS_CASE_JSON` 传参），报告收敛为 `validated`/`partial`/`unsupported`/`blocked`/`failed`；
  `run_evaluation({ submission })` 在精度通过后自动附上同一 generation、同一包哈希的验收结果。
- **独立探针**：`probe_run({ kernel, golden, spec?, record? })` 在临时沙箱里构建并比对，不修改当前
  generation、不消耗评测预算；`record` 可写入工作区知识库，用 `kb_search({ include_probes: true })` 检索。
- **调用预算**：kernel 打印 `CANNESS_TILING_REPORT` 后，runner 解析为 `analysis.kernelBudget`
  （每 block 的 Level-2 调用数、元素数、每次调用元素数）与 `runRecord.params.tiling`。
- **设备与锁一致**：`run_evaluation` 与 `validate_submission` 共用 `--device` / `--lock`，
  校验器与 runner 使用同一套 `ASCEND_VISIBLE_DEVICES` 与 `flock`。

### 修复

- **导出前按 CANNBENCH 评分规则自检**：`launch.cpp` 的 tiling 上传改为按属性集缓存（每个 case 最多一次
  `aclrtMemcpy`，避免 `Count > 5` 触发 CPU 回退判定把编译/功能/性能整算子清零），上传前
  `aclrtSynchronizeDevice()` 排空一次（阻塞式 H2D 只与默认流排序，会让在飞 kernel 读到半写 attrs）；
  新增 `aclrtmemcpy-budget`、`aclrtmemcpy-ordering`、`tiling-lifetime`、`utf8` 四条导出期规则。
- **导出前校验 wrapper**：`ast.parse` + 恰好一个模块级同步函数 + 参数与声明签名一致，缺解释器时降级为
  结构检查并标注；不再把坏编码/坏签名留到 `validate_submission` 才报。
- `run_evaluation` 默认验收最新导出：精度通过后自动构建 + 安装 + 调用一次并把结果附到 `submission`
  （`auto: true`），把"评测通过 ≠ 提交物可用"这条缺口默认补上。
- 真机实测（Ascend910B2 / CANN 9.2.1，10 次调用）：旧模板 `aclrtMemcpy` Count=**11**（超阈值 5，会整算子清零），改成按属性集缓存后为 **2**，`aclrtMemcpyAsync` 两版都是 3（torch_npu 固定开销）。见知识库条目 `cannbench-host-copy-baseline-measured`。
- `readRoots` 默认放行 `/usr/local/Ascend` 并从 `set_env` 推导工具链根，知识库让你读 toolkit 头文件/示例/profiler CSV 时不再撞 `remotePath is outside every allowed root`（CAN-108）。
- 报告里新增 `analysis.csvDir`：runner 记录 profiler CSV 实际落地的目录（可能嵌在 `PROF_<timestamp>/` 下），`fetch_remote_file` 可直接按它取回，不再靠猜临时路径（CAN-109）。
- 过期的 `lib` 现在是构建错误：`export_submission` 与 `run_evaluation` 在 `staleBuild` 时直接拒绝并提示
  `pnpm build`，不再以 `unbound CANNBench template token {{TARGET_SOC}}` 的形式失败。
- 自定义 wrapper 的 `interface.attrs` 必须是公开签名的参数（或声明在 `support.wrapper_attrs`），
  否则导出报错——避免能力矩阵的行永远匹配不上，静默失去约束。
- 校验器把设备故障（`device_fault`）与设备不可用（`device_unavailable`）分开报告，后者不再算失败。

### 变更（破坏性）

- **直连和手工 SSH 转发默认校验主机密钥（CAN-212）。** 升级旧 profile 时，先从管理员或已验证的
  `known_hosts` 获取 OpenSSH SHA256 指纹，填入 `hostFingerprint`。确需临时兼容旧环境时，可显式
  设置 `allowUnpinnedSsh: true`，拿到可信指纹后移除。
- **`timeoutSec` 是一轮评测的共享上限（CAN-231）。** 自检、构建、运行和性能采样消耗同一预算。
  将旧 profile 的值按四阶段耗时总和重新估算。
- **内部运行超时消耗独立的 `timeouts` 预算（CAN-221）。** 累计两次即停止，`force` 仍受预算限制。
  确认并纠正工具链、脚本或时限后，通过 `submit_spec({ reset: true })` 开启新的预算窗口。
- **打包只要求 kernel 层（CAN-209）。** host、API、plugin 可作为仅供参考的源码附带。
  消费 manifest 的脚本应按文件名读取 `layers`、`compiledLayers` 与 `documentedOnlyLayers`。
- **打包要求具体张量形状（CAN-206）。** 旧 workspace 的 `[N]` 等符号维要先在规格中实例化，
  再提交规格并重新生成测试包。
- `target_platform` 现在必须可解析：写 `arch_family`，或用 910B/A3/950 的短名/部件名；其余型号必须显式
  声明 `mode: "portable"`。升级后首次 `submit_spec`/`export_submission` 可能因此被拒，按提示补声明即可。

完整的 [0.6.0 升级说明](docs/contracts/0.6.0-migration.md) 包括转发端点、预算与工作区迁移。

## [0.5.0] - 2026-11-24

修掉 2026-11-19 SwiGLU 实践里**阻塞全部评测**的四个 P0，并补上受支持的包修补通道。
含一处破坏性变更（工作区路径），升级前请先读迁移说明。
逐条修复记录见 [`docs/contracts/2026-11-19-p0-fixes.md`](docs/contracts/2026-11-19-p0-fixes.md)。

### 破坏性变更

- **工作区改为会话 cwd 本身**：`operators/`、`packages/`、`submissions/`、`.canness/` 直接位于会话工作目录，
  不再嵌套 `canness-workspace/`；显式 `workspace` 的相对路径按会话目录解析。
  原因是嵌套目录落在 Windows 沙箱进程可写授权之外，`bash` / `pwsh` 侧的构建、拷贝、打包被拒，
  而插件自身写入成功 —— 表现为「插件说打包好了，构建却说文件不存在」。
  **迁移**：旧工作区里的 `operators/`、`packages/`、`submissions/`、`.canness/` 移到会话目录即可；
  插件不会自动搬迁。仓库内提交过的 `canness-workspace/` 已迁出并删除，`.gitignore` 改为忽略这四个产物目录。

### 新增

- **`repair_package`**（工具）：在 `build_test_package` 之后受支持地删除/替换包内文件。
  重建 `manifest.files`、重签 `manifest.packageHash`、同步工作区 state，并在签名副本上完成全部改动后再替换原包
  （失败不留半成品）。路径校验拒绝绝对路径、`..`、符号链接穿越；`manifest.json` 不可直接修补。
  重写 layer 文件时同步 `manifest.provenance[file].sha256` 并标记 `modifiedByRepair`。
- **契约自检进报告**：自检结果写入 `runRecord.params.contractSelfCheck`，失败时摘要带
  `contract self-check failed (template issue)`，用于区分「模板问题」与「用户 kernel 问题」。
- **评测串行化**：同一工作区并发提交正式评测时按顺序读取/更新预算，避免两次评测同时消耗额度。
- 新增本地校验相关模板：`templates/local-validation/kernel_operator.h`（扩充的 host stub）与
  `algorithm-simulation.py`，配套 `docs/contracts/local-validation.md`。
- 归档 2026-11-18 / 2026-11-19 两轮实践的全部 issue（`docs/archive/issues/`），
  并新增 `docs/contracts/practice-fixes.md`、`docs/contracts/2026-11-19-p0-fixes.md` 记录修复落地。

### 修复

- **CAN-101 模板 CRLF**：模板读取统一经 `normalizeEol()` 归一为 LF；`renderBuildContract()` 写盘前断言
  所有 `.sh` 不含 CR，否则拒绝写包。新增故意使用 CRLF 的 fixture 回归测试 ——
  此前 `packageHash()` 本身对 `\r\n` 做过归一，所以 CRLF 污染的包**哈希完全相同**、校验一路放行，
  只有远端编译才炸出 `set: pipefail\r: invalid option name`。
- **CAN-102 契约自检不可编译且是硬门禁**：`CannessAttrs::find` 改为成员函数模板 `find(const CharT*)`，
  设备字符串字面量（`const __gm__ char*`）与本地 `char[]` 均可直接编译。CANN 8.0.1 / 9.2.1 把 `__gm__`
  展开为 `cce_global` 属性（属性不参与重载解析），此前的 `find(const __gm__ char*)` 重载会与
  `find(const char*)` 重定义；单个模板在 8.0.1、9.2.1、9.0.0 三种语义下都成立。
  runner 把自检改为**软门禁**：自检失败只记录，用户 kernel 的主编译照常执行
  （此前自检先跑、失败即 `return`，用户 kernel 根本不会被编译）。
- **CAN-103 无受支持修包通道**：见上「新增」；正式评测上传前清空远端 generation 目录，
  避免被 `repair_package` 删除的 `.contract-selfcheck` 在重跑时残留并被 runner 执行。
- **CAN-104 包哈希三真相源**：以 `manifest.packageHash` 为唯一放行依据，`state.packageHash` 降为缓存；
  `compile_only` 不再受哈希门禁影响（此前诊断通道会被上一次的陈旧 hash 拦住）；
  哈希不符时错误同时给出 `manifest=…, state=…, actual=…`。
- **CAN-115 CANN 8.0.1 host 编译与链接**：`canness_tiling_host.h` 的 host lambda 在 8.0.1 会被当作
  aicore 函数，改为命名函数 `cannessAppendText`；`main.cpp` 为 `Tensor` 显式声明 `[host]` 默认构造；
  `build.sh` 普通链接失败时回退到 `bisheng --cce-fatobj-link`。CANN 9.x 仍走普通链接，行为不变。

### 验证

- 单元测试 35 个文件、**275 通过 + 2 跳过**；host / client 类型检查与构建通过；`kb:validate` 18 条通过。
- 真机复验（2026-11-23/24）：CAN-102 的自检编译在 **CANN 8.0.1 / 910B3** 与 **CANN 9.2.1 docker / 910B2** 上均通过；
  记录见 `issues/VERIFICATION-cann801-910b3-2026-11-23.md`。
- **仍未修**（2026-11-19 实践提出、本轮未动）：CAN-105 单 shape 覆盖、CAN-106 `validate_submission` 输出截断与
  case 隔离、CAN-108 `readRoots` 默认空、CAN-109 msprof 产物路径不可取、CAN-110 shape-changing 导出无模板、
  CAN-111 属性数值精度无文档、CAN-112 golden fixture 绑定字面 shape、CAN-113 KB 缺 elementwise 基线、
  CAN-114 层继承/重连/目标校准。

## [0.4.0] - 2026-11-17

- 知识库支持带适用条件、证据类型和来源的结构化条目。`kb_search` 增加多条件检索，保留只传算子名的文本调用。新增条目校验命令和编写指南。
- 重写中英文 README 和插件说明，将当前配置、工具参考和远端评测指南集中到 `docs/`，早期设计、计划和交付报告移至历史归档。
- 新增 16 条结构化知识条目，覆盖 ArgMax、Exp、GQA 与通用 CANNBench。修正 ArgMax 条目对 NaN lane 下标和 sentinel 的说明。
- 将 Windows 预检测试的单项超时延长至 20 秒，减少 CI 偶发超时。

## [0.3.0] - 2026-11-14

从「开发夹具」升级为「可交付流水线」：一条命令产出官方 CANNBench 格式算子包，
并在真实 NPU 上完成构建、安装与官方精度评测。

### 新增

- **`export_submission`**：把当前同 shape 算子包导出为官方 `direct_launch` 工程（9 文件 source + `cannbench.zip` + `provenance.json`），离线可用；`callable` 参数对齐官方任务签名（如 `exp`）。模板位于 `templates/cannbench/`（`build.sh` / `setup.py` / `launch.cpp` / `operator.py`）。
- **`preflight_evaluation`**：不消耗评测名额的体检。本地检查包完整性；`remote: true` 时再验 SSH、CANN 编译器、版本与 msprof，返回 `local.ok` / `ssh` / `cann.ready`。
- **attrs 真正到达 kernel**：`CannessAttrs` + `canness_tiling_host.h` 属性表，算子运行时能读到 `base` / `scale` / `shift`（此前 attrs 只喂给 golden，kernel 完全看不到）。
- **`launch.tile_length`**：tile 长度由 spec 决定并贯穿 `config` → `runRecord` → kernel tiling（此前固定 1024）。
- **`accuracy { absThreshold, relThreshold }`**：逐元素「绝对 **或** 相对」判定。fp16 正确实现的绝对误差 1.95e-3 会超过 2^-10，旧判据必挂；新判据下 `maxRelErr 4.879e-4` 通过。
- **`input_values`**：注入 NaN / ±Inf / ±65504 等边界值，报告里给出 `nonfiniteMismatches`。
- **`interface { defaults, dtypes }` 与 `attrs_derived`**：导出包的 callable 默认值改由任务契约提供（不再误用测试属性）；`ln(base)` 这类派生量在 host 侧预折叠。
- **来源溯源全链路**：`write_operator.provenance` → `operators/<gen>/layer-origins.json` → `manifest.provenance` → 导出 `provenance.json`，每文件 sha256，并记录与历史 generation 的行重合度。
- **`workspace.ts`**：工作区由 cwd 派生（默认 `canness-workspace`），配置项可省略；`cordis.patch.yml` 不再钉死绝对路径。
- **CANNLab 生命周期**：隧道断开时返回环境名、额度提示、上次成功连接时间、重连指引与 `pendingStage`；环境停机后可自动启动并恢复 SSH。

### 变更

- `run_evaluation` 支持 `pendingStage` 断点续跑：传输失败后重试同一份包可接着上次阶段。
- 远端指标采集区分 AIC / AIV：CANN 9.0 会把纯向量算子标成 `AI_CORE`，AIC 全零而 AIV 非零时改用 AIV 列归类。
- 版本 `0.2.1` → `0.3.0`。

### 修复

- **fp16 精度误判**：绝对误差阈值会把正确实现判错（见上）。
- **attrs 到不了 kernel**：`scale` / `shift` 现在真机生效，否则 golden 会差一个仿射变换、correctness 必挂。
- **tile 固定 1024**、**特殊值不可测**、**工作区双真相**：分别由 `tile_length`、`input_values`、`workspace.ts` 修掉。

### 验证

- 单元测试 25 个文件 **208 项全绿**；`pnpm check`（host + client 双 tsconfig）、`pnpm build` 通过。
- 真机闭环（`gen-2e1b3a97`，Ascend910 / CANN 9.0.0）：`pass`，`maxRelErr 4.879e-4`，`nonfiniteMismatches 0`，**49.872µs / 目标 50µs**，`bottleneck: scalar`，84.1 GB/s。
- 导出包真机构建：`cann_bench-1.0.0-py3-none-linux_aarch64.whl`（49,438 B）→ `pip install` → `import` 通过；精度矩阵 17/17，后续同 wheel **51/51**（fp16 / fp32 / bf16）。
- **官方 CANNBench（tasks-v2.1.0）Exp 精度评测：20/20 通过**，`pass_rate 1.0`，score 30（编译 5 + 运行 5 + 功能 20）；本轮为 `--no-perf`。
- CANNLab 停机 → 自动启动 → SSH 恢复：真机验证通过。
- 未验证：官方性能评分（`--no-perf`，当前 49.9µs 与参考实现 5.4µs 差约 9×，需双缓冲流水线）；loop 的停滞/续轮真机路径。

## [0.2.1] - 2026-11-06

### 新增

- **构建契约 v1**：`build_test_package` 在四层之外渲染 `build.sh`、`run_once.sh`、`main.cpp`、`golden.h`、`canness_tiling.h`，生成按 dtype 推导阈值的 `config.json`，并让 `manifest.json.files` 反映实际落盘清单（新增 `layers` / `buildContract` 字段）。tiling 统一用通用 `CannessTilingData`。
- **`write_package_file`**：模型唯一可写的包内文件是 `golden.h`；占位实现判 `accuracy_fail`，摘要为 `golden not implemented`，`runRecord.params.golden` 记录 `placeholder` / `custom`。
- **CANNLab 隧道健康检查**：`run_evaluation` 在连接前探测 helper 的 `/heartbeat` 并续约一次；隧道断开返回 `tunnel is down; reconnect from Settings → CANNESS`。

### 修复

- **kernel 入口签名校验**：包里的 `main.cpp` 只调用 `extern "C" __global__ __aicore__ void canness_kernel(<输入…>, <输出…>, GM_ADDR tiling)`，但此前没有任何环节保证 `kernel.cpp` 真的定义了它——写成 `void gelu(GM_ADDR x, GM_ADDR y, GM_ADDR workspace, GM_ADDR tiling)` 时链接会报 undefined symbol，读起来像工具链问题，模型改几轮也定位不到。`write_operator` 与 `build_test_package` 现在都在落盘前校验入口名、无 `workspace` 参数、末位为 `tiling`，不匹配直接报错并给出正确形式；`canness-loop` 的编译失败增强块也带上这条契约。
- **版本徽章漂移**：README 徽章停在 `v0.1.1`，与 `package.json` 的 `0.2.0` 不一致；随本次发布统一到 `v0.2.1`。

### 变更

- **`kernelTimeUs` 口径固定**：优先 `op_summary` 全部行的 `Task Duration(us)` 算术平均；只有聚合文件时取 `op_statistic` 的 `Avg` 列；两者都没有时 `status: "error"` 并列出搜索过的目录与 CSV。
- **`fetch_remote_file` 收紧**：`remotePath` 必须为绝对路径，读取范围仅限 `outbox` 与当前 generation 的 `inbox/<generationId>`。
- **移除 `bootstrap` / `bootstrapCommand` 与对应文档**：远端不再需要 inbox 消费者；评测由 `remote/runner.py` 执行包内构建契约。历史条目保留在 v0.1.1。
- **同批合入（原记录在 Unreleased，随 0.2.1 发布，此处补记）**：构建契约支持 `I32` / `I64` 真实缓冲与整数精确比较、`index-check` 精度模式、shape / attrs 的 `GoldenCtx`，未知 dtype 打包时拒绝（T-008/T-009）；性能采样默认 20 次、热身行不计入均值、实际次数写入 `runRecord`（T-010）；主机编译单元只引入共用 tiling 结构，链接不再使用 `--allow-multiple-definition`（T-011）；manifest 记录契约指纹、上传前校验包哈希、远端先编译最小 `DataCopy` 自检（T-012）；自动续轮只驱动最近一次评测的所属会话且一份报告只触发一次，旧 `state.json` 无 `ownerSessionId` 时需在该会话重新评测以认领（T-001/T-002）；同包重复评测返回上一份报告并标记 `duplicate: true`，`force: true` 可重测（T-004）；远端自动探测 `set_env.sh` 并记录实际路径，缺失时在编译日志列出搜索路径（T-006）。

### 清理

- **文档归位**：根 README、README.en.md、`plugin/README.md` 与 `docs/design/05` 里残留的 `watch.py` / `bootstrap` / `bootstrapCommand` / `msprof-mock` / SFTP 描述全部改为真实 runner 的说法；`docs/README.md` 把已作废的远端自举计划标记为历史，并登记构建契约与 PR 验收两份新文档。
- **删除死代码**：`probe-contract.ts` 的 `probeCommandLine`（客户端已改走 HTTP 路由）、`cannlab/api.ts` 的 `localSshTarget`（无调用方，随之移除两个未用导入）、`remote.ts` 的 `isRemoteHost`（类型守卫无调用方）。
- **构建残留**：删除 `lib/remote-bootstrap.*`（源码已删，重新 build 不再生成）。

## [0.2.0] - 2026-11-04

### 新增

- **CANNLab 连接**：设置卡新增「CANNLab 云端环境」，一键完成浏览器 GitCode 授权 → 列出账号内运行中的环境 → 取临时私钥与签名隧道地址 → 下载并启动官方 Dev Space 端口转发 helper → 把 `host` / `port` / `username` / `privateKeyPath` 回填并保存到 `canness-eval`。全程逐步文案（`checking-login` → `done`），失败也会写明停在哪一步。CANNLab 不开放入站 SSH，这是唯一的接入路径。
- **`canness-remote` 插件行**（`dsh-canness/remote-api`）：在 `webServer` 上注册 `POST /canness/probe`、`POST /canness/cannlab/connect`（SSE 逐步推送）、`POST /canness/cannlab/disconnect`、`GET /canness/cannlab/status`；每条路由先问 `connection.requestRejection`（Host/Origin 栅栏 + 浏览器凭据），再在 wire 边界校验方法与请求体。
- **连接轨迹落盘**：每次尝试写到 `~/.dsh/canness/cannlab/last-connect.log`，刷新页面或关面板都不丢，失败原因一并写入。
- **环境名选择**：账号同时有 CPU 与 NPU 两个环境在跑时，可在卡片上指定名字或 ID；留空用唯一运行中的那个。
- **配置**：`canness-remote` 提供 `tokenRef`、`cacheRoot`、`keyDir`、`logPath`、`instance`。

### 变更

- **连通性检查改走 HTTP 路由**：原「测试联通」经 `/canness-probe` 会话命令执行，必须存在活跃 agent 会话，且会向会话日志写入 `command/run` / `command/done`；现改为 `POST /canness/probe`，与对话无关。旧的 `src/client/probe-remote.ts` 及其测试已删除。
- **设置卡重排**：改为「状态条 → CANNLab → 连接 → 凭据 → 远端目录 → 高级」一条阅读线。层次只靠字号与字重（19 / 13 / 12 / 11.5px，600 / 500 / 400），颜色全部取自 `--dsw-alias-*` token，无自造色值。就绪状态收进一条带边框的状态条（点 + 目标 + 就绪标签 + 认证方式），「测试联通」和结果并排在其中；长长的说明文案（认证方式、CANNLab 连接过程、环境名）折进 `<details>`；连接日志默认折叠，**失败时自动展开**（那时它才是重点）。CANNLab 日志摘要行直接显示步数 + 最后一步，不必展开就能看出卡在哪。
- GitCode 凭据只持久化 refresh token，存进凭据引用 `CANNLAB_GITCODE_TOKEN`；access token 不落盘。

### 修复

- **「连接失败: `"path" argument must be of type string. Received an instance of Object`」**：`canness-remote` 的 `.volatile()` 配置经 Loader 校验后并不总是原始字符串，`logPath` / `cacheRoot` / `keyDir` / `instance` 之一以对象形态传到了 `node:path`，连接在写出第一行日志前就中断。现在所有配置读取都经过类型收口（`setting()` / `pathOption()`），非字符串一律回落默认值；`startAttemptLog()` 也改为失败时返回空 appender——**写日志永远不能让连接失败**。已加回归测试：把五个配置项全传对象，断言流程仍能走到 `login-awaiting`。
- **临时私钥在 Windows 上对外部工具不可用**：`0600` 在 Windows 上无效，文件保留目录继承的 ACL（含所有人可读的沙箱/用户组），OpenSSH 因此拒绝该私钥（`UNPROTECTED PRIVATE KEY FILE`）。插件自身用 `ssh2` 不受影响，但用户手动 `ssh`/`scp`/VS Code 全部被挡。现在写盘后按平台收口：POSIX 走 `0600`，Windows 用 `icacls /inheritance:r` + 只授予当前账号 `(R)`；收口失败时连接照旧成功，但日志会 `warn` 说明外部 ssh 可能拒绝该文件。
- **「测试联通」在无会话时不可用**：根因是命令链路依赖活跃 agent，现由宿主进程直接应答。
- **OAuth 回调端口不释放**：原实现 `server.close()` 会被浏览器 keep-alive 连接拖住，导致第二次连接报 `port 3000 is busy`；现在回包带 `connection: close`、`closeAllConnections()` 后再 `close()`，并且等监听真正关闭才让登录结算。
- **关面板会堵死下一次连接**：面板关闭即中断流程并释放回调端口，不再留下最多 5 分钟的悬挂监听。
- **建隧道失败留残留**：hub 与心跳在失败路径上会被清理，并输出一句可读的原因（签名地址过期与实例已关机都长这样）。

### 验证

- 单元/集成测试 20 个文件 131 个用例全绿（`pnpm test`）；`pnpm check`、`pnpm build` 通过。
- **真实 CANNLab 环境端到端验证（Windows → DevEnvC_J2Hn2 / Ascend910 A3）**：浏览器授权 → 实例发现 → 隧道 `127.0.0.1:20022 -> 22` → 回填保存，链路全通；远端 `whoami`/`npu-smi`（2×Ascend910，CANN 9.0.0，镜像 `py3.11-a3-arm-20261019`）、`g++` 编译运行、`numpy 1.26.4`、`/mnt/workspace` 读写均实测通过；私钥 ACL 收口后用系统 `ssh` 登录亦成功。
- 路由集成测跑在真实 HTTP 监听上：SSE 帧序、探活成功/拒绝、方法 405、媒体类型 415、以及「拒绝的 peer 一个 handler 都不执行」。
- 真机验证（Windows）：Dev Space 扩展下载与解包（v1.0.12，走 `tar -xf`，无需 unzip）、helper 启动与 `/heartbeat`、`create-forward-hub` 的失败路径；全流程编排用打桩的 GitCode/CANNLab 接口 + 真实回调服务器跑通到 WebSocket 建立为止。
- **未完成**：尚无用真实隧道跑过一次 `run_evaluation`（上传测试包并取回 `results.json`）；连接本身已在真机验证。

## [0.1.1] - 2026-11-03

### 新增

- **远端自举**：`run_evaluation` 首次上传前自动建目录、探测或拉起 inbox 消费者（`watch.py --loop`）；自举失败立即返回 `status: "error"`（`remote bootstrap failed: <原因>`），不再空等 `timeoutSec`，也不写状态文件、不消耗迭代预算。
- **配置**：`canness-eval` 新增 `bootstrap`（默认 `true`）与 `bootstrapCommand`（默认空，走内置 mock）。
- **连通性检查**：设置卡新增「测试联通」，经宿主侧 `/canness-probe <host> <port>` 命令做一次 TCP 连接（不验证登录）。
- `remote/watch.py` 新增 `--loop` / `--interval`，单轮异常不退出；`--once` 语义不变。

### 变更

- 设置卡重做：按「连接 / 凭据 / 远端目录」分组，认证方式改为密码或私钥单选，保存密码时清空私钥路径，并提示未就绪原因。
- `mkdirp` 在会话内缓存已确认目录，避免高延迟链路上的重复探测；目录权限错误不再被吞掉。
- 传输层 `close()` 幂等，`run_evaluation` 只关闭一次连接。

### 验证

- 单元测试 15 个文件 90 个用例全绿（`pnpm test`）；`pnpm check`、`pnpm build` 通过。
- 真机链路（`140.207.205.182:32222`，沐曦卡，不跑算子）：两次 `run_evaluation` 均为 `status: "pass"`；远端 `/tmp/canness/{inbox,outbox,watch.py,watch.pid,watch.log}` 齐备，测试包四层文件上传成功；第二次调用复用同一消费者（仅 1 个 `watch.py` 进程）；验证后已清理。

## [0.1.0] - 2026-11-02

首个公开版本，定位为**可运行的最小闭环**（MVP）。四个插件、五个工具、远端 mock 与 Web 设置卡均已实现，单元测试全部通过；真实 SSH 主机上的端到端验收尚未进行。

### 新增

- **插件拆分**：`dsh-canness` bundle 插入五行 —— `canness`（浏览器半区挂载点）、`canness-knowledge`、`canness-generator`、`canness-eval`、`canness-loop`。
- **工具**：`kb_search`、`submit_spec`、`write_operator`、`build_test_package`、`run_evaluation`。
- **规格书校验**：`submit_spec` 按字段路径逐项校验，缺字段即报 `missing <path>`，不写状态文件。
- **四层文件落盘**：`op_kernel/kernel.cpp`、`op_host/host.cpp`、`op_api/api.cpp`、`op_plugin/plugin.py`。
- **测试包封装**：复制四层文件并写入 `manifest.json`（generationId、operatorName、performanceTargetUs、files）。
- **远端评测**：基于 `ssh2` 的 SFTP 上传与结果轮询，本地不编译、不调用 CANN、不调用云 API。
- **认证**：私钥优先，其次从 dsh 凭据存储解析 `passwordEnv`（默认 `CANNNESS_SSH_PASSWORD`）。
- **预算与停机**：`maxIterations`、`maxCompileRetries`、`negativeStreakLimit`、`convergenceThreshold`，外加超时累计与目标达成判定。
- **自动续轮**：`canness-loop` 监听 `agent/pre-step` 与 `agent/turn-stopping`，注入评测增强块并 `steer` 下一轮。
- **性能分析解析**：接受 msprof 形状的 `analysis`（bottleneck、aic 比例、cube 利用率等），`source` 为 `msprof` 或 `msprof-mock`。
- **Web 设置卡**：设置 → CANNESS，编辑 `canness-eval` 的全部字段；密码经凭据域写入，不进入配置文件；改动为 volatile，保存后立即生效。
- **远端 mock**：`plugin/remote/watch.py`，读取 inbox 中的 `manifest.json` 并写出 `results.json`。
- **文档**：设计文档 01–05 与实现计划；中英文 README；MIT 许可证。
- **CI**：GitHub Actions 上执行 `pnpm check`、`pnpm test`、`pnpm build`。

### 变更

- 仓库整理：移除与实现无关的 PDF/DOCX 参考资料与 `docs/past` 归档，`docs/` 归并为 `design/` 与 `plans/` 两个目录。
- `plugin/package.json` 补齐 `description`、`keywords`、`license`、`repository` 与 `files` 元信息。

### 已知限制

- 单轮生成、单候选；没有并行探索、tiling 搜索、向量知识库与 Dashboard。
- 只支持通用 SSH 上传 + 等待；不提供本地执行器，也不对接云平台。
- 远端 inbox 必须有消费者（cron 或常驻 watcher），否则 `run_evaluation` 会一直等到 `timeoutSec`。
- 依赖 dsh `0.2.1-rc.3` 一代的插件 API；dsh 升级时需要同步 `engines.dsh` 与 peer 版本。
