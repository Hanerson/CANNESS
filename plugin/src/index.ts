/**
 * Root entry of dsh-canness: an empty Host apply so the bare-package-name
 * Loader row exists — the client module system attaches the browser half
 * (exports["./client"], the CANNESS settings card) only to that row.
 */
import { collectStartupHealth, formatStartupHealth } from './health.js'

export const name = 'canness'

export function apply(ctx?: { logger?: (scope: string) => { warn?: (line: string) => void } }): void {
  const report = collectStartupHealth()
  if (report.ok) return
  const line = formatStartupHealth(report)
  ctx?.logger?.(name)?.warn?.(line)
  console.error(line)
}
