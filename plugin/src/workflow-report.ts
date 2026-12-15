import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Candidate } from './candidates.js'
import type { TaskState } from './policy.js'
import { diagnose } from './diagnostics.js'

const stages: [string, string, string[]][] = [
  ['design', 'Architect', []], ['blackbox', 'Tester', []],
  ['build_test_package', 'Developer', ['design', 'blackbox']],
  ['freeze', 'Tester', ['build_test_package']], ['whitebox', 'Tester', ['freeze']],
  ['run_evaluation', 'Developer / Optimizer', ['whitebox']],
  ['review', 'Verifier', ['run_evaluation']], ['export_submission', 'Submitter', ['review']],
  ['validate_submission', 'Verifier', ['export_submission']],
]

export function graph(completed: Record<string, boolean>, enabled: boolean, verify: boolean) {
  const passed = new Set<string>()
  return stages.map(([id, role, needs]) => {
    const ready = needs.every(dep => passed.has(dep))
    if (ready && completed[id]) passed.add(id)
    const action = id === 'review' && verify ? 'verify' : id
    return { id, role, needs, action, status: passed.has(id) ? 'passed' : enabled && ready ? 'ready' : 'waiting' }
  })
}

function escape(value: unknown) {
  return String(value ?? '—').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

export function dashboard(dir: string, state: TaskState, nodes: ReturnType<typeof graph>, ranking: Candidate[],
  events: { at: string; action: string; detail?: string }[], next: string[]) {
  const path = join(dir, 'report-' + randomUUID() + '.html')
  const diagnosis = state.lastReport && diagnose(state.lastReport, state.requireSubmission ? state.lastSubmission?.status : undefined)
  const table = (headers: string[], rows: unknown[][]) => '<table><thead><tr>' + headers.map(h => '<th>' + escape(h) + '</th>').join('')
    + '</tr></thead><tbody>' + rows.map(row => '<tr>' + row.map(cell => '<td>' + escape(cell) + '</td>').join('') + '</tr>').join('') + '</tbody></table>'
  const html = `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline'">
<title>CANNESS · ${escape(state.spec?.operator_name)}</title>
<style>body{max-width:960px;margin:36px auto;padding:0 18px;font:15px/1.6 system-ui;color:#183044;background:#f6f8fb}
article,details{background:white;padding:16px;border-radius:12px;margin:18px 0;overflow:auto}
h1,h2{margin:6px 0}h2{font-size:18px}small,strong{color:#08695e}table{width:100%;text-align:left;border-collapse:collapse}
th,td{padding:8px;border-bottom:1px solid #dde6ec;vertical-align:top}td{overflow-wrap:anywhere;white-space:pre-wrap}
summary{cursor:pointer;font-weight:bold}</style>
<small>CANNESS / ${escape(state.generationId)} · ${new Date().toISOString()}</small>
<h1>${escape(state.spec?.operator_name)}</h1>
<strong>下一步　${escape(next.join(' + ') || '无待办')}</strong>
<p>有效迭代 ${state.validIterations}　编译重试 ${state.compileRetries}　超时 ${state.timeouts}</p>
<article><h2>任务依赖</h2>${table(['动作','角色','前置节点','状态'],nodes.map(n => [n.action,n.role,n.needs.join(', ') || '—',n.status]))}</article>
<article><h2>最近一次评测</h2>${escape(state.lastReport?.summary)}<p>${escape(diagnosis?.steps)}</p></article>
<article><h2>同基线有效候选</h2>${table(['候选 ID','耗时 μs','结果','提交'],ranking.map(c => [c.id,c.us,c.status,c.submission]))}</article>
<details><summary>事件与证据 · ${events.length}</summary>${table(['UTC','事件','说明'],events.map(e => [e.at,e.action,e.detail]))}</details></html>`
  writeFileSync(path, html, { flag: 'wx' })
  return path
}
