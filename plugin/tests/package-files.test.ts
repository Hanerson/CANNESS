import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { expect, test } from 'vitest'
import { newGenerationId } from '../src/ids.ts'
import {
  buildContractTemplateDir, buildTestPackage, checkKernelEntry, CONTRACT_FILES, KERNEL_ENTRY, LAYER_FILES,
  maxAbsErrForDtype, normalizeEol, packageHash, readTemplateBody, renderBuildContract, repairPackage, staleBuildMessage,
  writeOperator,
} from '../src/package-files.ts'
import { parseSpec } from '../src/spec.ts'
import { emptyState } from '../src/policy.ts'
import { loadState, saveState } from '../src/state-file.ts'
import { sha256 } from '../src/provenance.ts'

/** A kernel that satisfies build contract v1. */
const VALID_KERNEL = [
  'extern "C" __global__ __aicore__ void canness_kernel(GM_ADDR in0, GM_ADDR out0, GM_ADDR tiling)',
  '{',
  '    GET_TILING_DATA(t, tiling);',
  '}',
].join('\n')

function specFor(dtype: string, socVersion = 'Ascend910B4') {
  return parseSpec({
    operator_name: 'Add',
    operator_type: 'elementwise',
    input_specs: [
      { name: 'x', shape: ['8', '4096'], dtype },
      { name: 'y', shape: ['8', '4096'], dtype },
    ],
    output_specs: [{ name: 'z', shape: ['8', '4096'], dtype }],
    target_platform: { chip: 'Ascend910B', soc_version: socVersion },
    performance_target: { metric: 'kernel_time', target_us: 150 },
  })
}

function packageFor(spec = specFor('float16')): { workspace: string, pkg: string, opDir: string } {
  const workspace = mkdtempSync(join(tmpdir(), 'canness-ws-'))
  const opDir = writeOperator(workspace, 'gen-01234567', {
    kernel: VALID_KERNEL, host: 'H', api: 'A', plugin: 'P',
  })
  return { workspace, pkg: buildTestPackage(workspace, 'gen-01234567', spec), opDir }
}

function diskFiles(root: string): string[] {
  const files: string[] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      if (statSync(full).isDirectory()) walk(full)
      else files.push(relative(root, full).split(sep).join('/'))
    }
  }
  walk(root)
  return files.sort()
}

test('generation ids keep the gen- prefix and 8 hex chars', () => {
  expect(newGenerationId('01234567-89ab-cdef-0123-456789abcdef')).toBe('gen-01234567')
})

test('the contract entry is accepted only with the fixed name and parameter order', () => {
  expect(KERNEL_ENTRY).toBe('canness_kernel')
  expect(checkKernelEntry(VALID_KERNEL)).toEqual({ ok: true })

  // Another name links to nothing: main.cpp calls canness_kernel.
  const renamed = checkKernelEntry('extern "C" __global__ __aicore__ void gelu(GM_ADDR x, GM_ADDR y, GM_ADDR tiling) {}')
  expect(renamed.ok).toBe(false)
  expect(renamed.ok ? '' : renamed.reason).toContain('canness_kernel')
  expect(renamed.ok ? '' : renamed.reason).toContain('found: gelu')

  // The contract passes inputs, outputs and tiling — no workspace buffer.
  const withWorkspace = checkKernelEntry('void canness_kernel(GM_ADDR x, GM_ADDR y, GM_ADDR workspace, GM_ADDR tiling) {}')
  expect(withWorkspace.ok).toBe(false)
  expect(withWorkspace.ok ? '' : withWorkspace.reason).toContain('workspace')

  // The tiling pointer is the last parameter.
  const noTiling = checkKernelEntry('void canness_kernel(GM_ADDR x, GM_ADDR y) {}')
  expect(noTiling.ok).toBe(false)
  expect(noTiling.ok ? '' : noTiling.reason).toContain('tiling')
})

test('buildTestPackage refuses a kernel that does not define the contract entry', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'canness-ws-'))
  writeOperator(workspace, 'gen-01234567', {
    kernel: 'extern "C" __global__ __aicore__ void gelu(GM_ADDR x, GM_ADDR y, GM_ADDR tiling) {}',
    host: 'H', api: 'A', plugin: 'P',
  })
  expect(() => buildTestPackage(workspace, 'gen-01234567', specFor('float16')))
    .toThrow(/must define "void canness_kernel/)
})

test('writeOperator and buildTestPackage lay down the four layers and manifest', () => {
  const { pkg } = packageFor()
  const manifest = JSON.parse(readFileSync(join(pkg, 'manifest.json'), 'utf8'))
  expect(manifest).toMatchObject({
    generationId: 'gen-01234567',
    operatorName: 'Add',
    performanceTargetUs: 150,
    buildContract: 'v1',
    layers: Object.values(LAYER_FILES),
  })
  expect(readFileSync(join(pkg, 'op_plugin/plugin.py'), 'utf8')).toBe('P')
})

test('the config records effective launch geometry and explicit spec overrides', () => {
  const { pkg } = packageFor({ ...specFor('float16'), launch: { block_dim: 7, workspace_bytes: 32 } })
  const config = JSON.parse(readFileSync(join(pkg, 'config.json'), 'utf8'))
  expect(config.launch).toEqual({ block_dim: 7, tile_length: 1024, workspace_bytes: 32 })
  expect(config.requestedLaunch).toEqual({ block_dim: 7, workspace_bytes: 32 })
})

test.each([
  ['secondary input', 'input_specs', 1, 'y'],
  ['output', 'output_specs', 0, 'z'],
] as const)('rejects a symbolic dimension on the %s before writing a package', (_label, field, index, name) => {
  const { workspace, pkg } = packageFor()
  const previousHash = packageHash(pkg)
  const spec = specFor('float16')
  spec[field][index]!.shape = ['8', 'B']
  expect(() => buildTestPackage(workspace, 'gen-01234567', spec)).toThrow(new RegExp(`${name}.*axis 1.*B.*positive integer`))
  expect(packageHash(pkg)).toBe(previousHash)
})

test('repair keeps the default build script identity separate from the replacement', () => {
  const { workspace, pkg } = packageFor()
  const buildPath = join(pkg, 'build.sh')
  const manifestPath = join(pkg, 'manifest.json')
  const defaultSha256 = sha256(readFileSync(buildPath))
  expect(JSON.parse(readFileSync(manifestPath, 'utf8')).buildScript).toEqual({ defaultSha256 })
  repairPackage(workspace, 'gen-01234567', { write: [{ path: 'build.sh', content: '#!/bin/bash\necho custom\n' }] })
  expect(sha256(readFileSync(buildPath))).not.toBe(defaultSha256)
  expect(JSON.parse(readFileSync(manifestPath, 'utf8')).buildScript).toEqual({ defaultSha256 })
})

test('package attests layer content and links exact reuse to an earlier generation', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'canness-provenance-'))
  const layers = { kernel: VALID_KERNEL, host: 'host', api: 'api', plugin: 'plugin' }
  writeOperator(workspace, 'gen-01234567', layers)
  writeOperator(workspace, 'gen-89abcdef', layers, {
    kernel: { kind: 'adapted_from', source: 'KB example' },
  })
  const pkg = buildTestPackage(workspace, 'gen-89abcdef', specFor('float16'))
  const manifest = JSON.parse(readFileSync(join(pkg, 'manifest.json'), 'utf8'))
  expect(manifest.provenance['op_kernel/kernel.cpp']).toMatchObject({
    sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    declared: { kind: 'adapted_from', source: 'KB example' },
    similarity: { source: 'operators/gen-01234567/op_kernel/kernel.cpp', ratio: 1, exact: true },
  })
})

test('the package carries every build contract file, rendered for the spec', () => {
  const { pkg } = packageFor(specFor('float16', 'Ascend910B4'))
  for (const name of CONTRACT_FILES) {
    expect(readFileSync(join(pkg, name), 'utf8').length).toBeGreaterThan(0)
  }

  const build = readFileSync(join(pkg, 'build.sh'), 'utf8')
  expect(build).toContain('SOC_VERSION="Ascend910B4"')
  expect(build).toContain('--cce-soc-version=$SOC_VERSION')
  expect(build).toContain('-lascendcl -lruntime')
  expect(build).toContain('.canness-exe')
  expect(build.trimEnd().endsWith('echo "$HERE/canness_run"')).toBe(true)

  const main = readFileSync(join(pkg, 'main.cpp'), 'utf8')
  expect(main).not.toContain('{{')
  expect(main).toContain('CANNESS_RESULT')
  expect(main).toContain('canness_kernel<<<CANNESS_BLOCK_DIM, nullptr, stream>>>')
  expect(main).toContain('Tensor in0 = make_tensor(DType::F16, 32768, true);')
  expect(main).toContain('Tensor in1 = make_tensor(DType::F16, 32768, true);')
  expect(main).toContain('Tensor out0 = make_tensor(DType::F16, 32768, false);')
  expect(main).toContain('output_tolerances[] = { {0.0009765625, 0.0009765625} }')

  const tiling = readFileSync(join(pkg, 'canness_tiling.h'), 'utf8')
  const common = readFileSync(join(pkg, 'canness_tiling_common.h'), 'utf8')
  expect(common).toContain('struct CannessTilingData')
  expect(common).not.toContain('#include "kernel_operator.h"')
  expect(tiling).toContain('#include "canness_tiling_common.h"')
  expect(tiling).toContain('using DTYPE_X = half;')
  expect(tiling).toContain('#ifndef GET_TILING_DATA')

  const golden = readFileSync(join(pkg, 'golden.h'), 'utf8')
  expect(golden).toContain('CANNESS_GOLDEN_PLACEHOLDER')
})

test('manifest.files equals the files actually on disk', () => {
  const { pkg } = packageFor()
  const manifest = JSON.parse(readFileSync(join(pkg, 'manifest.json'), 'utf8'))
  expect(manifest.files).toEqual(diskFiles(pkg))
})

test('an explicit tile length is shared by the driver and package metadata', () => {
  const spec = { ...specFor('float16'), launch: { tile_length: 8192 } }
  const { pkg } = packageFor(spec)
  const config = JSON.parse(readFileSync(join(pkg, 'config.json'), 'utf8'))
  expect(config).toMatchObject({ tileSize: 8192, params: { tileSize: 8192 } })
  expect(readFileSync(join(pkg, 'main.cpp'), 'utf8')).toContain('#define CANNESS_TILE_LENGTH 8192')
})

test('the driver uploads device attributes from the same typed values as the golden reference', () => {
  const spec = { ...specFor('float16'), attrs: { scale: 2.5, enabled: true, label: 'x\0叶' } }
  const rendered = renderBuildContract(spec)
  const main = rendered['main.cpp']!
  expect(main).toContain('cannessPackAttrs(canness_attrs, CANNESS_ATTR_COUNT)')
  expect(main).toContain('{"scale", GoldenAttrType::Number, 2.5, false, nullptr, 5, 0}')
  expect(main).toContain('{"enabled", GoldenAttrType::Boolean, 0.0, true, nullptr, 7, 0}')
  expect(main).toMatch(/GoldenAttrType::String, 0\.0, false, ".+", 5, 5\}/)
  expect(rendered['canness_tiling.h']).toContain('class CannessAttrs')
})

test('package hash is stable across rebuilds and line endings, but changes with code', () => {
  const { workspace, pkg } = packageFor()
  const first = packageHash(pkg)
  expect(JSON.parse(readFileSync(join(pkg, 'manifest.json'), 'utf8')).packageHash).toBe(first)
  expect(packageHash(buildTestPackage(workspace, 'gen-01234567', specFor('float16')))).toBe(first)
  const kernel = join(pkg, 'op_kernel', 'kernel.cpp')
  writeFileSync(kernel, readFileSync(kernel, 'utf8').replace(/\n/g, '\r\n'))
  expect(packageHash(pkg)).toBe(first)
  writeFileSync(kernel, `${readFileSync(kernel, 'utf8')}\n// changed\n`)
  expect(packageHash(pkg)).not.toBe(first)
})

test('config.json derives maxAbsErr from the tensor dtype', () => {
  const cases: Array<[string, number]> = [
    ['float16', 2 ** -10],
    ['bfloat16', 2 ** -7],
    ['float32', 2 ** -13],
  ]
  for (const [dtype, expected] of cases) {
    const { pkg } = packageFor(specFor(dtype))
    const config = JSON.parse(readFileSync(join(pkg, 'config.json'), 'utf8'))
    expect(config.maxAbsErr).toBe(expected)
    expect(config.dtype).toBe(dtype)
    expect(config.params).toMatchObject({ blockDim: 16, tileSize: 1024, blockLength: 2048, totalElements: 32768 })
  }
  expect(maxAbsErrForDtype('float16')).toBe(2 ** -10)
  expect(maxAbsErrForDtype('bf16')).toBe(2 ** -7)
  expect(maxAbsErrForDtype('fp32')).toBe(2 ** -13)
  expect(maxAbsErrForDtype('mystery')).toBe(1e-3)
})

test('empty optional layer placeholders are excluded from manifest layer metadata', () => {
  const { workspace, opDir } = packageFor()
  writeFileSync(join(opDir, LAYER_FILES.host), '')
  const pkg = buildTestPackage(workspace, 'gen-01234567', specFor('float16'))
  let manifest = JSON.parse(readFileSync(join(pkg, 'manifest.json'), 'utf8'))
  expect(manifest.layers).not.toContain(LAYER_FILES.host)
  expect(manifest.provenance[LAYER_FILES.host]).toBeUndefined()
  repairPackage(workspace, 'gen-01234567', { write: [{ path: LAYER_FILES.api, content: '' }] })
  manifest = JSON.parse(readFileSync(join(pkg, 'manifest.json'), 'utf8'))
  expect(manifest.documentedOnlyLayers).toEqual([LAYER_FILES.plugin])
  expect(manifest.provenance[LAYER_FILES.api]).toBeUndefined()
})

test('the generated driver gets output-specific tolerances and samples only on configured inputs', () => {
  const base = specFor('float16')
  const spec = parseSpec({
    ...base,
    input_specs: [{ ...base.input_specs[0], input_values: ['nan', '+inf', '-inf', -65504] }, base.input_specs[1]],
    output_specs: [...base.output_specs, { ...base.output_specs[0], name: 'other', dtype: 'bf16' }],
    accuracy: { absThreshold: 0 },
  })
  const { pkg } = packageFor(spec)
  const main = readFileSync(join(pkg, 'main.cpp'), 'utf8')
  expect(main).toContain('{0, 0.0009765625}, {0, 0.0078125}')
  expect(main).toContain('make_tensor(DType::F16, 32768, true, { std::numeric_limits<float>::quiet_NaN(),')
  expect(main).toContain('make_tensor(DType::F16, 32768, true);')
  const config = JSON.parse(readFileSync(join(pkg, 'config.json'), 'utf8'))
  expect(config).toMatchObject({
    accuracyComparison: 'per-element',
    params: { inputValues: [{ name: 'x', values: ['nan', '+inf', '-inf', -65504] }] },
  })
})

test('a model-owned golden.h overrides the placeholder template', () => {
  const spec = specFor('float16')
  const { workspace, opDir } = packageFor(spec)
  writeFileSync(join(opDir, 'golden.h'), '// custom reference\n')
  const pkg = buildTestPackage(workspace, 'gen-01234567', spec)
  expect(readFileSync(join(pkg, 'golden.h'), 'utf8')).toBe('// custom reference\n')
})

test('build contract templates are present and render', () => {
  const templates = buildContractTemplateDir()
  expect(templates.endsWith(`templates${sep}build-contract${sep}`)).toBe(true)
  for (const name of CONTRACT_FILES) {
    expect(readFileSync(join(templates, name), 'utf8').length).toBeGreaterThan(0)
  }
  const rendered = renderBuildContract(specFor('float16'))
  for (const name of CONTRACT_FILES) expect(rendered[name]).toBeTruthy()
})

test('state file round-trips and a missing file is empty', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'canness-st-'))
  const path = join(workspace, '.canness', 'state.json')
  expect(loadState(path).generationId).toBeNull()
  const state = { ...emptyState(), generationId: 'gen-01234567' }
  saveState(path, state)
  expect(loadState(path).generationId).toBe('gen-01234567')
})

test('contract identifies compiled layers and supports named attrs and batch golden', () => {
  const { pkg } = packageFor()
  const manifest = JSON.parse(readFileSync(join(pkg, 'manifest.json'), 'utf8'))
  expect(manifest.compiledLayers).toEqual(['op_kernel/kernel.cpp'])
  expect(manifest.documentedOnlyLayers).toEqual(['op_host/host.cpp', 'op_api/api.cpp', 'op_plugin/plugin.py'])
  const files = renderBuildContract(specFor('float32'))
  expect(files['canness_tiling.h']).toContain('template <typename CharT>')
  expect(files['canness_tiling.h']).toContain('find(const CharT* key)')
  expect(files['canness_tiling.h']).not.toContain('find(const __gm__ char*')
  expect(files['main.cpp']).toContain('canness_golden::evaluate_all(')
  expect(files['main.cpp']).toContain('canness_golden::evaluate_integer_all(')
})

test('CRLF template bytes are normalized before rendering (CAN-101)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'canness-crlf-'))
  writeFileSync(join(dir, 'build.sh'), '#!/bin/bash\r\nset -euo pipefail\r\n')
  expect(readTemplateBody('build.sh', dir)).toBe('#!/bin/bash\nset -euo pipefail\n')
  expect(normalizeEol('a\r\nb\rc\n')).toBe('a\nb\nc\n')
})

test('generated package scripts never carry CR, including the self-check (CAN-101)', () => {
  const { pkg } = packageFor()
  for (const name of ['build.sh', 'run_once.sh', '.contract-selfcheck/build.sh', '.contract-selfcheck/run_once.sh']) {
    expect(readFileSync(join(pkg, name), 'utf8')).not.toContain('\r')
  }
})

test('repairPackage drops files, writes replacements, and re-signs the package (CAN-103)', () => {
  const { workspace, pkg } = packageFor()
  const before = packageHash(pkg)
  const result = repairPackage(workspace, 'gen-01234567', {
    drop: ['.contract-selfcheck'],
    write: [{ path: 'notes/diagnostic.txt', content: 'patched\r\n' }],
  })
  expect(existsSync(join(pkg, '.contract-selfcheck'))).toBe(false)
  expect(readFileSync(join(pkg, 'notes/diagnostic.txt'), 'utf8')).toBe('patched\n')
  expect(result.packageHash).not.toBe(before)
  expect(result.packageHash).toBe(packageHash(pkg))
  const manifest = JSON.parse(readFileSync(join(pkg, 'manifest.json'), 'utf8'))
  expect(manifest.packageHash).toBe(result.packageHash)
  expect(manifest.files).not.toContain('.contract-selfcheck/build.sh')
  expect(manifest.files).toContain('notes/diagnostic.txt')
  expect(manifest.files).toContain('manifest.json')
})

test('repairPackage refuses path escapes and direct manifest edits', () => {
  const { workspace } = packageFor()
  expect(() => repairPackage(workspace, 'gen-01234567', { drop: ['../outside'] }))
    .toThrow(/must stay inside the package/)
  expect(() => repairPackage(workspace, 'gen-01234567', { write: [{ path: 'manifest.json', content: '{}' }] }))
    .toThrow(/manifest\.json is rewritten/)
  expect(() => repairPackage(workspace, 'gen-01234567', { drop: ['/etc/passwd'] }))
    .toThrow(/must be relative/)
  expect(() => repairPackage(workspace, 'gen-01234567', {}))
    .toThrow(/at least one/)
  expect(() => repairPackage(workspace, 'gen-01234567', { drop: ['missing.txt'] }))
    .toThrow(/not present in package/)
})

test('repairPackage leaves the signed package intact when a later drop is missing', () => {
  const { workspace, pkg } = packageFor()
  const beforeHash = packageHash(pkg)
  const beforeFiles = diskFiles(pkg)
  const beforeRunOnce = readFileSync(join(pkg, 'run_once.sh'), 'utf8')
  expect(() => repairPackage(workspace, 'gen-01234567', {
    drop: ['run_once.sh', 'missing.txt'],
    write: [{ path: 'notes/new.txt', content: 'new' }],
  })).toThrow(/not present in package/)
  expect(packageHash(pkg)).toBe(beforeHash)
  expect(diskFiles(pkg)).toEqual(beforeFiles)
  expect(readFileSync(join(pkg, 'run_once.sh'), 'utf8')).toBe(beforeRunOnce)
  expect(existsSync(join(pkg, 'notes/new.txt'))).toBe(false)
})

test('repairPackage keeps provenance hashes in sync with rewritten layer files', () => {
  const { workspace, pkg } = packageFor()
  const repaired = `${VALID_KERNEL}\n// repaired after packaging`
  repairPackage(workspace, 'gen-01234567', { write: [{ path: LAYER_FILES.kernel, content: repaired }] })
  const manifest = JSON.parse(readFileSync(join(pkg, 'manifest.json'), 'utf8'))
  const entry = manifest.provenance[LAYER_FILES.kernel]
  expect(entry.sha256).toBe(sha256(normalizeEol(repaired)))
  expect(entry.modifiedByRepair).toBe(true)
  expect(manifest.packageHash).toBe(packageHash(pkg))
})

test('repairPackage tracks optional layer additions and removals', () => {
  const { workspace, pkg } = packageFor()
  const generation = 'gen-01234567'
  const readManifest = () => JSON.parse(readFileSync(join(pkg, 'manifest.json'), 'utf8'))
  repairPackage(workspace, generation, { drop: ['op_api'] })
  const removed = readManifest()
  expect(removed.layers).not.toContain(LAYER_FILES.api)
  expect(removed.documentedOnlyLayers).not.toContain(LAYER_FILES.api)
  expect(removed.provenance[LAYER_FILES.api]).toBeUndefined()
  repairPackage(workspace, generation, { write: [{ path: LAYER_FILES.api, content: 'new API' }] })
  const added = readManifest()
  expect(added.documentedOnlyLayers).toContain(LAYER_FILES.api)
  expect(added.provenance[LAYER_FILES.api]).toMatchObject({
    sha256: sha256('new API'), declared: null, modifiedByRepair: true,
  })
})

test('a stale lib is a build error, not an unbound template token', () => {
  expect(staleBuildMessage({ codeSource: 'src', staleBuild: false, warnings: [] })).toBeNull()
  const message = staleBuildMessage({
    codeSource: 'lib', staleBuild: true,
    warnings: ['Plugin sources are newer than or missing from the built lib (spec.ts); run pnpm build in the plugin directory before generating packages.'],
  })
  expect(message).toContain('Plugin sources are newer than or missing from the built lib')
  expect(message).toContain('pnpm build')
  expect(message).toMatch(/predates the plugin sources/)
})
