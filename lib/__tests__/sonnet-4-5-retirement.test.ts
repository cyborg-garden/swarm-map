// @vitest-environment node
//
// Sonnet 4.5 retires on 2026-11-30. It must not be offered anywhere a model
// can be picked, while an agent whose stored config still names it stays
// readable, writable and visibly flagged as retired (#136 pattern: flag, do
// not delete).
import { describe, it, expect } from 'vitest'
import { MODEL_CATALOG, isCatalogRetired, validateCascadeEntries } from '../model-catalog'

const RETIRED_IDS = ['claude-sonnet-4-5', 'claude-sonnet-4-5-20250929']

describe('Sonnet 4.5 retirement — catalog', () => {
  it('lists Sonnet 4.5 as retired with its 2026-11-30 date, never as a live row', () => {
    for (const id of RETIRED_IDS) {
      const row = MODEL_CATALOG.anthropic.find((m) => m.id === id)
      expect(row, id).toBeDefined()
      expect(row!.retired).toBe(true)
      expect(row!.deprecates).toBe('2026-11-30')
    }
  })

  it('isCatalogRetired flags the retired ids and nothing current', () => {
    for (const id of RETIRED_IDS) expect(isCatalogRetired('anthropic', id)).toBe(true)
    expect(isCatalogRetired(' Anthropic ', 'claude-sonnet-4-5')).toBe(true)
    expect(isCatalogRetired('anthropic', 'claude-sonnet-4-6')).toBe(false)
    expect(isCatalogRetired('anthropic', 'some-free-text-model')).toBe(false)
    expect(isCatalogRetired('no-such-provider', 'claude-sonnet-4-5')).toBe(false)
    // inherited Object keys are not providers
    expect(isCatalogRetired('constructor', 'claude-sonnet-4-5')).toBe(false)
  })

  it('an existing cascade naming Sonnet 4.5 still validates (fail-open)', () => {
    expect(
      validateCascadeEntries([{ provider: 'anthropic', model: 'claude-sonnet-4-5' }], new Set(['ANTHROPIC_API_KEY'])),
    ).toEqual([])
  })
})
