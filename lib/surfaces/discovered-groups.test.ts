import { describe, it, expect } from 'vitest'
import { addableDiscoveredGroups, addableDiscoveredRoles } from './discovered-groups'

const found = [
  { id: 'g1', name: 'One' },
  { id: 'g2', name: 'Two' },
]

describe('addableDiscoveredGroups', () => {
  it('hides groups already on the allowlist', () => {
    expect(addableDiscoveredGroups(found, { allowedGroups: ['g1'], allowAllGroups: false })).toEqual([found[1]])
  })

  it('offers nothing when every group is already allowed by "*"', () => {
    expect(addableDiscoveredGroups(found, { allowedGroups: [], allowAllGroups: true })).toEqual([])
  })

  it('offers all groups when the allowlist is empty and not "*"', () => {
    expect(addableDiscoveredGroups(found, { allowedGroups: [], allowAllGroups: false })).toEqual(found)
  })
})

it('omits ignored groups from the server and pending local channel changes', () => {
  const channels = [
    { id: 'direct', name: 'Direct' },
    { id: 'child', name: 'Child', parentId: 'category' },
    { id: 'named', name: 'Named', channelName: 'ops' },
    { id: 'suppressed', name: 'Suppressed', ignored: true },
    { id: 'visible', name: 'Visible' },
  ]
  expect(addableDiscoveredGroups(channels, { allowedGroups: [], ignoredGroups: ['direct', 'category', '#ops'] }))
    .toEqual([channels[4]])
  expect(addableDiscoveredGroups(channels, { allowedGroups: [], ignoredGroups: ['*'] })).toEqual([])
})

it('keeps only roles the operator has not already approved', () => {
  expect(addableDiscoveredRoles(found, { allowedRoles: ['g2'] })).toEqual([found[0]])
  expect(addableDiscoveredRoles(found, {})).toEqual(found)
})
