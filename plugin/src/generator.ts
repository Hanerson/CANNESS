import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { carrySources, hasKernelSource, sameSourceContract, writePartialOperator } from './generator-sources.js'
import { newGenerationId } from './ids.js'
import { buildTestPackage, checkKernelEntry, contractFingerprint, KERNEL_ENTRY, LAYER_FILES, packageHash, repairPackage } from './package-files.js'
import { parseProvenance, verifyOrigin } from './provenance.js'
import { emptyState, stopReason } from './policy.js'
import { compareTargetPlatform, parseSpec } from './spec.js'
import { loadState, saveState, writeStateJson } from './state-file.js'
import { workflow, checkWorkflow, recordExport } from './workflow.js'
import { dispatch, type Route } from './workflow-roles.js'
import { assertTaskOwnership, claimTaskOwnership, completeTask, inspectTaskOwnership, taskSessionId, takeoverTask } from './task-ownership.js'
import { clearPendingTargetReview, setPendingTargetReview } from './target-review.js'
import { automaticExportCompatibility, exportSubmission } from './submission.js'
import { effectiveDevice } from './device.js'
import { resolveWorkspace, statePath, targetApprovalServiceName, type TargetApprovalSnapshot } from './workspace.js'
import { acquireWorkspace } from './workspace-lock.js'

export const name = 'canness-generator'
export const inject = ['tools']

export interface Config extends Route { workspace?: string }

export const Config: z<Config> = z.object({
  workspace: z.string().default(''),
  roleProvider: z.string().default(''),
  roleModel: z.string().default(''),
  verifierModel: z.string().default(''),
})

function render(value: unknown): [{ type: 'text'; text: string }] {
  return [{ type: 'text', text: JSON.stringify(value) }]
}

export function apply(ctx: Context, config: Config): void {
  ctx.tools.register(defineTool({
    name: 'submit_spec',
    description: [
      'Validate an operator spec and start a new generation.',
      'Resubmitting for the same operator keeps the iteration budget: counters, the best time, and the',
      'stall window carry over, so a new generation is a new artifact rather than a fresh allowance.',
      'Pass reset: true to start the budget over deliberately. Compatible source layers, golden.h and provenance carry forward independently of budget reset.',
      'needsLayers indicates whether the generation still needs its kernel source for the default build.',
      'A target_us larger than the previous spec\'s is recorded and reported as a relaxed target.',
      'Declare 910B, A3 (ascend910_93), or 950 hardware in target_platform. Pass detected_soc from remote preflight to compare it with the declaration.',
      'On a mismatch or a portable declaration, show the user the comparison and approvalId. The user saves this ID as Target approval in CANNESS settings before the agent resubmits with confirm_target.',
    ].join(' '),
    parameters: {
      spec: { type: 'json', required: true, description: 'Operator spec JSON from design doc 02 section 3.1' },
      reset: { type: 'boolean', description: 'Restart the iteration budget instead of carrying it over.' },
      detected_soc: { type: 'string', description: 'Detected SoC returned by remote preflight, used only as a suggestion.' },
      confirm_target: { type: 'boolean', description: 'Retry a previously reviewed target after the user has saved its approval ID in CANNESS settings.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          generationId: { type: 'string' },
          workspace: { type: 'string' },
          operator_name: { type: 'string' },
          carriedOver: { type: 'boolean' },
          carriedLayers: { type: 'boolean' },
          needsLayers: { type: 'boolean' },
          exportable: { type: 'boolean' },
          exportReason: { type: 'string' },
          relaxedTargetFromUs: { oneOf: [{ type: 'number' }, { type: 'null' }] },
          requiresConfirmation: { type: 'boolean' },
          approvalId: { type: 'string' },
          declared: { type: 'json' },
          detected: { type: 'json' },
          detectedSoc: { type: 'json' },
          ok: { type: 'boolean' },
          hint: { type: 'string' },
        },
      },
      render: (_args, value) => render(value),
    },
    async execute(args, exec) {
      const workspace = resolveWorkspace(config.workspace, exec)
      const release = acquireWorkspace(workspace)
      try {
      const path = statePath(workspace)
      // submit_spec is the only write allowed against a completed task: it archives
      // that history by starting a fresh generation owned by the caller.
      const prior = assertTaskOwnership(path, 'submit_spec', exec, true)
      const priorCompleted = prior.taskStatus === 'completed'
      const spec = parseSpec(args.spec)
      const previousPlatform = prior.spec?.operator_name === spec.operator_name ? prior.spec.target_platform : undefined
      const { confirmation, ...previousDeclaration } = previousPlatform ?? {}
      const sameDeclaration = isDeepStrictEqual(previousDeclaration, spec.target_platform)
      const approvalSnapshot = ctx.get?.(targetApprovalServiceName(config.workspace)) as (() => TargetApprovalSnapshot) | undefined
      const settings = approvalSnapshot?.()
      const approvalScope = [workspace, taskSessionId(exec), settings?.endpoint, spec.operator_name, spec.target_platform]
      const scopeHash = createHash('sha256').update(JSON.stringify(approvalScope)).digest('hex')
      const reviewPath = join(dirname(path), 'target-review', `${scopeHash}.json`)
      const review = existsSync(reviewPath) ? JSON.parse(readFileSync(reviewPath, 'utf8')) as { detectedSoc?: string | null } : null
      // A previously observed mismatch remains pending when the caller omits the
      // probe or supplies a matching model-reported suggestion in a retry.
      const newMismatch = args.detected_soc !== undefined
        && compareTargetPlatform(spec.target_platform, args.detected_soc).requiresConfirmation
      const detectedSoc = newMismatch ? args.detected_soc
        : review?.detectedSoc ?? args.detected_soc ?? (sameDeclaration ? confirmation?.detectedSoc ?? undefined : undefined)
      const target = compareTargetPlatform(spec.target_platform, detectedSoc)
      if (!target.declared && spec.target_platform.mode !== 'portable') throw new Error(`Declare target_platform hardware. ${target.hint}`)
      if (target.requiresConfirmation) {
        const approvalInput = [scopeHash, target.detected?.soc ?? target.detectedSoc]
        const approvalId = 'canness-' + createHash('sha256').update(JSON.stringify(approvalInput)).digest('hex').slice(0, 24)
        const carriedApproval = sameDeclaration && confirmation?.confirmed === true && confirmation.approvalId === approvalId
        if (settings?.approval !== approvalId || (!carriedApproval && args.confirm_target !== true)) {
          writeStateJson(reviewPath, { detectedSoc: target.detectedSoc })
          setPendingTargetReview(settings?.endpoint, {
            approvalId, operator: spec.operator_name, declared: target.declared, detected: target.detected, detectedSoc: target.detectedSoc,
          })
          return { ...target, approvalId, hint: `${target.hint} Refresh the comparison in Settings → CANNESS → Target approval, or enter this ID there, then save before retrying.` }
        }
        writeStateJson(reviewPath, { detectedSoc: target.detectedSoc })
        clearPendingTargetReview(settings?.endpoint, approvalId)
        spec.target_platform.confirmation = { confirmed: true, detectedSoc: target.detectedSoc, approvalId }
      } else if (detectedSoc !== undefined) {
        spec.target_platform.confirmation = { confirmed: false, detectedSoc: target.detectedSoc }
      }
      const generationId = newGenerationId(randomUUID())
      // The budget is per operator, not per generation id: resubmitting the same
      // operator must not hand the loop a fresh allowance, or the stop
      // conditions can never be reached (see issue 016).
      const carriedOver = !priorCompleted && args.reset !== true
        && prior.generationId !== null
        && prior.spec !== null
        && prior.spec.operator_name === spec.operator_name
      const equivalent = carriedOver && prior.spec !== null && sameSourceContract(prior.spec, spec)
        && prior.spec.performance_target.target_us === spec.performance_target.target_us
        && prior.spec.performance_target.metric === spec.performance_target.metric
      const observedStop = equivalent ? stopReason(prior, {
        maxIterations: Number.MAX_SAFE_INTEGER,
        maxCompileRetries: Number.MAX_SAFE_INTEGER,
        negativeStreakLimit: Number.MAX_SAFE_INTEGER,
        convergenceThreshold: 0.05,
      }) : null
      const heldStop = !equivalent ? null
        : observedStop === 'targetMet' || observedStop === 'stalled' || observedStop === 'converged' ? observedStop
          : prior.heldStop ?? null
      const confirmedSoc = spec.target_platform.confirmation?.detectedSoc
      const evaluationBinding = settings ? {
        endpoint: settings.endpoint,
        device: effectiveDevice(settings.device),
        hostFingerprint: settings.hostFingerprint ?? '',
        soc: typeof confirmedSoc === 'string' ? confirmedSoc : '',
      } : carriedOver ? prior.evaluationBinding ?? null : null
      const carriedLayers = prior.generationId !== null && prior.spec !== null
        && sameSourceContract(prior.spec, spec)
        ? carrySources(workspace, prior.generationId, generationId) : false
      const needsLayers = !hasKernelSource(workspace, generationId)
      const priorTarget = prior.spec?.performance_target.target_us
      const relaxedTargetFromUs = carriedOver && priorTarget !== undefined
        && spec.performance_target.target_us > priorTarget
        ? priorTarget
        : null
      saveState(path, {
        ...emptyState(),
        ...carriedOver
          ? {
              validIterations: prior.validIterations,
              compileRetries: prior.compileRetries,
              timeouts: prior.timeouts,
              infrastructureStreak: prior.infrastructureStreak ?? 0,
              transportStreak: prior.transportStreak ?? 0,
              negativeStreak: prior.negativeStreak,
              bestKernelTimeUs: prior.bestKernelTimeUs,
              previousPassKernelTimeUs: prior.previousPassKernelTimeUs,
              lastPassKernelTimeUs: prior.lastPassKernelTimeUs,
              recentKernelTimeUs: prior.recentKernelTimeUs ?? [],
              forcedRunsAfterStop: prior.forcedRunsAfterStop ?? 0,
              comparisonBasis: prior.comparisonBasis,
              // A new generation stays owned by the session that started the
              // task; nothing is owed until it is evaluated.
              ownerSessionId: prior.ownerSessionId ?? null,
              ownershipHistory: prior.ownershipHistory ?? [],
              stateRevision: prior.stateRevision ?? 0,
            }
          : {},
        ownerSessionId: priorCompleted ? taskSessionId(exec) : prior.ownerSessionId ?? taskSessionId(exec),
        budgetWindowStartedAt: carriedOver ? prior.budgetWindowStartedAt ?? new Date().toISOString() : new Date().toISOString(),
        lastBlocked: priorCompleted ? null : prior.lastBlocked ?? null,
        generationId,
        spec,
        requireSubmission: !priorCompleted && prior.spec?.operator_name === spec.operator_name && prior.requireSubmission === true,
        targetRelaxedUs: relaxedTargetFromUs,
        heldStop,
        evaluationBinding,
        // A fresh generation owes nothing until it has been evaluated, and it
        // keeps the owner recorded above so the loop still knows whose task it
        // is — otherwise a resubmission would silently orphan the task and the
        // loop would fall silent for the session that owns it.
        pendingSteer: false,
        steerDelivery: 'owed',
        steerReservationId: null,
      })
      return {
        generationId,
        workspace,
        operator_name: spec.operator_name,
        carriedOver,
        carriedLayers,
        needsLayers,
        ...automaticExportCompatibility(spec),
        relaxedTargetFromUs,
      }
      } finally { release() }
    },
  }))
  ctx.tools.register(defineTool({
    name: 'write_operator',
    description: [
      'Write any supplied operator layers; omitted files and provenance stay unchanged. Supply at least one layer. Updated layers need fresh provenance declarations.',
      `The kernel entry point is fixed: op_kernel/kernel.cpp must define "extern \"C\" __global__ __aicore__ void ${KERNEL_ENTRY}(<inputs>, <outputs>, GM_ADDR tiling)" —`,
      'inputs first, then outputs, then the tiling pointer, and no workspace argument.',
      'The package\'s main.cpp calls that exact symbol, so any other name or parameter order fails to link.',
      'Read launch.tile_length from GET_TILING_DATA(t, tiling). Read runtime attrs using CannessAttrs(tiling, t.workspaceSize).',
    ].join(' '),
    parameters: {
      kernel: { type: 'string', description: `op_kernel/kernel.cpp body; must define void ${KERNEL_ENTRY}(<inputs>, <outputs>, GM_ADDR tiling)` },
      host: { type: 'string', description: 'op_host/host.cpp body' },
      api: { type: 'string', description: 'op_api/api.cpp body' },
      plugin: { type: 'string', description: 'op_plugin/plugin.py body' },
      provenance: { type: 'json', description: 'Per-layer source declaration keyed by kernel, host, api or plugin. Entries have kind generated, adapted_from or copied_from. Use source to name the reference and optionally supply sha256 and sourceFile to verify the digest against a workspace-relative file.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { operatorDir: { type: 'string', required: true } },
      },
      render: (_args, value) => render(value),
    },
    async execute(args, exec) {
      const workspace = resolveWorkspace(config.workspace, exec)
      const release = acquireWorkspace(workspace)
      try {
      const state = claimTaskOwnership(statePath(workspace), 'write_operator', exec)
      if (state.generationId == null || state.spec == null) throw new Error('submit_spec first')
      if ([args.kernel, args.host, args.api, args.plugin].every(body => body === undefined)) {
        throw new Error('write_operator: supply at least one layer: kernel, host, api or plugin')
      }
      if (args.kernel !== undefined) {
        const entry = checkKernelEntry(args.kernel)
        if (!entry.ok) throw new Error(`write_operator: ${entry.reason}`)
      }
      const files = { kernel: args.kernel, host: args.host, api: args.api, plugin: args.plugin }
      const origins = parseProvenance(args.provenance)
      for (const layer of Object.keys(files) as (keyof typeof files)[]) {
        const origin = origins[layer]
        if (files[layer] !== undefined && origin) origins[layer] = verifyOrigin(workspace, layer, origin)
      }
      const operatorDir = writePartialOperator(workspace, state.generationId, files, origins)
      return { operatorDir }
      } finally { release() }
    },
  }))
  ctx.tools.register(defineTool({
    name: 'build_test_package',
    description: [
      'Assemble the kernel and any supplied host, API or plugin sources into a build-contract-v1 package',
      'with build.sh, run_once.sh, main.cpp, golden.h, the canness_tiling headers, config.json and manifest.json.',
      'The default build compiles the kernel and the generic main.cpp driver. Host, API and plugin sources are optional records in documentedOnlyLayers.',
      'main.cpp/build.sh/run_once.sh/canness_tiling.h are rendered by the plugin and are operator-independent;',
      'the accuracy reference comes from golden.h (the model-owned extension point).',
      `The kernel entry must be void ${KERNEL_ENTRY}(<inputs>, <outputs>, GM_ADDR tiling); this tool refuses to`,
      'package a kernel that does not define it.',
      'manifest.json.files lists the package contents and manifest.json.layers lists the operator sources included.',
      'Integer outputs use exact comparison; index-check mode calls golden::verify_index with the actual integer.',
      'For shape and attrs, use GoldenCtx and CANNESS_GOLDEN_WITH_CONTEXT in golden.h.',
    ].join(' '),
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          packageDir: { type: 'string', required: true },
          contract: {
            type: 'object', required: true, additionalProperties: false,
            properties: {
              schemaVersion: { type: 'string', required: true },
              templatesMtime: { type: 'string', required: true },
              libHash: { type: 'string', required: true },
              templatesHash: { type: 'string', required: true },
              codeSource: { type: 'string', enum: ['src', 'lib'], required: true },
              staleBuild: { type: 'boolean', required: true },
              warnings: { type: 'array', items: { type: 'string' }, required: true },
              pluginVersion: { type: 'string', required: true },
            },
          },
        },
      },
      render: (_args, value) => render(value),
    },
    async execute(_args, exec) {
      const workspace = resolveWorkspace(config.workspace, exec)
      const release = acquireWorkspace(workspace)
      try {
      const path = statePath(workspace)
      const state = claimTaskOwnership(path, 'build_test_package', exec)
      if (state.generationId == null || state.spec == null) throw new Error('submit_spec first')
      if (!hasKernelSource(workspace, state.generationId)) {
        throw new Error(`build_test_package: generation ${state.generationId} is missing ${LAYER_FILES.kernel}; call write_operator for this generation first`)
      }
      const packageDir = buildTestPackage(workspace, state.generationId, state.spec)
      const hash = packageHash(packageDir)
      const pendingStage = state.lastEvaluatedHash === hash && state.pendingStage == null ? null : 'run_evaluation'
      saveState(path, { ...state, packageHash: hash, pendingStage })
      return { packageDir, contract: contractFingerprint() }
      } finally { release() }
    },
  }))
  ctx.tools.register(defineTool({
    name: 'export_submission',
    description: 'Export the current same-shape operator package as CANNBench direct-launch source and zip. Works offline. Use callable to match the official task signature, e.g. exp. Use build_script to replace the CANNBench build script. Build and verify the wheel on the target NPU.',
    parameters: {
      callable: { type: 'string', description: 'Public Python callable name. Defaults to the operator name in the spec.' },
      wrapper: { type: 'string', description: 'Complete task-specific cann_bench/__init__.py source. Requires an explicit signature and participates in provenance hashes.' },
      signature: { type: 'string', description: 'Expected public Python signature, e.g. cummin(input, dim). Custom wrappers must declare it.' },
      build_script: { type: 'string', description: 'Complete export-specific build.sh source. It is normalized to LF and hashed in provenance.' },
      target_soc: { type: 'string', description: 'Opt-in export target. Pinned generations accept the same microarchitecture. Portable generations can target 910B, A3 (ascend910_93), or 950.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sourceDir: { type: 'string', required: true },
          archivePath: { type: 'string', required: true },
          packageDir: { type: 'string', required: true },
          callable: { type: 'string', required: true },
          signature: { type: 'string', required: true },
          validation: { type: 'json' },
          targetPlatform: { type: 'json' },
          build: { type: 'json' },
        },
      },
      render: (_args, value) => render(value),
    },
    async execute(args, exec) {
      const workspace = resolveWorkspace(config.workspace, exec)
      const release = acquireWorkspace(workspace)
      try {
      const state = claimTaskOwnership(statePath(workspace), 'export_submission', exec)
      if (state.generationId == null || state.spec == null) throw new Error('submit_spec first')
      checkWorkflow(workspace, state, 'export')
      const result = exportSubmission(workspace, state.generationId, state.spec, args.callable, {
        wrapper: args.wrapper, signature: args.signature, buildScript: args.build_script, targetSoc: args.target_soc,
      })
      recordExport(workspace, state, result.sourceDir)
      return result
      } finally { release() }
    },
  }))
  ctx.tools.register(defineTool({
    name: 'write_package_file',
    description: [
      'Write golden.h for the current generation — the only package file the model may own.',
      'Replace the whole file with the operator\'s accuracy formula and remove the',
      'CANNESS_GOLDEN_PLACEHOLDER define; until then evaluation reports accuracy_fail with',
      '"golden not implemented". The write goes to operators/<generationId>/golden.h (and to the',
      'existing package copy), so run build_test_package again to refresh the uploaded package.',
    ].join(' '),
    parameters: {
      path: { type: 'string', required: true, description: 'Only "golden.h" is accepted.' },
      content: { type: 'string', required: true, description: 'Complete golden.h body.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          bytes: { type: 'number', required: true },
        },
      },
      render: (_args, value) => render(value),
    },
    async execute(args, exec) {
      const workspace = resolveWorkspace(config.workspace, exec)
      const release = acquireWorkspace(workspace)
      try {
      const state = claimTaskOwnership(statePath(workspace), 'write_package_file', exec)
      if (state.generationId == null || state.spec == null) throw new Error('submit_spec first')
      const normalized = args.path.trim().replace(/\\/g, '/').replace(/^\.\//, '')
      if (normalized !== 'golden.h') {
        throw new Error('write_package_file only accepts golden.h')
      }
      const body = args.content
      const destinations = [join(workspace, 'operators', state.generationId, 'golden.h')]
      const packageCopy = join(workspace, 'packages', state.generationId, 'golden.h')
      if (existsSync(dirname(packageCopy))) destinations.push(packageCopy)
      for (const destination of destinations) {
        mkdirSync(dirname(destination), { recursive: true })
        writeFileSync(destination, body)
      }
      return { path: destinations[0]!, bytes: Buffer.byteLength(body) }
      } finally { release() }
    },
  }))
  ctx.tools.register(defineTool({
    name: 'repair_package',
    description: [
      'Remove or replace files in the already-built package for the current generation, then re-sign it.',
      'Use this instead of editing packages/<generationId> on disk: repair_package refreshes manifest.files,',
      'manifest.packageHash and the workspace state hash, so run_evaluation and export_submission accept the result.',
      'Paths are package-relative and must not escape the package. manifest.json is rewritten and cannot be patched.',
      'A later build_test_package still starts from operators/<generationId> and discards these edits.',
      'Editing build.sh changes the evaluation build. Use export_submission with build_script to override the CANNBench export build.',
    ].join(' '),
    parameters: {
      drop: {
        type: 'array',
        items: { type: 'string' },
        description: 'Package-relative files or directories to remove, e.g. ".contract-selfcheck".',
      },
      write: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', required: true },
            content: { type: 'string', required: true },
          },
        },
        description: 'Package-relative text files to create or replace. Content is normalized to LF.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          packageDir: { type: 'string', required: true },
          packageHash: { type: 'string', required: true },
          dropped: { type: 'array', items: { type: 'string' }, required: true },
          written: { type: 'array', items: { type: 'string' }, required: true },
          note: { type: 'string' },
        },
      },
      render: (_args, value) => render(value),
    },
    async execute(args, exec) {
      const workspace = resolveWorkspace(config.workspace, exec)
      const release = acquireWorkspace(workspace)
      try {
      const path = statePath(workspace)
      const state = claimTaskOwnership(path, 'repair_package', exec)
      if (state.generationId == null) throw new Error('submit_spec first')
      const result = repairPackage(workspace, state.generationId, { drop: args.drop, write: args.write })
      const pendingStage = state.lastEvaluatedHash === result.packageHash && state.pendingStage == null ? null : 'run_evaluation'
      saveState(path, { ...state, packageHash: result.packageHash, pendingStage })
      const changedBuild = [...result.written, ...result.dropped].some(path => {
        const normalized = path.trim().replace(/\\/g, '/').replace(/^\.\//, '')
        return (process.platform === 'win32' ? normalized.toLowerCase() : normalized) === 'build.sh'
      })
      if (changedBuild) {
        return { ...result, note: 'Changed the evaluation build script. Use export_submission with build_script to override the CANNBench export build.' }
      }
      return result
      } finally { release() }
    },
  }))
  ctx.tools.register(defineTool({
    name: 'operator_workflow',
    description: 'After submit_spec use start for reviewed delivery. Follow status.next. Record design and blackbox, build_test_package, freeze, whitebox, evaluate, review or reject, export_submission, validate_submission. Recover a snapshot separately. Rebaseline and disable need explicit reasons.',
    parameters: {
      action: { type: 'string', required: true, enum: ['status', 'dashboard', 'start', 'design', 'blackbox', 'plan_parallel', 'freeze', 'rebaseline', 'whitebox', 'review', 'verify', 'reject', 'recover', 'disable'],
        description: 'With configured models, plan_parallel runs independent design and blackbox requests. verify sends spec, kernel, Golden, test driver and evidence to the configured verifier.' },
      note: { type: 'string', description: 'Evidence, coverage, or authorized change reason. No credentials.' },
      candidate_id: { type: 'string' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => render(value) },
    async execute(args, exec) {
      const workspace = resolveWorkspace(config.workspace, exec)
      const path = statePath(workspace)
      if (args.action === 'status') return JSON.parse(JSON.stringify(workflow(workspace, loadState(path), args.action, undefined, undefined, !!config.verifierModel)))
      const release = acquireWorkspace(workspace)
      try {
        const state = claimTaskOwnership(path, 'operator_workflow', exec)
        if (args.action === 'plan_parallel' || args.action === 'verify') {
          const llm = ctx.get('llm')
          if (!llm) throw new Error('dsh LLM service unavailable')
          const result = await dispatch(llm, config, workspace, state, args.action, exec?.signal)
          return JSON.parse(JSON.stringify(result))
        }
        if (config.verifierModel && args.action === 'review') throw new Error('Use verify with the configured verifier')
        return JSON.parse(JSON.stringify(workflow(workspace, state, args.action, args.note, args.candidate_id, !!config.verifierModel)))
      } finally { release() }
    },
  }))
  ctx.tools.register(defineTool({
    name: 'task_ownership',
    description: [
      'Inspect or hand off the workspace task without deleting its history or resetting its budget.',
      'action=status is read-only: it reports the owner, generation, pending stages, blockers and safe next steps.',
      'action=complete is only for the recorded owner after explicit user confirmation (confirm=true).',
      'A pass or targetMet does not complete a task by itself. Completion releases the workspace for a fresh task;',
      'the old generation, counters, reports and audit remain traceable. If work is unresolved, finish it first.',
      'action=takeover transfers an unfinished task to another session only after explicit user authorization',
      '(confirm=true and reason), after checking the remote host for an active evaluation (remote_check), and with',
      'expected_generation_id from status. It preserves counters, best result and recovery stage. It never reruns an evaluation.',
    ].join(' '),
    parameters: {
      action: { type: 'string', required: true, enum: ['status', 'complete', 'takeover'] },
      confirm: { type: 'boolean', description: 'Must be true for complete or takeover after explicit user confirmation.' },
      reason: { type: 'string', description: 'Audit reason for completion or takeover authorization.' },
      expected_generation_id: { type: 'string', description: 'For takeover: generation ID observed in status; rejects if the task changed.' },
      expected_state_revision: { type: 'number', description: 'For takeover: stateRevision observed in status; only one competing takeover can match it.' },
      remote_check: { type: 'string', description: 'For takeover: observed evidence that the remote compile/evaluation for this generation is not running. Never supply a guess.' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => render(value) },
    async execute(args, exec) {
      const workspace = resolveWorkspace(config.workspace, exec)
      const path = statePath(workspace)
      if (args.action === 'status') return JSON.parse(JSON.stringify(inspectTaskOwnership(path, exec)))
      const release = acquireWorkspace(workspace)
      try {
        if (args.action === 'complete') {
          return JSON.parse(JSON.stringify(completeTask(path, 'task_ownership', exec, { confirm: args.confirm, reason: args.reason })))
        }
        if (args.action === 'takeover') {
          return JSON.parse(JSON.stringify(takeoverTask(path, 'task_ownership', exec, {
            confirm: args.confirm, reason: args.reason, remote_check: args.remote_check,
            expected_generation_id: args.expected_generation_id,
            expected_state_revision: args.expected_state_revision,
          })))
        }
        throw new Error(`Unknown task ownership action: ${String(args.action)}`)
      } finally { release() }
    },
  }))
}
