/**
 * The heading of the setup wizard's result box after a deploy. A container
 * that is not running is not announced as a success.
 */
export function deployHeading(health?: 'healthy' | 'starting' | 'unhealthy' | 'stopped'): { text: string; tone: 'success' | 'neutral' } {
  return health === 'stopped'
    ? { text: 'Agent created, but not running', tone: 'neutral' }
    : { text: 'Agent deployed!', tone: 'success' }
}

/**
 * The sentence the setup wizard shows after a deploy, from the deploy
 * response's `healthy` and `health` (see POST /api/setup/deploy). A response
 * without `health` reads as still starting.
 */
export function deployHealthLine(r: {
  slug: string
  port?: number
  healthy?: boolean
  health?: 'healthy' | 'starting' | 'unhealthy' | 'stopped'
}): string {
  if (r.health === 'stopped') {
    return `The container of ${r.slug} is not running. Check its logs.`
  }
  const where = `${r.slug} is running on port ${r.port}.`
  if (r.healthy) return `${where} Health check passed.`
  if (r.health === 'unhealthy') return `${where} The agent is not answering its health check. Check its logs.`
  return `${where} The agent is still starting. A first start installs dependencies and can take a few minutes; its status shows when it is ready.`
}
