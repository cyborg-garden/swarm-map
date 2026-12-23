export const MIN_MAX_TURNS = 1
export const MAX_MAX_TURNS = 500
export const DEFAULT_DEPLOY_MAX_TURNS = 60

export function isValidMaxTurns(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_MAX_TURNS && value <= MAX_MAX_TURNS
}
