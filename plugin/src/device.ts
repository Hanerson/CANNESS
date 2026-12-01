/** The runner's built-in device when the profile names none. Matches `runner.py` `DEFAULT_DEVICE`. */
export const DEFAULT_ASCEND_DEVICE = '7'

/**
 * A blank device means the runner default, not an unbound target.
 * Historical bindings stored `''` for that default and stay on `7`.
 */
export function effectiveDevice(configured: string | null | undefined, fallback = DEFAULT_ASCEND_DEVICE): string {
  const trimmed = configured?.trim() ?? ''
  return trimmed !== '' ? trimmed : fallback
}
