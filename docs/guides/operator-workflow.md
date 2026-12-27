# 算子开发工作流

在同一个 dsh 会话中调用 `submit_spec` 后，使用 `operator_workflow` 的 `start` 开启当前 generation 的审查流程。老工作区和新 generation 默认沿用原流程。仅调用 `status` 不会建立索引、启动模型或消耗评测预算。

## 一轮交付

1. PM 读取规格和目标硬件，调用 `{"action":"start"}`，用 `{"action":"status"}` 查看 `nodes`、`next` 和事件记录。
2. 用 `design` 和 `blackbox` 分别记录设计与独立测试计划，两个动作均需传 `note`。例如 `{"action":"blackbox","note":"独立 FP32 参考，覆盖单元素、尾块、极值和 NaN，固定种子 17"}`。也可使用下文的并行规划。
3. 用 `write_package_file` 写 Golden，使用 `write_operator` 实现算子，运行 `build_test_package`。调用 `freeze` 固定实际打包的规格、Golden、测试驱动和依赖指纹。用 `whitebox` 的 `note` 记录实现相关的边界和覆盖证据。计划与覆盖说明本身不执行测试。
4. 使用 `preflight_evaluation` 验证 Golden 样例和可选远端环境，再运行 `run_evaluation`。工作流会在正式评测前自动检查本地包完整性和冻结指纹。编译诊断不进入排名。失败时按 `diagnosis` 排查，遵守预算、暂停和停止原因。图中就绪只表示依赖满足。
5. 查看候选的 `evidence.json`、源码和测试覆盖。未配置专用验收模型时，用 `review` 或 `reject` 附带验收依据。配置后使用 `verify`。程序会单独核对包、当前报告、精度和性能目标。拒绝后补齐证据，变更实现后重新打包和评测。
6. 用 `export_submission` 导出，随后对本次返回的 `sourceDir` 调用 `validate_submission`，传入独立比较器源码 `test_script`，有官方用例时传 `cases_file`。只有当前源码指纹一致且显式验收为 validated 时，工作流才返回 `done: true`。内核目标达标与工作流交付分开判断。
7. `{"action":"dashboard"}` 生成本地 HTML 快照并返回路径。重新生成可查看最新状态。报告包含本地路径和审查意见，分享前检查内容。

## 并行规划与独立审查

在 dsh 的 `canness-generator` 插件配置中设置 `roleProvider` 和 `roleModel`，值对应宿主已配置的 provider 路由与模型 ID。可选的 `verifierModel` 指向同一 provider 的另一模型，设置后禁用手工通过。清空这些字段可恢复默认手工模式。

- `plan_parallel` 仅用于尚未填写的计划。同一规格分别发送给架构和测试角色。两者不读取历史、没有工具权限，全部成功才一次写入，任一失败会取消另一请求。
- `verify` 发送规格、黑盒与白盒说明、kernel、Golden、测试驱动、候选摘要和精度数据。响应必须以独立一行 PASS 开头并附理由，否则拒绝。模型只提供判断，无法绕过程序检查。
- 每个请求最多 2048 输出 token，每组超时 180 秒。模型调用可能计费，独立于 NPU 评测预算。只在配置的服务允许处理项目源码时启用。PM、开发、优化、提交继续由主会话执行。

## 变更、恢复与关闭

- 基线变化会拦截正式评测。经授权修正后调用 `{"action":"rebaseline","note":"记录变更原因和审批依据"}`，重新记录白盒证据并评测。历史记录保留，预算不重置。该流程记录会话归属，不提供独立用户身份认证。
- `ranking` 只比较同一基线和采样口径下存在运行记录、精度通过的正耗时候选。性能未达标的版本可作保底，不能直接作为已验收交付。
- 用 `{"action":"recover","candidate_id":"从 candidates 选择的 ID"}` 校验并复制快照到独立目录，当前源码与预算保持不变。可用 `evidenceRoot` 定位历史记录。快照按 generation 保存在 `.canness/workflows/` 下，保留到手工清理为止。
- `{"action":"disable","note":"回退原因"}` 关闭本代门禁并撤销当前审批。重新开启后须重新审查。该流程用于协作，不构成针对本地文件修改的安全隔离。
- 交付完成后由原 owner 调用 `task_ownership({"action":"complete","confirm":true,"reason":"交付结论"})` 显式关闭任务。已启用的审核流程尚未达到 `done` 时拒绝完成；不能用手工完成绕过审核。完成后其他会话可在同一工作区提交新任务，历史候选和报告仍由原 generation 保留。原会话不可用时先读取 `task_ownership({"action":"status"})`，核实远端空闲并取得明确授权后按[工具参考](../reference/tools.md#任务归属完成与接管)接管同一任务；接管保持原预算和待恢复阶段，不自动评测。
