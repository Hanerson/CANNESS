# dsh profile 配置参考

bundle 配置以 [cordis.patch.yml](../../plugin/cordis.patch.yml) 与各插件的 `Config` 声明为准。相对路径与覆盖方式见[安装与配置](../guides/setup.md)。

## 知识库与生成

- `canness-knowledge.kbRoot` 可覆盖知识库根目录。缺省或留空时使用安装包内的 `knowledge_base`；显式相对路径按 dsh 进程的当前目录解析。
- `canness-generator.workspace`、`canness-eval.workspace`、`canness-loop.workspace` 采用相同的工作区解析规则。默认工作区是会话工作目录本身——`operators/`、`packages/`、`submissions/`、`.canness/` 直接位于该目录，不再嵌套 `canness-workspace/`。拿不到绝对会话目录时退到进程 cwd；显式覆盖时相对路径按会话目录解析，三处应指向同一目录。详见[插件架构](../design/05-plugin-architecture.md#工作区)。

## 远端评测

- `host`、`port`、`username` 指定 SSH 端点。bundle 默认主机和用户名为空，端口为 `22`。
- 同时有宿主机与容器时，分别检查两个端点。如宿主机直连为 `<host>:22`，容器走本地 SSH 转发时填
  `host: 127.0.0.1` 和 `port: 20022`。在 profile 用 `sshTopology: direct` 或
  `sshTopology: forwarded` 标明所选路径。CANNLab 托管转发会自动标明 `forwarded`。
  用 `preflight_evaluation({ remote: true })` 核对端点、容器标记和工具链版本。
- `privateKeyPath` 默认空。配置私钥时优先使用私钥，否则从 `passwordEnv` 指定的 dsh 凭据引用解析密码。默认引用为 `CANNNESS_SSH_PASSWORD`。
- 直接 SSH 和手工转发默认需要 `hostFingerprint`，填写通过受信任渠道取得的 OpenSSH `SHA256:…` 主机密钥指纹。旧配置确实需要临时放行时，可显式设置 `allowUnpinnedSsh: true`。通过服务器面板创建的 CANNLab 托管转发沿用其连接方式。
- `targetApproval` 是用户在服务器面板中保存的目标确认编号。提交规格收到确认请求后，在服务器面板刷新声明和探测对比，
  核对后将编号填入并保存。编号绑定工作区、会话、SSH 端点、目标声明与探测结果，换会话或改目标后重新确认。
  清空编号会撤销后续提交的确认。Host 重启后可用工具输出中的编号，也可重新提交规格刷新对比。
- `inbox`、`outbox` 采用 bundle 的 `/tmp/canness-a/inbox` 与 `/tmp/canness-a/outbox`，可改为账号可写的远端绝对路径。
- `timeoutSec` 默认 `1800` 秒，runner 在自检、构建、运行和 profiler 阶段共用该预算，远端外层给结束与写报告留出余量。提交验收也从配置读取时限，通过独立的 `--timeout-sec` 执行。`pollIntervalMs` 默认 `2000` 毫秒。
- `setEnv` 默认空，由 runner 探测 CANN 环境脚本。多套工具链可用显式路径固定版本。
- `device` 作为 SoC 探测与绑定的兼容诊断编号，例如 `"7"`，不用于选择执行设备；可见设备由远端容器或调度器分配。留空时插件使用 profile 的 `defaultDevice`，默认是 7。目标确认、预检、正式评测、提交验收和独立探针显式传递这个设备号。`deviceLock` 留空时，远端使用 `CANNESS_DAVINCI_LOCK` 或固定兼容锁 `/tmp/canness/davinci7.lock`。
- `readRoots` 默认放行 `/usr/local/Ascend`，可在服务器面板编辑 JSON 数组。`[]` 表示清空这一配置项。
  从显式 `setEnv` 可推导版本目录或脚本所在目录。读取更高层的兄弟目录时，还会在远端向上查找最近的
  `bin/bisheng` 或 `version.info` 以确认安装根。读取时检查规范路径和符号链接边界，`/` 永远不放行。
- `retainAttempts` 默认保留各 generation 最近 8 份成功评测包体，保留远端评测报告、日志和 `resultsPath`。
  已退出的失败、超时及探针尝试会清理包体。带有可验证标记的未完成任务在超过 24 小时且已释放运行锁后可回收。
  提交验收按 inbox 回收超出限额的已完成目录。`0` 禁用回收。
- `canness-knowledge.workspace` 仅在搜索本地探针记录时使用。若评测插件显式覆盖了工作区，知识库插件也应指向同一目录。

## 迭代预算与停机

同时调整 `canness-eval` 和 `canness-loop` 的共享预算键，保持评测拒绝条件与会话续轮判断一致。下列值来自 bundle 或代码默认值。

- `maxIterations: 10` 限制有效迭代数。编译失败和超时分别计入自己的计数。
- `maxCompileRetries: 3` 限制累计编译失败次数。累计超时达到 2 次也会停止。
- `negativeStreakLimit: 3` 限制未改善的非通过结果连续次数。
- `convergenceThreshold: 0.05` 是最近两次通过用时的相对差阈值。
- `stallRounds: 2`、`stallGain: 0.03`、`stallGap: 1.5` 配合判断停滞。默认需要最近两轮各自改善小于 3%，且最新用时至少为目标的 1.5 倍。
- 最近报告通过且用时达到目标时，停机条件包含 `targetMet`。多个条件同时满足时，工具使用[策略实现](../../plugin/src/policy.ts)规定的优先级。
- `minSteerIntervalMs: 30000` 和 `maxSteerPerReport: 3` 仅用于 `canness-loop`，限制自动提示密度。会话归属与报告待消费标记决定是否可以续轮。

`submit_spec` 对同名算子默认保留预算。显式传入 `reset: true` 可开始新的预算窗口。`run_evaluation({ force: true })` 跳过包去重，仍受预算约束。

预算跟随任务，而不是工作区。任务只有由原 owner 通过 `task_ownership({ action: "complete", confirm: true })` 显式完成后才释放工作区；之后 `submit_spec` 创建的新任务归新提交者并从零计数，旧 generation 的最终状态、计数、报告和交接审计保留在 `.canness/generations/<generationId>/state.json`。`reset: true` 不能越过仍活跃任务的归属保护。原会话不可用时，按[工具参考](tools.md#任务归属完成与接管)先只读诊断，再在核实远端空闲并取得明确授权后接管同一任务；接管保留原预算，不自动评测。

## CANNLab 连接服务

`canness-remote` 依赖 dsh 的 `webServer`。其配置包括 `tokenRef`（默认 `CANNLAB_GITCODE_TOKEN`）、`cacheRoot`、`keyDir`、`logPath` 与 `instance`。容量、状态和连接诊断见[安装指南](../guides/setup.md#cannlab)。
