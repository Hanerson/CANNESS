import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const BUNDLES = [
  ['canness', 'index'],
  ['canness-knowledge', 'knowledge'],
  ['canness-generator', 'generator'],
  ['canness-eval', 'eval'],
  ['canness-loop', 'loop'],
  ['canness-remote', 'remote-api'],
] as const

export interface HealthReport {
  ok: boolean
  bundles: Array<{ id: string; present: boolean; file: string }>
  abi: Array<{ package: string; expected: string; installed: string | null; ok: boolean }>
  messages: string[]
}

interface Version {
  major: number
  minor: number
  patch: number
  pre: string[]
}

function parseVersion(input: string): Version | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/u.exec(input.trim())
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ? match[4].split('.') : [],
  }
}

function comparePre(left: string[], right: string[]): number {
  if (left.length === 0 && right.length === 0) return 0
  if (left.length === 0) return 1
  if (right.length === 0) return -1
  const count = Math.max(left.length, right.length)
  for (let index = 0; index < count; index += 1) {
    const a = left[index]
    const b = right[index]
    if (a === undefined) return -1
    if (b === undefined) return 1
    const aNumber = /^\d+$/u.test(a)
    const bNumber = /^\d+$/u.test(b)
    if (aNumber && bNumber) {
      const diff = Number(a) - Number(b)
      if (diff !== 0) return diff
    } else if (aNumber !== bNumber) {
      return aNumber ? -1 : 1
    } else if (a !== b) {
      return a < b ? -1 : 1
    }
  }
  return 0
}

function compareVersions(left: Version, right: Version): number {
  if (left.major !== right.major) return left.major - right.major
  if (left.minor !== right.minor) return left.minor - right.minor
  if (left.patch !== right.patch) return left.patch - right.patch
  return comparePre(left.pre, right.pre)
}

function caretUpperBound(bound: Version): Version {
  if (bound.major > 0) return { major: bound.major + 1, minor: 0, patch: 0, pre: ['0'] }
  if (bound.minor > 0) return { major: 0, minor: bound.minor + 1, patch: 0, pre: ['0'] }
  return { major: 0, minor: 0, patch: bound.patch + 1, pre: ['0'] }
}

function tildeUpperBound(bound: Version): Version {
  return { major: bound.major, minor: bound.minor + 1, patch: 0, pre: ['0'] }
}

/** True when `version` satisfies an exact version, a comparator chain, or one of their alternatives. */
export function peerSatisfies(version: string, range: string): boolean {
  if (range.includes('||')) {
    const alternatives = range.split('||')
    return alternatives.every(item => item.trim() !== '') && alternatives.some(item => peerSatisfies(version, item))
  }
  const parsed = parseVersion(version)
  if (parsed === null) return false
  const trimmed = range.trim()
  const shorthand = /^([\^~])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/u.exec(trimmed)
  if (shorthand !== null) {
    const bound = parseVersion(shorthand[2] ?? '')
    if (bound === null) return false
    const upper = shorthand[1] === '^' ? caretUpperBound(bound) : tildeUpperBound(bound)
    return compareVersions(parsed, bound) >= 0 && compareVersions(parsed, upper) < 0
  }
  const parts = trimmed.split(/\s+/u)
  if (parts.length === 1 && !/^(>=|<=|>|<|=)/u.test(parts[0] ?? '')) {
    const exact = parseVersion(parts[0] ?? '')
    return exact !== null && compareVersions(parsed, exact) === 0
  }
  for (const part of parts) {
    const match = /^(>=|<=|>|<|=)v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/u.exec(part)
    if (!match || match[1] === undefined || match[2] === undefined) return false
    const bound = parseVersion(match[2])
    if (bound === null) return false
    const compared = compareVersions(parsed, bound)
    if (match[1] === '>=' && compared < 0) return false
    if (match[1] === '>' && compared <= 0) return false
    if (match[1] === '<=' && compared > 0) return false
    if (match[1] === '<' && compared >= 0) return false
    if (match[1] === '=' && compared !== 0) return false
  }
  return true
}

function installedVersion(packageJson: string, name: string): string | null {
  try {
    const require = createRequire(packageJson)
    const resolved = require.resolve(`${name}/package.json`)
    const parsed = JSON.parse(readFileSync(resolved, 'utf8')) as { version?: unknown }
    return typeof parsed.version === 'string' ? parsed.version : null
  } catch {
    return null
  }
}

/** Machine-readable presence of the six bundles and the declared peer ABI. */
export function collectStartupHealth(moduleDir = dirname(fileURLToPath(import.meta.url))): HealthReport {
  const bundles = BUNDLES.map(([id, base]) => {
    const javascript = join(moduleDir, `${base}.js`)
    const typescript = join(moduleDir, `${base}.ts`)
    const file = existsSync(javascript) ? javascript : typescript
    return { id, present: existsSync(file), file }
  })
  const packageJson = resolve(moduleDir, '..', 'package.json')
  let peers: Record<string, string> = {}
  try {
    const parsed = JSON.parse(readFileSync(packageJson, 'utf8')) as { peerDependencies?: Record<string, string> }
    peers = parsed.peerDependencies ?? {}
  } catch {
    peers = {}
  }
  const abi = Object.entries(peers).map(([name, expected]) => {
    const installed = existsSync(packageJson) ? installedVersion(packageJson, name) : null
    return { package: name, expected, installed, ok: installed !== null && peerSatisfies(installed, expected) }
  })
  const messages = [
    ...bundles.filter(bundle => !bundle.present).map(bundle => `missing bundle ${bundle.id} (${bundle.file})`),
    ...abi.filter(item => !item.ok).map(item => `abi mismatch ${item.package}: installed ${item.installed ?? 'missing'} expected ${item.expected}`),
  ]
  return { ok: messages.length === 0, bundles, abi, messages }
}

export function formatStartupHealth(report: HealthReport): string {
  return `CANNESS_HEALTH ${JSON.stringify(report)}`
}

const entry = process.argv[1]
if (entry && import.meta.url === pathToFileURL(resolve(entry)).href) {
  const report = collectStartupHealth()
  console.log(formatStartupHealth(report))
  if (!report.ok) process.exitCode = 1
}
