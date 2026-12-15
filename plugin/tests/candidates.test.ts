import { expect, test } from 'vitest'
import { join } from 'node:path'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { archive, baseline, digest, ranked, recover } from '../src/candidates.ts'
import { packageHash } from '../src/package-files.ts'
import { emptyState, type TaskState } from '../src/policy.ts'

test('only implementation changes preserve the baseline; recovery never replaces live files', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'candidate-'))
  const generationId = 'gen-12345678'
  const root = join(workspace, 'packages', generationId)
  mkdirSync(join(root, 'op_kernel'), { recursive: true })
  const state: TaskState = { ...emptyState(), generationId, comparisonBasis: 'device0',
    lastReport: { generationId, status: 'perf_fail', compile: { ok: true, log: '' },
      correctness: { ok: true, maxRelativeError: 0 }, performance: { kernelTimeUs: 12, targetUs: 10 },
      analysis: null, summary: '', runRecord: { host: 'test', toolchain: 'test', timestamp: '', durationMs: 1, params: {} } } }
  function change(name: string, text: string) {
    writeFileSync(join(root, name), text)
    writeFileSync(join(root, 'manifest.json'), '{}')
    state.packageHash = packageHash(root)
    writeFileSync(join(root, 'manifest.json'), JSON.stringify({ packageHash: state.packageHash }))
    return digest(baseline(workspace, state))
  }
  const frozen = change('golden.h', 'reference')
  expect(change('op_kernel/kernel.cpp', 'v1')).toBe(frozen)
  const c = archive(workspace, workspace, state, frozen, null)
  expect(ranked([c, { ...c, us: 1, status: 'accuracy_fail' }, { ...c, us: 2, basis: 'device1' }], frozen, 'device0')).toEqual([c])
  expect(change('main.cpp', 'seed=1')).not.toBe(frozen)
  expect(change('golden.h', 'altered')).not.toBe(frozen)
  expect(packageHash(recover(workspace, c))).toBe(c.hash)
  expect(packageHash(root)).toBe(state.packageHash)
  writeFileSync(join(workspace, c.id, 'package', 'golden.h'), 'tampered')
  expect(() => recover(workspace, c)).toThrow(/fingerprint/)
})
