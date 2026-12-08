export const STATUS_COLORS = {
  running: 'var(--success)',
  idle: 'var(--text-secondary)',
  stopped: 'var(--text-secondary)',
  error: 'var(--danger)',
} as const

export const RISK_COLORS = [
  '#6BB39A', // 1 - safe
  '#7FA9D6', // 2 - low
  '#C7A86B', // 3 - medium
  '#D58A5A', // 4 - high
  '#C46A6A', // 5 - critical
] as const
