import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync,
  statSync, writeFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { declaredTarget, normalizedDtype, resolveSoc, type FloatInputValue, type OperatorSpec, type TensorSpec } from './spec.js'
import { lineOverlap, parseProvenance, sha256, type Origin } from './provenance.js'

export const LAYER_FILES = {
  kernel: 'op_kernel/kernel.cpp',
  host: 'op_host/host.cpp',
  api: 'op_api/api.cpp',
  plugin: 'op_plugin/plugin.py',
} as const

export type LayerName = keyof typeof LAYER_FILES

/** Build contract v1 files rendered into every test package. */
export const CONTRACT_FILES = [
  'build.sh', 'run_once.sh', 'main.cpp', 'golden.h',
  'canness_tiling.h', 'canness_tiling_common.h', 'canness_tiling_host.h',
] as const

/**
 * Kernel entry the build-contract `main.cpp` launches. It is fixed because the
 * host driver is operator-independent: it knows how many tensors exist, not
 * what the operator is called.
 */
export const KERNEL_ENTRY = 'canness_kernel'

/** Verdict of {@link checkKernelEntry}. */
export type KernelEntryCheck = { ok: true } | { ok: false; reason: string }

const ENTRY_PATTERN = /\bvoid\s+([A-Za-z_]\w*)\s*\(([^()]*)\)/g

/**
 * Check that `op_kernel/kernel.cpp` defines the entry the contract launches.
 *
 * A kernel written as `void gelu(GM_ADDR x, GM_ADDR y, GM_ADDR workspace,
 * GM_ADDR tiling)` links to nothing — `main.o` calls `canness_kernel`, so the
 * link fails with an undefined symbol that says nothing about the real cause.
 * Catching it here turns that into an actionable message before the package is
 * ever uploaded.
 * @param kernelBody - the `op_kernel/kernel.cpp` text.
 * @returns whether the contract entry is present with the expected shape.
 */
export function checkKernelEntry(kernelBody: string): KernelEntryCheck {
  const definitions: Array<{ name: string; params: string }> = []
  for (const match of kernelBody.matchAll(ENTRY_PATTERN)) {
    definitions.push({ name: match[1] ?? '', params: match[2] ?? '' })
  }
  const entry = definitions.find(item => item.name === KERNEL_ENTRY)
  if (entry === undefined) {
    const names = definitions.map(item => item.name).filter(name => name.length > 0)
    const found = names.length === 0 ? 'none' : names.join(', ')
    return {
      ok: false,
      reason: `op_kernel/kernel.cpp must define "void ${KERNEL_ENTRY}(<inputs>, <outputs>, GM_ADDR tiling)"; `
        + `the build-contract main.cpp launches that exact entry, so another name (found: ${found}) fails to link`,
    }
  }
  const params = entry.params.split(',').map(part => part.trim()).filter(part => part.length > 0)
  if (params.some(part => /\bworkspace\b/.test(part))) {
    return {
      ok: false,
      reason: `void ${KERNEL_ENTRY}(...) must not take a workspace parameter; `
        + 'the build contract passes the inputs, the outputs and the tiling pointer, nothing else',
    }
  }
  const last = params[params.length - 1] ?? ''
  if (!/\btiling\b/.test(last)) {
    return {
      ok: false,
      reason: `void ${KERNEL_ENTRY}(...) must end with the tiling pointer (GM_ADDR tiling), got "${last}" instead`,
    }
  }
  return { ok: true }
}

const TEMPLATE_RELATIVE = 'templates/build-contract'
const DEFAULT_SOC_VERSION = 'Ascend910B2'
const DEFAULT_BLOCK_DIM = 16
const DEFAULT_TILE_LENGTH = 1024
const AGNOSTIC_THRESHOLD = 1e-3
const CONTRACT_SCHEMA = 'v1'

function writeRel(root: string, rel: string, body: string): void {
  const full = join(root, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, body)
}

const PROVENANCE_FILE = 'layer-origins.json'

export function writeOperator(
  workspace: string,
  generationId: string,
  files: Record<LayerName, string>,
  provenance: Partial<Record<LayerName, Origin>> = {},
): string {
  const root = join(workspace, 'operators', generationId)
  for (const key of Object.keys(LAYER_FILES) as LayerName[]) writeRel(root, LAYER_FILES[key], files[key])
  writeRel(root, PROVENANCE_FILE, JSON.stringify(provenance, null, 2))
  return root
}

function layerProvenance(workspace: string, generationId: string, root: string) {
  const metadataPath = join(root, PROVENANCE_FILE)
  const declared = existsSync(metadataPath)
    ? parseProvenance(JSON.parse(readFileSync(metadataPath, 'utf8'))) : {}
  const operators = join(workspace, 'operators')
  const previous = readdirSync(operators, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^gen-[a-f0-9]{8}$/i.test(entry.name) && entry.name !== generationId)
    .map(entry => entry.name).sort()
  const present = (Object.keys(LAYER_FILES) as LayerName[]).filter(layer => {
    const stats = statSync(join(root, LAYER_FILES[layer]), { throwIfNoEntry: false })
    return stats?.isFile() && (layer === 'kernel' || stats.size > 0)
  })
  return Object.fromEntries(present.map(layer => {
    const file = LAYER_FILES[layer]
    const body = readFileSync(join(root, file))
    const source = body.toString('utf8')
    let similarity: { source: string; sha256: string; ratio: number; exact: boolean } | null = null
    for (const id of previous) {
      const candidate = join(operators, id, file)
      if (!existsSync(candidate)) continue
      const reference = readFileSync(candidate)
      const exact = body.equals(reference)
      const ratio = exact ? 1 : lineOverlap(source, reference.toString('utf8'))
      if (ratio > (similarity?.ratio ?? 0) || exact && similarity?.exact !== true) {
        similarity = { source: `operators/${id}/${file}`, sha256: sha256(reference), ratio, exact }
      }
      if (exact) break
    }
    return [file, { sha256: sha256(body), declared: declared[layer] ?? null, similarity }]
  }))
}

function manifestLayers(files: string[], root: string) {
  const layers = Object.values(LAYER_FILES).filter(name => files.includes(name)
    && (name === LAYER_FILES.kernel || statSync(join(root, name)).size > 0))
  return {
    layers,
    compiledLayers: layers.filter(name => name === LAYER_FILES.kernel),
    documentedOnlyLayers: layers.filter(name => name !== LAYER_FILES.kernel),
  }
}

/** Resolve the template directory from `lib/` first, then the `src/` test layout. */
export function buildContractTemplateDir(): string {
  const fromLib = fileURLToPath(new URL(`../../${TEMPLATE_RELATIVE}/`, import.meta.url))
  if (existsSync(fromLib)) return fromLib
  return fileURLToPath(new URL(`../${TEMPLATE_RELATIVE}/`, import.meta.url))
}

/**
 * Absolute-error budget derived from the tensor dtype, not guessed by the
 * runner. fp16 2^-10, bf16 2^-7, fp32 2^-13; unknown dtypes keep the historical
 * 1e-3 fallback.
 */
export function maxAbsErrForDtype(dtype: string): number {
  const name = normalizedDtype(dtype)
  if (name === 'int64' || name === 'i64' || name === 'int32' || name === 'i32') return 0
  if (name === 'float16' || name === 'fp16' || name === 'half') return 2 ** -10
  if (name === 'bfloat16' || name === 'bf16') return 2 ** -7
  if (name === 'float32' || name === 'fp32' || name === 'float') return 2 ** -13
  return AGNOSTIC_THRESHOLD
}

interface CppDtype {
  cpp: string
  enumerator: string
}

function cppDtype(dtype: string): CppDtype {
  const name = normalizedDtype(dtype)
  if (name === 'float16' || name === 'fp16' || name === 'half') return { cpp: 'half', enumerator: 'DType::F16' }
  if (name === 'bfloat16' || name === 'bf16') return { cpp: 'bfloat16_t', enumerator: 'DType::BF16' }
  if (name === 'float32' || name === 'fp32' || name === 'float') return { cpp: 'float', enumerator: 'DType::F32' }
  if (name === 'int32' || name === 'i32') return { cpp: 'int32_t', enumerator: 'DType::I32' }
  if (name === 'int64' || name === 'i64') return { cpp: 'int64_t', enumerator: 'DType::I64' }
  throw new Error(`unsupported tensor dtype: ${dtype}`)
}

function cppString(value: string): string {
  const bytes = Buffer.from(value, 'utf8')
  const escaped = [...bytes].map(byte => {
    if (byte === 34) return '\\"'
    if (byte === 92) return '\\\\'
    if (byte >= 32 && byte <= 126) return String.fromCharCode(byte)
    return `\\${byte.toString(8).padStart(3, '0')}`
  }).join('')
  return `"${escaped}"`
}

/** The build contract allocates concrete buffers, including one element for a scalar. */
export function tensorElementCount(tensor: TensorSpec): number {
  let total = 1
  for (const [axis, dimension] of tensor.shape.entries()) {
    const value = Number(dimension)
    if (!/^\d+$/.test(dimension.trim()) || !Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`tensor ${JSON.stringify(tensor.name)} axis ${axis} has dimension ${JSON.stringify(dimension)}; `
        + 'provide a concrete positive integer dimension before building a test package')
    }
    total *= value
    if (!Number.isSafeInteger(total)) {
      throw new Error(`tensor ${JSON.stringify(tensor.name)} element count exceeds the safe integer range at axis ${axis}`)
    }
  }
  return total
}

function outputTolerance(tensor: TensorSpec, accuracy: OperatorSpec['accuracy']): { abs: number; rel: number } {
  const fallback = maxAbsErrForDtype(tensor.dtype)
  if (fallback === 0) return { abs: 0, rel: 0 }
  return { abs: accuracy?.absThreshold ?? fallback, rel: accuracy?.relThreshold ?? fallback }
}

function cppNumber(value: number): string {
  if (Object.is(value, -0)) return '-0.0'
  return Math.abs(value) > Number.MAX_SAFE_INTEGER ? value.toExponential() : String(value)
}

function cppFloatSample(value: FloatInputValue): string {
  if (value === 'nan') return 'std::numeric_limits<float>::quiet_NaN()'
  if (value === '+inf') return 'std::numeric_limits<float>::infinity()'
  if (value === '-inf') return '-std::numeric_limits<float>::infinity()'
  return `static_cast<float>(${cppNumber(value)})`
}

function inputSetup(tensor: TensorSpec, index: number): string {
  const size = tensorElementCount(tensor)
  const values = tensor.input_values ?? []
  if (values.length > size) throw new Error(`input_specs.${index}.input_values exceeds the tensor element count`)
  const samples = values.length ? `, { ${values.map(cppFloatSample).join(', ')} }` : ''
  return `Tensor in${index} = make_tensor(${cppDtype(tensor.dtype).enumerator}, ${size}, true${samples});`
}

export function launchGeometry(spec: OperatorSpec) {
  const totalElements = tensorElementCount(spec.input_specs[0] ?? spec.output_specs[0]!)
  const blockDim = spec.launch?.block_dim ?? DEFAULT_BLOCK_DIM
  return {
    totalElements,
    blockDim,
    blockLength: Math.ceil(totalElements / blockDim),
    tileSize: spec.launch?.tile_length ?? Math.min(DEFAULT_TILE_LENGTH, totalElements),
    workspaceBytes: spec.launch?.workspace_bytes ?? 0,
  }
}

function safeCommentName(value: string): string {
  return value.replace(/[^\w .-]/g, '_')
}

function socVersion(spec: OperatorSpec): string {
  const target = declaredTarget(spec.target_platform)
  if (!target) {
    const legacy = spec.target_platform.soc_version
    return typeof legacy === 'string' && /^[A-Za-z0-9._-]+$/.test(legacy) ? legacy : DEFAULT_SOC_VERSION
  }
  if (target.soc === 'ascend910b') return DEFAULT_SOC_VERSION
  if (target.soc === 'ascend910_93') return 'Ascend910_93'
  if (target.soc === 'ascend950') return 'Ascend950'
  return target.soc
}

function renderTemplate(body: string, values: Record<string, string>): string {
  return body.replace(/\{\{([A-Z0-9_]+)\}\}/g, (match, key: string) => {
    if (!(key in values)) throw new Error(`build contract template uses unknown placeholder ${match}`)
    return values[key]
  })
}

/**
 * Normalize every line ending to LF.
 *
 * Remote build scripts run under bash, where a CRLF checkout leaves `\r` on
 * variable and option names (`set: pipefail\r: invalid option name`). Template
 * bodies and submission sources therefore share one normalizer instead of each
 * render path applying its own.
 */
export function normalizeEol(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

/**
 * Read one build-contract template with LF line endings.
 *
 * Exposed with an explicit directory so a test can point it at a fixture whose
 * bytes are deliberately CRLF; the default is the shipped template directory.
 */
export function readTemplateBody(name: string, dir: string = buildContractTemplateDir()): string {
  return normalizeEol(readFileSync(join(dir, name), 'utf8'))
}

function templateBody(name: string): string {
  return readTemplateBody(name)
}

/** Recursively list regular files, POSIX-style and sorted. */
function listFiles(root: string): string[] {
  const files: string[] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      const stats = statSync(full)
      if (stats.isDirectory()) {
        walk(full)
        continue
      }
      if (stats.isFile()) files.push(relative(root, full).split(sep).join('/'))
    }
  }
  walk(root)
  return files.sort()
}

function hashFiles(root: string, files: string[]): string {
  const hash = createHash('sha256')
  for (const name of files) {
    hash.update(name).update('\0').update(readFileSync(join(root, name))).update('\0')
  }
  return `sha256:${hash.digest('hex')}`
}

/** Record the files that actually generated this package, not a guessed tag. */
export function contractFingerprint(runtimeModuleUrl: string = import.meta.url): {
  schemaVersion: string; templatesMtime: string; libHash: string; pluginVersion: string
  templatesHash: string; codeSource: 'src' | 'lib'; staleBuild: boolean; warnings: string[]
} {
  // Fingerprint the code tree this module actually executes from. A source test
  // checkout can contain an unrelated old lib; a shipped lib may have no src.
  const runtimeFile = fileURLToPath(runtimeModuleUrl)
  const root = dirname(runtimeFile)
  const pluginRoot = dirname(root)
  const codeSource = runtimeFile.endsWith('.ts') ? 'src' : 'lib'
  const templates = join(pluginRoot, TEMPLATE_RELATIVE)
  const templateFiles = listFiles(templates)
  const newest = Math.max(0, ...templateFiles.map(name => statSync(join(templates, name)).mtimeMs))
  const files = listFiles(root).filter(name => name.endsWith(codeSource === 'lib' ? '.js' : '.ts'))
  const sourceDir = join(pluginRoot, 'src')
  const staleSources = codeSource === 'lib' && existsSync(sourceDir)
    ? listFiles(sourceDir).filter(name => name.endsWith('.ts') && !name.endsWith('.d.ts') && !name.startsWith('client/'))
      .filter(name => {
        const built = join(root, name.replace(/\.ts$/, '.js'))
        return !existsSync(built) || statSync(join(sourceDir, name)).mtimeMs > statSync(built).mtimeMs
      }) : []
  const warnings = staleSources.length
    ? [`Plugin sources are newer than or missing from the built lib (${staleSources.join(', ')}); run pnpm build in the plugin directory before generating packages.`] : []
  const packageMeta = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8')) as { version?: string }
  return {
    schemaVersion: CONTRACT_SCHEMA,
    templatesMtime: new Date(newest).toISOString(),
    templatesHash: hashFiles(templates, templateFiles),
    libHash: hashFiles(root, files),
    codeSource,
    staleBuild: staleSources.length > 0,
    warnings,
    pluginVersion: packageMeta.version ?? 'unknown',
  }
}

/**
 * A stale lib silently runs old code against new templates: exports then fail
 * deep inside template rendering (`unbound CANNNBench template token ...`) and
 * evaluations measure a different build than the one that was reviewed.
 * Report it as a build error instead, before anything is produced.
 */
export function staleBuildMessage(fingerprint: {
  codeSource: 'src' | 'lib'; staleBuild: boolean; warnings: string[]
}): string | null {
  if (!fingerprint.staleBuild) return null
  return `${fingerprint.warnings.join(' ')} Refusing to run: the executing ${fingerprint.codeSource} predates the plugin sources.`
}

/** Throws when the code that is running was not built from the current sources. */
export function requireFreshBuild(runtimeModuleUrl: string = import.meta.url): void {
  const message = staleBuildMessage(contractFingerprint(runtimeModuleUrl))
  if (message !== null) throw new Error(message)
}

function writeContractSelfCheck(dest: string, spec: OperatorSpec): void {
  const probe: OperatorSpec = {
    operator_name: 'CANNESSContractSelfCheck', operator_type: 'identity',
    input_specs: [{ name: 'x', shape: ['16'], dtype: 'float16' }],
    output_specs: [{ name: 'y', shape: ['16'], dtype: 'float16' }],
    target_platform: spec.target_platform,
    performance_target: { metric: 'kernel_time', target_us: 1000 },
    tiling_hints: null,
    attrs: { pattern: 'identity', scale: 1, enabled: true },
  }
  const root = join(dest, '.contract-selfcheck')
  mkdirSync(join(root, 'op_kernel'), { recursive: true })
  const kernel = [
    '#include "kernel_operator.h"',
    'KERNEL_TASK_TYPE_DEFAULT(KERNEL_TYPE_AIV_ONLY);',
    'extern "C" __global__ __aicore__ void canness_kernel(GM_ADDR in0, GM_ADDR out0, GM_ADDR tiling) {',
    '  GET_TILING_DATA(t, tiling);',
    '  CannessAttrs attrs(tiling, t.workspaceSize);',
    '  const auto pattern = attrs.find("pattern");',
    '  const auto scale = attrs.find("scale");',
    '  const auto enabled = attrs.find("enabled");',
    "  if (pattern.type != GoldenAttrType::String || attrs.text(pattern)[0] != 'i' ||",
    '      scale.type != GoldenAttrType::Number || scale.number != 1.0f ||',
    '      enabled.type != GoldenAttrType::Boolean || !enabled.boolean) return;',
    '  AscendC::GlobalTensor<half> x, y;',
    '  x.SetGlobalBuffer((__gm__ half*)in0, 16);',
    '  y.SetGlobalBuffer((__gm__ half*)out0, 16);',
    '  AscendC::TPipe pipe;',
    '  AscendC::TBuf<AscendC::TPosition::VECCALC> scratch;',
    '  pipe.InitBuffer(scratch, 32);',
    '  AscendC::LocalTensor<half> local = scratch.Get<half>();',
    '  AscendC::DataCopy(local, x, 16);',
    '  AscendC::DataCopy(y, local, 16);',
    '}',
  ].join('\n')
  writeFileSync(join(root, 'op_kernel/kernel.cpp'), kernel)
  for (const [name, body] of Object.entries(renderBuildContract(probe))) writeFileSync(join(root, name), body)
}

/** Stable package identity across file enumeration order and line endings. */
export function packageHash(root: string): string {
  const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')) as Record<string, unknown>
  const { packageHash: _stored, ...metadata } = manifest
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical)
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonical(item)]))
    }
    return value
  }
  const files = listFiles(root).filter(name => name !== 'manifest.json')
  const content = files.map(name => [name, readFileSync(join(root, name), 'utf8').replace(/\r\n?/g, '\n')])
  return createHash('sha256').update(JSON.stringify(canonical({ metadata, content }))).digest('hex')
}

/**
 * Render the operator-independent build contract for one spec.
 *
 * `main.cpp` is generated per spec because tensor count and dtype are known
 * here; `build.sh`, `run_once.sh`, `golden.h` and the tiling shim only take
 * scalar substitutions.
 */
export function renderBuildContract(spec: OperatorSpec, goldenOverride?: string): Record<string, string> {
  const inputs = spec.input_specs
  const outputs = spec.output_specs
  const firstInput = inputs[0]!
  const firstOutput = outputs[0]!
  for (const tensor of inputs) cppDtype(tensor.dtype)
  const integerOutputs = outputs.map(tensor => {
    const { enumerator } = cppDtype(tensor.dtype)
    return enumerator === 'DType::I32' || enumerator === 'DType::I64'
  })
  if (spec.accuracyMode === 'index-check' && integerOutputs.includes(false)) {
    throw new Error('accuracyMode index-check requires integer output tensors')
  }
  const { totalElements, blockDim, blockLength, tileSize, workspaceBytes } = launchGeometry(spec)
  const tolerances = outputs.map(tensor => outputTolerance(tensor, spec.accuracy))
  const operatorName = safeCommentName(spec.operator_name)
  const operatorString = cppString(spec.operator_name)
  const attrs = Object.entries(spec.attrs ?? {})
  for (const [name, rule] of Object.entries(spec.attrs_derived ?? {})) {
    const base = spec.attrs?.[rule.source]
    if (typeof base !== 'number') throw new Error(`derived attr ${name} requires a numeric source`)
    attrs.push([name, base > 0 ? Math.log(base) : 1])
  }
  const attrRows = attrs.map(([name, value]) => {
    const key = cppString(name)
    const nameLength = Buffer.byteLength(name)
    if (typeof value === 'string') return `{${key}, GoldenAttrType::String, 0.0, false, ${cppString(value)}, ${nameLength}, ${Buffer.byteLength(value)}}`
    if (typeof value === 'boolean') return `{${key}, GoldenAttrType::Boolean, 0.0, ${value}, nullptr, ${nameLength}, 0}`
    return `{${key}, GoldenAttrType::Number, ${cppNumber(value)}, false, nullptr, ${nameLength}, 0}`
  })
  const attrDim = spec.attrs?.dim
  const attrKeepdim = spec.attrs?.keepdim
  if (attrDim !== undefined && (typeof attrDim !== 'number' || !Number.isSafeInteger(attrDim))) {
    throw new Error('attrs.dim must be a safe integer for GoldenCtx')
  }
  if (attrKeepdim !== undefined && !(typeof attrKeepdim === 'boolean' || attrKeepdim === 0 || attrKeepdim === 1)) {
    throw new Error('attrs.keepdim must be boolean or 0/1 for GoldenCtx')
  }
  const shape = firstInput.shape.map(Number)

  const tensorSetup = [
    ...inputs.map(inputSetup),
    ...outputs.map((tensor, index) => `Tensor out${index} = make_tensor(${cppDtype(tensor.dtype).enumerator}, ${tensorElementCount(tensor)}, false);`),
  ].join('\n    ')
  const inputList = `{ ${inputs.map((_tensor, index) => `&in${index}`).join(', ')} }`
  const outputList = `{ ${outputs.map((_tensor, index) => `&out${index}`).join(', ')} }`
  const kernelArgsDecl = [
    ...inputs.map((_tensor, index) => `CANNESS_GM_ADDR in${index}`),
    ...outputs.map((_tensor, index) => `CANNESS_GM_ADDR out${index}`),
    'CANNESS_GM_ADDR tiling',
  ].join(', ')
  // C-style casts, not static_cast: `GM_ADDR` expands to `__gm__ uint8_t*`, an
  // address space, and clang rejects `static_cast<void*, __gm__ uint8_t*>` with
  // "casts away qualifiers". The knowledge base already documents this pitfall
  // (AscendC_Compile_Run §5.5) but the generated main.cpp kept the other spelling.
  const kernelArgsCall = [
    ...inputs.map((_tensor, index) => `(CANNESS_GM_ADDR)in${index}.device`),
    ...outputs.map((_tensor, index) => `(CANNESS_GM_ADDR)out${index}.device`),
    '(CANNESS_GM_ADDR)tiling_device',
  ].join(', ')

  const targetSoc = socVersion(spec)
  const values: Record<string, string> = {
    SOC_VERSION: targetSoc,
    NPU_ARCH: resolveSoc(targetSoc)?.npuArch ?? '',
    DTYPE_X: cppDtype(firstInput.dtype).cpp,
    DTYPE_Y: cppDtype(firstOutput.dtype).cpp,
    OPERATOR_NAME: operatorName,
    OPERATOR_STRING: operatorString,
    INPUT_COUNT: String(inputs.length),
    OUTPUT_COUNT: String(outputs.length),
    TOTAL_ELEMENTS: String(totalElements),
    BLOCK_DIM: String(blockDim),
    BLOCK_LENGTH: String(blockLength),
    TILE_LENGTH: String(tileSize),
    OUTPUT_TOLERANCES: tolerances.map(({ abs, rel }) => `{${cppNumber(abs)}, ${cppNumber(rel)}}`).join(', '),
    ACCURACY_MODE: spec.accuracyMode === 'index-check' ? '1' : '0',
    INTEGER_OUTPUT: integerOutputs.includes(true) ? '1' : '0',
    FLOAT_OUTPUT: integerOutputs.includes(false) ? '1' : '0',
    SHAPE_VALUES: shape.length ? shape.join(', ') : '0',
    SHAPE_RANK: String(shape.length),
    ATTR_ROWS: attrRows.length ? attrRows.join(',\n    ') : '{nullptr, GoldenAttrType::Number, 0.0, false, nullptr}',
    ATTR_COUNT: String(attrs.length),
    ATTR_DIM: attrDim === undefined ? '0' : String(attrDim),
    ATTR_KEEPDIM: attrKeepdim === true || attrKeepdim === 1 ? '1' : '0',
    INPUT_DTYPE_NAMES: inputs.map(tensor => cppString(tensor.dtype)).join(', '),
    WORKSPACE_BYTES: String(workspaceBytes),
    TENSOR_SETUP: tensorSetup,
    INPUT_LIST: inputList,
    OUTPUT_LIST: outputList,
    KERNEL_ARGS_DECL: kernelArgsDecl,
    KERNEL_ARGS_CALL: kernelArgsCall,
  }

  const rendered: Record<string, string> = {
    'build.sh': renderTemplate(templateBody('build.sh'), values),
    'run_once.sh': renderTemplate(templateBody('run_once.sh'), values),
    'main.cpp': renderTemplate(templateBody('main.cpp'), values),
    'golden.h': goldenOverride ?? renderTemplate(templateBody('golden.h'), values),
    'canness_tiling.h': renderTemplate(templateBody('canness_tiling.h'), values),
    'canness_tiling_common.h': renderTemplate(templateBody('canness_tiling_common.h'), values),
    'canness_tiling_host.h': renderTemplate(templateBody('canness_tiling_host.h'), values),
  }
  // Defence in depth: normalizing at read time already removes CR, but a script
  // that carries one to the target breaks the whole package before the user's
  // kernel is ever compiled. Refuse to write such a package.
  for (const [name, body] of Object.entries(rendered)) {
    if (name.endsWith('.sh') && body.includes('\r')) {
      throw new Error(`rendered ${name} contains CR; build contract scripts must use LF line endings`)
    }
  }
  return rendered
}

export function buildTestPackage(workspace: string, generationId: string, spec: OperatorSpec): string {
  const src = join(workspace, 'operators', generationId)
  const dest = join(workspace, 'packages', generationId)
  // Check the kernel entry before touching the package: a mismatched name only
  // fails later as an undefined symbol at link time, which reads like a
  // toolchain problem instead of a contract problem.
  const entry = checkKernelEntry(readFileSync(join(src, 'op_kernel/kernel.cpp'), 'utf8'))
  if (!entry.ok) throw new Error(entry.reason)
  // Validate and render before replacing an existing generated package. An
  // unsupported dtype or malformed template must leave the last good package.
  const goldenPath = join(src, 'golden.h')
  const goldenOverride = existsSync(goldenPath) ? readFileSync(goldenPath, 'utf8') : undefined
  const rendered = renderBuildContract(spec, goldenOverride)
  const contract = contractFingerprint()
  const provenance = layerProvenance(workspace, generationId, src)
  rmSync(dest, { recursive: true, force: true })
  mkdirSync(dest, { recursive: true })
  cpSync(src, dest, { recursive: true })
  rmSync(join(dest, PROVENANCE_FILE), { force: true })

  // write_package_file('golden.h', ...) writes the operator copy; it is the
  // model's only extension point and wins over the placeholder template.
  for (const [name, body] of Object.entries(rendered)) {
    writeFileSync(join(dest, name), body)
  }
  writeContractSelfCheck(dest, spec)

  const tolerances = spec.output_specs.map(tensor => outputTolerance(tensor, spec.accuracy))
  const inputValues = spec.input_specs.flatMap(tensor => tensor.input_values?.length
    ? [{ name: tensor.name, values: tensor.input_values }]
    : [])
  const { totalElements, blockDim, blockLength, tileSize, workspaceBytes } = launchGeometry(spec)
  const config = {
    maxAbsErr: tolerances[0]!.abs,
    accuracyComparison: 'per-element',
    dtype: spec.output_specs[0]?.dtype ?? spec.input_specs[0]!.dtype,
    socVersion: socVersion(spec),
    targetPlatform: spec.target_platform,
    blockDim,
    tileSize,
    launch: { block_dim: blockDim, tile_length: tileSize, workspace_bytes: workspaceBytes },
    ...(spec.launch ? { requestedLaunch: spec.launch } : {}),
    params: {
      blockDim,
      tileSize,
      blockLength,
      totalElements,
      accuracy: spec.output_specs.map((tensor, index) => ({
        name: tensor.name,
        absThreshold: tolerances[index]!.abs,
        relThreshold: tolerances[index]!.rel,
      })),
      ...(inputValues.length ? { inputValues } : {}),
    },
  }
  writeFileSync(join(dest, 'config.json'), JSON.stringify(config, null, 2))

  const files = [...listFiles(dest), 'manifest.json'].sort()
  const manifest = {
    generationId,
    operatorName: spec.operator_name,
    performanceTargetUs: spec.performance_target.target_us,
    tensorSpecs: { inputs: spec.input_specs, outputs: spec.output_specs },
    attrs: spec.attrs ?? {},
    attrsDerived: spec.attrs_derived ?? {},
    accuracyMode: spec.accuracyMode ?? 'elementwise',
    chip: spec.target_platform.chip,
    targetPlatform: spec.target_platform,
    buildContract: 'v1',
    buildScript: { defaultSha256: sha256(rendered['build.sh']!) },
    contract,
    ...manifestLayers(files, dest),
    provenance,
    files,
  }
  writeFileSync(join(dest, 'manifest.json'), JSON.stringify(manifest, null, 2))
  writeFileSync(join(dest, 'manifest.json'), JSON.stringify({ ...manifest, packageHash: packageHash(dest) }, null, 2))
  return dest
}

/** A supported post-build edit: remove files and/or replace text files. */
export interface PackageRepair {
  drop?: string[]
  write?: Array<{ path: string; content: string }>
}

export interface PackageRepairResult {
  packageDir: string
  packageHash: string
  dropped: string[]
  written: string[]
}

function assertNotSymlink(path: string, label: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error(`package path traverses a symlink: ${label}`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/** Resolve a package-relative path, refusing absolute paths, `..`, and symlinks. */
function packageRelativePath(root: string, value: string): string {
  const normalized = value.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  if (normalized === '') throw new Error('package path must not be empty')
  if (/^(?:\/|[A-Za-z]:)/.test(normalized)) throw new Error(`package path must be relative: ${value}`)
  // Windows paths are case-insensitive: "MANIFEST.JSON" would overwrite the
  // signed manifest without going through the re-signing path.
  if (normalized.toLowerCase() === 'manifest.json') {
    throw new Error('manifest.json is rewritten by repair_package and cannot be patched directly')
  }
  const parts = normalized.split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..')) {
    throw new Error(`package path must stay inside the package: ${value}`)
  }
  const base = resolve(root)
  let current = base
  for (const part of parts) {
    current = join(current, part)
    if (current !== base && !current.startsWith(base + sep)) {
      throw new Error(`package path must stay inside the package: ${value}`)
    }
    assertNotSymlink(current, value)
  }
  return current
}

/**
 * Apply a supported edit to an already-built package and re-sign it.
 *
 * `build_test_package` deletes and rewrites `packages/<generationId>`, so a
 * plain file edit afterwards changes the content hash and evaluation refuses
 * the package. This repairs a staged copy, refreshes `manifest.files`, recomputes
 * `manifest.packageHash` with the same algorithm used by `build_test_package`,
 * and only then swaps the result into place (CAN-103). A failed drop or write
 * therefore leaves the original signed package untouched. Callers are
 * responsible for refreshing any cached state hash; the generator tool does that.
 */
export function repairPackage(workspace: string, generationId: string, repair: PackageRepair): PackageRepairResult {
  const dest = join(workspace, 'packages', generationId)
  const manifestPath = join(dest, 'manifest.json')
  if (!existsSync(manifestPath)) {
    throw new Error(`no built package for ${generationId}; run build_test_package first`)
  }
  const drop = repair.drop ?? []
  const write = repair.write ?? []
  if (drop.length === 0 && write.length === 0) {
    throw new Error('repair_package requires at least one drop or write entry')
  }

  // Validate every path and every drop target against the signed package
  // before any mutation, so an invalid later entry cannot follow a valid one.
  for (const value of drop) {
    const target = packageRelativePath(dest, value)
    if (!existsSync(target)) throw new Error(`cannot drop ${value}: not present in package ${generationId}`)
  }
  for (const entry of write) packageRelativePath(dest, entry.path)

  const parent = dirname(dest)
  const stagingRoot = mkdtempSync(join(parent, `.${generationId}-repair-`))
  const staging = join(stagingRoot, 'package')
  try {
    cpSync(dest, staging, { recursive: true })
    const dropped: string[] = []
    for (const value of drop) {
      rmSync(packageRelativePath(staging, value), { recursive: true, force: true })
      dropped.push(value)
    }
    const written: string[] = []
    const writtenLayerKeys = new Set<string>()
    const layerKey = (name: string) => process.platform === 'win32' ? name.toLowerCase() : name
    for (const entry of write) {
      const target = packageRelativePath(staging, entry.path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, normalizeEol(entry.content))
      written.push(entry.path)
      writtenLayerKeys.add(layerKey(relative(staging, target).split(sep).join('/')))
    }

    const stagingManifestPath = join(staging, 'manifest.json')
    const files = [...listFiles(staging).filter(name => name !== 'manifest.json'), 'manifest.json'].sort()
    const manifest = JSON.parse(readFileSync(stagingManifestPath, 'utf8')) as Record<string, unknown>
    // A rewritten layer file no longer matches the hash recorded when the
    // package was assembled. Keep the declared/similarity history but point the
    // digest at the bytes actually shipped, so exported provenance.json layers
    // and files agree.
    const layerFiles = manifestLayers(files, staging)
    const existing = manifest.provenance
    const provenance = existing !== null && typeof existing === 'object' && !Array.isArray(existing)
      ? existing as Record<string, unknown> : {}
    for (const name of Object.values(LAYER_FILES)) {
      if (!layerFiles.layers.includes(name)) {
        delete provenance[name]
      } else if (writtenLayerKeys.has(layerKey(name))) {
        const entry = provenance[name]
        provenance[name] = {
          declared: null, similarity: null,
          ...(entry !== null && typeof entry === 'object' && !Array.isArray(entry) ? entry : {}),
          sha256: sha256(readFileSync(join(staging, name))), modifiedByRepair: true,
        }
      }
    }
    const { packageHash: _stale, ...rest } = manifest
    const updated = { ...rest, ...layerFiles, provenance, files }
    writeFileSync(stagingManifestPath, JSON.stringify(updated, null, 2))
    const hash = packageHash(staging)
    writeFileSync(stagingManifestPath, JSON.stringify({ ...updated, packageHash: hash }, null, 2))

    const backup = join(parent, `.${generationId}-repair-backup-${process.pid}-${Date.now()}`)
    renameSync(dest, backup)
    try {
      renameSync(staging, dest)
    } catch (error) {
      renameSync(backup, dest)
      throw error
    }
    rmSync(backup, { recursive: true, force: true })
    return { packageDir: dest, packageHash: hash, dropped, written }
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true })
  }
}
