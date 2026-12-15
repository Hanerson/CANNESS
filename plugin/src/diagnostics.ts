import type { EvalReport } from './report.js'

export function infrastructureFailure(report: EvalReport | null | undefined): boolean {
  const kind = report?.runRecord?.params?.failureKind
  return report?.status === 'error' && (kind === 'device_unavailable' || kind === 'infrastructure')
}

export function invalidInputFailure(report: EvalReport | null | undefined): boolean {
  return report?.status === 'error' && report.runRecord?.params?.failureKind === 'invalid_input'
}

// Only the chosen procedure enters the tool response and the next turn.
// Keep guidance independent of scheduling, credentials and mutable task state.
const skills = {
  compile: 'ascendc-compile-debug',
  accuracy: 'ascendc-precision-debug',
  runtime: 'ascendc-crash-debug',
  performance: 'ascendc-perf-optimize',
  submission: 'submission-debug',
} as const

type Category = keyof typeof skills | 'transport' | 'infrastructure' | 'invalid_input' | 'validation' | 'ownership' | 'policy'

function guide(category: Category, steps: string) {
  return { category, skill: Object.hasOwn(skills, category) ? skills[category as keyof typeof skills] : null, steps }
}

export function diagnose(report: EvalReport, submissionStatus?: string) {
  const { status, blockedBy, summary } = report
  if (blockedBy === 'ownership') return guide('ownership', '回到任务所属会话，勿抢占或重置任务。')
  if (blockedBy === 'transport') return guide('transport', '暂停自动续轮。检查连接、隧道和原任务状态，恢复后按原任务续跑，勿重复派发。')
  if (blockedBy === 'validation') return guide('validation', '检查本地诊断、包清单和目标设备绑定，先解决报告中的阻塞项，再做 preflight_evaluation。')
  if (infrastructureFailure(report)) return guide('infrastructure', '暂停自动续轮。检查设备占用、工具链和 msprof，先做 preflight_evaluation(remote:true)。恢复后沿用原任务，连续两次失败需 resume:true，勿重置预算。')
  if (invalidInputFailure(report)) return guide('invalid_input', '暂停自动续轮。按报告核对规格、输入和测试包，修正后重新打包并预检，勿改性能参数。')
  if (blockedBy === 'policy') return status === 'pass' && report.stopReason === 'targetMet'
    ? undefined : guide('policy', '已触发停止策略。汇总当前证据和阻塞原因，勿自动重试或重置预算。')

  switch (status) {
    case 'compile_fail': {
      const entry = /undefined reference.*canness_kernel|canness_kernel.*(?:conflicting|undefined)|conflicting.*canness_kernel/iu.test(report.compile?.log ?? '')
      return guide('compile', '从完整编译日志定位首条有效错误及文件行号，区分头文件、API 类型和链接错误，忽略级联报错。'
        + (entry ? '核对入口 extern "C" __global__ __aicore__ void canness_kernel(<输入…>, <输出…>, GM_ADDR tiling)，不带 workspace。' : '')
        + '只修复首因，重新 build_test_package，先用 run_evaluation(compile_only:true) 验证编译，再做完整评测。')
    }
    case 'accuracy_fail': {
      const { badCount, total, nonfiniteMismatches } = report.runRecord?.params ?? {}
      if (badCount === -1 || /^golden (?:not implemented|validation failed)/iu.test(summary)) {
        return guide('accuracy', '先检查 golden.h 的独立参考实现、输出 shape 和规格，禁止按 kernel 输出反推参考值。修复后 build_test_package 并用 preflight_evaluation 验证 Golden，再完整评测。')
      }
      const focus = typeof nonfiniteMismatches === 'number' && nonfiniteMismatches > 0
        ? '存在非有限值不一致，优先对照 NaN、Inf 的输入和传播路径。'
        : typeof total === 'number' && total > 0 && badCount === total
        ? '全部元素不匹配，优先核对输入顺序、布局和类型转换。'
        : '收集首个异常位置和误差分布，只有最大误差时先补证据。'
      return guide('accuracy', '核对 Golden、dtype、shape 和容差，保持判题标准。固定输入复现。' + focus
        + '重复结果不稳查同步和初始化，稳定尾部错误查分块与对齐，必要时对照中间结果二分定位。修复后重新打包，回归原例、边界和全量用例。')
    }
    case 'timeout':
    case 'error': {
      const step = /^msprof /iu.test(summary) ? '先检查 msprof 日志、采样参数和采集超时，勿直接归因于 kernel。'
        : /CANNESS_RESULT|invalid per-element/iu.test(summary) ? '检查 run_once.sh 的退出码与 CANNESS_RESULT 输出格式，先排除测试协议错误。'
        : '核对最后完成阶段、退出码和设备日志，区分编译、运行、采集和远端等待。'
      return guide('runtime', step + '确认原进程已结束再复现。仅有设备异常证据时用最小输入检查 GM 边界、分块和同步，修复后回归原输入。')
    }
    case 'perf_fail': {
      const { kernelTimeUs: us, targetUs: target } = report.performance
      return guide('performance', (report.analysis ? '结合 msprof 分析核对搬运、计算和核间负载。' : '缺少性能分析，先检查 msprof 采样和日志，不猜测瓶颈。')
        + (us != null && target != null && target > 0 && us >= 2 * target ? '差距至少两倍，优先评估算法或数据切分，若目标不可达请说明依据。' : '')
        + '记录同设备同采样口径基线，每轮只验证一个假设，重新打包评测，精度通过后比较耗时，勿放宽目标。')
    }
    case 'pass':
      if (!submissionStatus || submissionStatus === 'validated') return undefined
      return guide('submission', (submissionStatus === 'not_exported' ? '先用 export_submission 导出当前代工程。'
        : '核对当前包和导出源码身份，按验收日志区分构建、安装、公开接口调用和断言失败，定位后只修复相关层。')
        + '用独立 test_script 验证公开接口，向 run_evaluation 传入 require_submission:true 和 submission（source_dir、test_script，有用例集时加 cases_file），确认 validated，不因导出问题盲改 kernel。')
  }
}
