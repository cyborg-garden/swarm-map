// A wildcard allowlist leaves no group to add. The Discord ignore list
// independently excludes a channel by ID, its category ID, or its name.
export type DiscoveredGroup = {
  id: string
  name: string
  ignored?: boolean
  parentId?: string
  channelName?: string
}

type GroupKeys = Omit<DiscoveredGroup, 'name'>

export function isIgnoredDiscoveredGroup(group: GroupKeys, ignored: ReadonlySet<string>): boolean {
  return group.ignored === true || ignored.has('*') || ignored.has(group.id)
    || (group.parentId !== undefined && ignored.has(group.parentId))
    || (group.channelName !== undefined && (ignored.has(group.channelName) || ignored.has(`#${group.channelName}`)))
}

export function addableDiscoveredGroups<G extends GroupKeys>(
  discovered: G[],
  surf: { allowedGroups: string[]; allowAllGroups?: boolean; ignoredGroups?: string[] },
): G[] {
  const allowed = new Set(surf.allowedGroups)
  if (surf.allowAllGroups || allowed.has('*')) return []
  const ignored = new Set(surf.ignoredGroups)
  return discovered.filter(g => !allowed.has(g.id) && !isIgnoredDiscoveredGroup(g, ignored))
}

export function addableDiscoveredRoles<R extends { id: string }>(
  discovered: R[],
  surf: { allowedRoles?: string[] },
): R[] {
  return discovered.filter(role => !surf.allowedRoles?.includes(role.id))
}
