import { dashboard, graph } from './workflow-report.js'
import { submissionSourceHash } from './submission-validation.js'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { archive, baseline, digest, ranked, recover, type Candidate } from './candidates.js'
import type { TaskState } from './policy.js'
import { writeStateJson } from './state-file.js'

type Flow = {
  generation: string
  enabled: boolean
  frozen?: string
  design?: string
  blackbox?: string
  whitebox?: string
  reviewed?: string
  sourceHash?: string
  exported?: string
  validated?: string
  candidates: Candidate[]
  events: { at: string; action: string; hash: string | null; detail?: string }[]
}

function root(workspace: string, state: TaskState) {
  return join(workspace, '.canness', 'workflows', digest(state.generationId))
}

export function loadWorkflow(workspace: string, state: TaskState): Flow | undefined {
  const path = join(root(workspace, state), 'workflow.json')
  if (!existsSync(path)) return
  const flow = JSON.parse(readFileSync(path, 'utf8')) as Flow
  if (flow.generation !== state.generationId || !Array.isArray(flow.events)) throw new Error('Invalid workflow index')
  return flow
}

function record(workspace: string, state: TaskState, flow: Flow, action: string, detail?: string) {
  flow.events.push({ at: new Date().toISOString(), action, hash: state.packageHash ?? null, detail })
  writeStateJson(join(root(workspace, state), 'workflow.json'), flow)
}

export function checkWorkflow(workspace: string, state: TaskState, stage: 'evaluate' | 'export' | 'validate') {
  const flow = loadWorkflow(workspace, state)
  if (!flow?.enabled) return
  if (!flow.frozen || !flow.whitebox) throw new Error('operator_workflow: complete freeze and whitebox first')
  if (digest(baseline(workspace, state)) !== flow.frozen) throw new Error('Test baseline changed; review and explicitly rebaseline')
  if (stage !== 'evaluate' && (!passing(flow, state) || flow.reviewed !== state.packageHash)) throw new Error('Review current package before export')
  if (stage === 'validate' && flow.exported !== state.packageHash) throw new Error('Export reviewed package before validation')
  return flow
}

function passing(flow: Flow, state: TaskState) {
  const c = flow.candidates.at(-1)
  const report = state.lastReport
  return !!c && !!state.spec && c.hash === state.packageHash && c.baseline === flow.frozen && c.status === 'pass'
    && state.lastEvaluatedHash === c.hash && report?.status === 'pass' && report.correctness.ok && report.compile.ok
    && report.generationId === state.generationId && c.us != null && c.us <= state.spec.performance_target.target_us
    && report.performance.kernelTimeUs === c.us && state.targetRelaxedUs == null
}

export function recordResult(workspace: string, state: TaskState) {
  const flow = loadWorkflow(workspace, state)
  if (!flow?.enabled || !flow.frozen) return
  const c = archive(root(workspace, state), workspace, state, flow.frozen, flow.candidates.at(-1)?.id ?? null)
  flow.candidates.push(c)
  flow.reviewed = flow.exported = flow.validated = undefined
  record(workspace, state, flow, 'evaluate', c.status)
}

export function recordExport(workspace: string, state: TaskState, sourceDir: string) {
  const flow = checkWorkflow(workspace, state, 'export')
  if (!flow) return
  flow.sourceHash = submissionSourceHash(sourceDir)
  flow.exported = state.packageHash!
  flow.validated = undefined
  record(workspace, state, flow, 'export', sourceDir)
}

export function recordValidation(workspace: string, state: TaskState, sourceDir: string, status: string) {
  const flow = checkWorkflow(workspace, state, 'validate')
  if (!flow) return
  if (flow.events.findLast(e => e.action === 'export')?.detail !== sourceDir || flow.sourceHash !== submissionSourceHash(sourceDir)) throw new Error('Validation must match the recorded export')
  flow.validated = status === 'validated' ? state.packageHash! : undefined
  record(workspace, state, flow, 'validate', status)
}

export function savePlan(workspace: string, state: TaskState, design: string, blackbox: string) {
  const flow = loadWorkflow(workspace, state)
  if (!flow?.enabled || flow.design || flow.blackbox || flow.frozen) throw new Error('Plan changed during dispatch')
  record(workspace, state, { ...flow, design, blackbox }, 'plan_parallel')
  return workflow(workspace, state, 'status')
}

export function workflow(workspace: string, state: TaskState, action: string, note = '', candidateId?: string, verify = false) {
  const existing = loadWorkflow(workspace, state)
  if (!existing && action === 'status') return { enabled: false }
  if (!state.spec || !state.generationId) throw new Error('submit_spec first')
  const flow: Flow = existing ?? { generation: state.generationId, enabled: false, events: [], candidates: [] }
  if (action !== 'status' && action !== 'dashboard') {
    if (action !== 'start' && action !== 'recover' && !flow.enabled) throw new Error('Start workflow first')
    const evidence = note.trim()
    if (['design', 'blackbox', 'whitebox', 'review', 'reject', 'rebaseline', 'disable'].includes(action) && !evidence) {
      throw new Error('Provide evidence or a reason in note')
    }
    switch (action) {
      case 'start': flow.enabled = true; break
      case 'disable':
        flow.enabled = false
        flow.reviewed = flow.exported = flow.validated = undefined
        break
      case 'design':
      case 'blackbox':
        if (flow.frozen) throw new Error('Plan already frozen')
        flow[action] = evidence
        break
      case 'freeze':
      case 'rebaseline': {
        if (!flow.design || !flow.blackbox) throw new Error('Record design and blackbox first')
        if (!!flow.frozen !== (action === 'rebaseline')) throw new Error('Use freeze once, then rebaseline with a reason')
        const fingerprints = baseline(workspace, state)
        const frozen = digest(fingerprints)
        if (flow.frozen === frozen) throw new Error('Unchanged baseline')
        flow.frozen = frozen
        flow.whitebox = flow.reviewed = flow.exported = flow.validated = undefined
        record(workspace, state, flow, action, JSON.stringify({ fingerprints, reason: evidence, owner: state.ownerSessionId }))
        break
      }
      case 'whitebox':
        if (!flow.frozen) throw new Error('Freeze first')
        flow.whitebox = evidence
        flow.reviewed = flow.exported = flow.validated = undefined
        break
      case 'reject':
        flow.reviewed = flow.exported = flow.validated = undefined
        break
      case 'review': {
        checkWorkflow(workspace, state, 'evaluate')
        if (!passing(flow, state)) {
          throw new Error('Review requires current passing build, accuracy and original performance target')
        }
        flow.reviewed = state.packageHash!
        break
      }
      case 'recover': {
        const c = flow.candidates.find(item => item.id === candidateId)
        if (!c) throw new Error('Unknown candidate')
        const path = recover(root(workspace, state), c)
        record(workspace, state, flow, action, c.id)
        return { path, candidate: c }
      }
      default: throw new Error('Unknown workflow action')
    }
    if (action !== 'freeze' && action !== 'rebaseline') record(workspace, state, flow, action, evidence)
  }
  const hash = state.packageHash
  const accepted = passing(flow, state)
  let current = false
  if (flow.frozen && hash) {
    try { current = flow.frozen === digest(baseline(workspace, state)) } catch { current = false }
  }
  let unchanged = false
  const source = flow.events.findLast(e => e.action === 'export')?.detail
  if (source && flow.exported === hash) {
    try { unchanged = submissionSourceHash(source) === flow.sourceHash } catch { unchanged = false }
  }
  const done = flow.enabled && accepted && unchanged && !!hash && current && flow.validated === hash && flow.exported === hash && flow.reviewed === hash
  const nodes = graph({
    design: !!flow.design, blackbox: !!flow.blackbox, build_test_package: !!hash,
    freeze: current, whitebox: !!flow.whitebox,
    run_evaluation: accepted,
    review: !!hash && flow.reviewed === hash, export_submission: unchanged, validate_submission: done,
  }, flow.enabled, verify)
  const next = nodes.filter(n => n.status === 'ready').map(n =>
    n.id === 'freeze' && flow.frozen ? 'check_package_or_rebaseline' : n.action)
  const ranking = ranked(flow.candidates, flow.frozen ?? '', state.comparisonBasis)
  const evidenceRoot = root(workspace, state)
  if (action === 'dashboard') {
    if (!existing) throw new Error('Start workflow first')
    return { path: dashboard(evidenceRoot, state, nodes, ranking, flow.events, next) }
  }
  return { ...flow, current, done, next, nodes, ranking, evidenceRoot }
}
