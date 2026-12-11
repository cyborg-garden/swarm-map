// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { deployHealthLine } from '@/lib/deploy-health-line'

describe('deployHealthLine (the wizard sentence after a deploy)', () => {
  it('healthy: running on its port, and the check passed', () => {
    expect(deployHealthLine({ slug: 'sci', port: 8642, healthy: true, health: 'healthy' })).toBe('sci is running on port 8642. Health check passed.')
  })
  it('starting: running, still starting', () => {
    expect(deployHealthLine({ slug: 'sci', port: 8642, healthy: false, health: 'starting' })).toMatch(/^sci is running on port 8642\. The agent is still starting\./)
  })
  it('unhealthy: running, not answering', () => {
    expect(deployHealthLine({ slug: 'sci', port: 8642, healthy: false, health: 'unhealthy' })).toMatch(/^sci is running on port 8642\. The agent is not answering its health check\./)
  })
  it('stopped: never claims it is running', () => {
    const line = deployHealthLine({ slug: 'sci', port: 8642, healthy: false, health: 'stopped' })
    expect(line).not.toMatch(/is running/)
    expect(line).not.toMatch(/health check/)
    expect(line).toMatch(/^The container of sci is not running\./)
  })
  it('a response without health (an older server) reads as still starting', () => {
    expect(deployHealthLine({ slug: 'sci', port: 8642, healthy: false })).toMatch(/still starting/)
  })
})
