# CANNESS 工作台、会话隔离与系统提示词策略

本文说明 `dsh-canness` 1.1.0 新增的 CANNESS 工作台。它复用 DSH 原生会话、对话界面和模型调用，只接管工作台导航、会话归属、工作目录入口和系统提示词。

## 1. 工作台与会话隔离

- Host 新条目 `canness-workbench`（`plugin/src/workbench.ts`）保存 CANNESS 的 workspace/session 归属，并提供 `/canness/workbench` 与 `/canness/prompts` 路由。路由使用 WebServer 的 `auth: 'required'` 策略，并只接受 owner Peer。
- 客户端（`plugin/src/client/workbench-client.ts`）维护 `canness` / `native` 两种模式。CANESS 模式下用插件自己的 `sidebar` 槽位占位替换原生侧栏。侧栏包含品牌 logo、新任务按钮、**总览 / 工作台 / 模板库 / 服务器 / 历史记录**五个功能入口，以及底部“返回原生工作台”；工作目录在总览页的任务输入区选择或添加。
- 总览页提供任务输入、四个快速动作（添加算子、优化 Kernel、生成测试、远端评测）、统计卡片和最近任务；工作台页按全部/运行中/已完成筛选 CANNESS 任务；历史记录页支持按标题、工作区和路径搜索；模板库页提供四个常用任务模板以及系统提示词基础模板/行为模板管理；服务器页复用原 CANNESS 配置卡。任务和历史记录均由 CANNESS 已登记会话和 DSH 原生运行状态实时生成，不使用模拟数据。
- 侧栏品牌使用用户提供的 CANNESS 芯片标志与字标切分出的 `canness-mark.png` / `canness-wordmark.png`（位于 `plugin/src/client/assets/`，构建时内联为 data URL）。
- 进入 CANNESS 模式后，侧栏只列出注册到 CANNESS 的 workspace 和 session。打开普通会话会被拦截并提示先返回原生工作台；新建会话走 `sessions.create({ workspaceId })`，先向 Host 登记归属，再打开原生会话。
- 这是**单向隔离**：CANNESS 模式不混入普通会话；切回原生模式后，原生侧栏仍按 DSH 自身规则列出会话（包括 CANNESS 会话）。会话日志和原生 workspace 注册表没有被复制或迁移。

## 2. 数据位置

所有 CANNESS 运行数据位于 `dshHome()` 下的 `canness/` 目录；Windows 上通常是 `C:\Users\<user>\.dsh\canness\`，可由 `DSH_HOME` 覆盖。

| 数据 | 位置 | 内容 |
|---|---|---|
| 工作区/会话归属 | `$DSH_HOME/canness/workbench.json` | 仅保存 `workspaceId`、`sessionId` 及归属关系；目录路径、标题、运行状态从 DSH 实时读取 |
| 用户行为模板 | `$DSH_HOME/canness/prompt-templates.json` | 保存用户模板和当前生效模板 id；不保存基础模板 |
| 基础模板 | `plugin/src/workbench/base-prompt.ts` 中的 `CANNESS_BASE_PROMPT` | 固定常量，属于代码而不是可编辑数据 |
| 原生工作目录与会话 | DSH 自己的存储 | 由 `workspaceController`、`sessionQuery`、`sessionController` 管理，CANNESS 不删除原生数据 |

两个 JSON 文件都采用版本化结构和原子写入（临时文件 + rename）。

## 3. 添加工作目录

添加工作目录只有一条主流程：

1. 总览页任务输入区的“添加工作目录”调用 `uiWorkspace.pickDirectory()`，由 Host 的原生/浏览目录选择能力返回绝对路径；
2. 调用客户端 `workspaces.create({ path })` 注册或复用原生 DSH workspace；
3. 向 Host 发送 `POST /canness/workbench` 的 `register-workspace`；
4. Host 用 `workspaceController` 校验 workspace 确实存在后写入归属；客户端刷新目录列表并立即把新目录设为当前工作目录；
5. 后续“新会话”调用 `sessions.create({ workspaceId })`，Host 用 `sessionQuery.observeSession()` 确认会话存在，并按 DSH 工作区原生的 `sessionIds` 归属核对后再登记 `register-session`；DSH 0.4 起不再以会话 `cwd` 是否等于工作区主目录判断归属。

目录选择器不可用时（例如无原生选择器的部署），总览页提供“手动输入路径”：弹窗中可输入绝对路径，也可再次调用“选择文件夹”。失败信息在弹窗内显示，不会留下半条归属记录。移除 CANNESS 工作目录只删除归属，不删除原生 workspace 或会话。

## 4. 系统提示词策略

策略划分见 `plugin/src/workbench/prompt-policy.ts`：

```text
PromptStrategy（接口）
├─ BuiltinBaseStrategy      内置基础模板；builtIn=true，editable=false，deletable=false
└─ BehaviorTemplateStrategy 用户行为模板；builtIn=false，editable/deletable=true

SystemPromptPolicy（上下文）
  - 始终取 BuiltinBaseStrategy.render()
  - activeId 为自定义模板时，再追加对应 BehaviorTemplateStrategy.render()
  - view() 向 UI 暴露模板目录与当前 activeId
```

- 基础模板与用户模板是两种不可互换的策略：基础策略没有写入入口，用户模板策略包装持久化记录。
- 组合顺序固定为“基础模板 → 当前生效的行为模板”；未选择行为模板时只使用基础模板。
- 运行时见 `plugin/src/workbench/prompt-runtime.ts`：在 `agent/created` 时给每个 agent 的 `agent.ctx.systemPrompt` 注册一个 agent 作用域 section（名称 `canness:behavior-template`，order 100，`interpolate: false`）。section 的文本回调每次组装时检查该 agent 所属会话是否在 `workbench.json` 中登记；未登记返回空字符串，空 section 会被 DSH 丢弃。因此策略只作用于 CANNESS 会话，且切换生效模板后下一次模型请求即可生效。
- 插件卸载时释放所有监听器和 agent 作用域 section。

## 5. 基础模板不可修改的保证

1. 基础模板只在 `base-prompt.ts` 中定义，不以记录形式存在于用户文件。
2. `PromptTemplateStore` 读取文件时会忽略 `id === "base"` 的手写条目，不能通过编辑 JSON 覆盖。
3. `update()` 和 `remove()` 对 `base` 一律抛出 `WorkbenchError('builtin-immutable', ..., 403)`；路由返回 403；`activate('base')` 仅表示“只使用基础模板”。
4. `SystemPromptPolicy` 总是先渲染基础策略，不能通过选择模板去掉基础部分。
5. HTTP 视图把基础模板标记为 `builtIn: true, editable: false, deletable: false`；UI 中基础模板是只读文本框，没有编辑/删除按钮，只有“仅使用基础模板”操作。
6. 测试覆盖：基础策略只读、store 拒绝 base 的更新/删除、手写 base 记录被忽略、基础文本不写入用户文件、模板切换和会话归属绑定。

## 6. 主要文件

Host：

- `plugin/src/workbench.ts`：`canness-workbench` 入口与路由；
- `plugin/src/workbench/store.ts`：归属存储与合并视图；
- `plugin/src/workbench/prompt-store.ts`、`prompt-policy.ts`、`prompt-runtime.ts`、`base-prompt.ts`：提示词策略与注入。

Client：

- `plugin/src/client/workbench-client.ts`：模式、导航拦截、会话与目录流程；
- `plugin/src/client/workbench-setup.ts`：槽位注册与主面板；
- `plugin/src/client/workbench-ui.tsx`、`workbench-styles.ts`、`workbench-locales.ts`、`workbench-icons.tsx`：侧栏导航、总览、工作台、历史记录、模板库和添加目录弹窗；
- `plugin/src/client/assets/`：从用户提供 logo 切分并缩放得到的 CANNESS 标志与字标；
- `plugin/src/client/index.ts`、`ConfigPanel.tsx`：原设置卡迁移为侧栏“服务器”主面板。

## 7. 已知边界

- 单向隔离：原生模式仍能看到 CANNESS 会话；若要求双向隐藏，需要接管原生侧栏浏览或给 DSH 增加会话过滤扩展点。
- 基础提示词作用于已登记的 CANNESS 会话，不自动附加到这些会话派生的 subagent 会话。
- 任务状态目前只区分运行中/已完成：DSH 会话摘要没有可用的独立失败字段，因此工作台不展示“失败”筛选。
- 实现基于 DSH `0.4.0-rc.1` 的客户端槽位和服务；升级 DSH 后应重新验证 `sidebar`、`main`、`shell.overlay` 槽位与 `uiWorkspace` / `sessions` 服务。
