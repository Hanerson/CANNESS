import { createHash, randomUUID } from 'node:crypto'
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { LAYER_FILES, packageHash } from './package-files.js'
import type { EvalReport } from './report.js'
import type { TaskState } from './policy.js'
import { writeStateJson } from './state-file.js'

export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function packageDir(workspace: string, state: TaskState) {
  if (!state.generationId || !/^[a-zA-Z0-9_-]+$/u.test(state.generationId)) throw new Error('submit_spec first')
  return join(workspace, 'packages', state.generationId)
}

export function verifyPackage(root: string, expected: string | null | undefined) {
  if (!expected || lstatSync(root).isSymbolicLink()) throw new Error('Expected a built package directory')
  for (const file of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!file.isDirectory() && !file.isFile()) throw new Error('Unsupported package entry: ' + file.name)
  }
  const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'))
  if (manifest.packageHash !== expected || packageHash(root) !== expected) throw new Error('Package fingerprint mismatch')
}

// Include the actual test driver and any extra dependencies, not just golden.h.
export function baseline(workspace: string, state: TaskState) {
  const root = packageDir(workspace, state)
  verifyPackage(root, state.packageHash)
  const golden = readFileSync(join(root, 'golden.h'), 'utf8')
  if (!golden.trim() || /^\s*#\s*define\s+CANNESS_GOLDEN_PLACEHOLDER\b/mu.test(golden)) throw new Error('Implement Golden before freezing')
  const excluded = new Set<string>(['manifest.json', 'golden.h', ...Object.values(LAYER_FILES)])
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .map(name => name.replaceAll('\\', '/')).sort()
    .filter(name => !excluded.has(name) && lstatSync(join(root, name)).isFile())
  return { spec: digest(state.spec), golden: digest(golden),
    tests: digest(files.map(name => [name, digest(readFileSync(join(root, name)).toString('base64'))])) }
}

export interface Candidate {
  id: string
  parent: string | null
  hash: string
  baseline: string
  basis: string | null
  status: EvalReport['status']
  us: number | null
  submission: string | null
}

export function archive(root: string, workspace: string, state: TaskState, frozen: string, parent: string | null): Candidate {
  const report = state.lastReport
  if (!report || !state.packageHash || report.generationId !== state.generationId) throw new Error('Missing evaluation evidence')
  const source = packageDir(workspace, state)
  if (digest(baseline(workspace, state)) !== frozen) throw new Error('Baseline changed during evaluation')
  const id = randomUUID()
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })
  const ok = report.compile.ok && report.correctness.ok && ['pass', 'perf_fail'].includes(report.status)
  const time = report.performance.kernelTimeUs
  const candidate = { id, parent, hash: state.packageHash, baseline: frozen,
    basis: report.runRecord ? state.comparisonBasis ?? null : null, status: report.status,
    us: ok && time != null && time > 0 ? time : null, submission: state.lastSubmission?.status ?? null }
  if (ok) {
    cpSync(source, join(dir, 'package'), { recursive: true, force: false, errorOnExist: true })
    verifyPackage(join(dir, 'package'), state.packageHash)
  }
  writeStateJson(join(dir, 'evidence.json'), { candidate, report, spec: state.spec, submission: state.lastSubmission })
  return candidate
}

export function ranked(items: Candidate[], frozen: string, basis?: string) {
  return items.filter(c => c.baseline === frozen && c.basis != null && c.basis === basis && c.us != null
    && (c.status === 'pass' || c.status === 'perf_fail')).sort((a, b) => a.us! - b.us!)
}

export function recover(root: string, candidate: Candidate) {
  if (!/^[0-9a-f-]{36}$/u.test(candidate.id)) throw new Error('Invalid candidate')
  const dir = join(root, candidate.id)
  const source = join(dir, 'package')
  if (!existsSync(source)) throw new Error('Candidate has no verified snapshot')
  const evidence = JSON.parse(readFileSync(join(dir, 'evidence.json'), 'utf8'))
  if (digest(evidence.candidate) !== digest(candidate) || !evidence.report.correctness.ok) throw new Error('Invalid evidence')
  verifyPackage(source, candidate.hash)
  const destination = join(dir, 'recovered-' + randomUUID())
  cpSync(source, destination, { recursive: true, force: false, errorOnExist: true })
  verifyPackage(destination, candidate.hash)
  return destination
}
