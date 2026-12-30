'use client'

import { useId, useState } from 'react'
import { toast } from 'sonner'
import { TagInput } from '@/components/ui/tag-input'
import type { DiscordDiscovery } from '@/lib/surfaces/discord-discovery'
import { addableDiscoveredGroups, addableDiscoveredRoles } from '@/lib/surfaces/discovered-groups'
import { DISCORD_DENY_ALL_CHANNELS_SENTINEL } from '@/lib/surfaces/registry'

type Props = {
  harnessId: string
  saving: boolean
  surf: {
    allowedGroups: string[]
    allowAllGroups?: boolean
    allowedRoles?: string[]
    ignoredGroups?: string[]
    groupsUnscoped?: boolean
  }
  onChange: (field: 'allowedGroups' | 'allowedRoles' | 'ignoredGroups', value: string[]) => void
}

type Kind = keyof DiscordDiscovery

function DiscoveryChips({ choices, addItem, empty, disabled }: {
  choices: Array<{ id: string; name: string }>
  addItem: (id: string) => void
  empty: string
  disabled: boolean
}) {
  if (choices.length === 0) return <p className="text-xs text-muted-foreground">{empty}</p>
  return (
    <div className="flex flex-wrap gap-1">
      {choices.map(choice => (
        <button
          key={choice.id}
          type="button"
          onClick={() => addItem(choice.id)}
          disabled={disabled}
          className="rounded bg-[var(--accent)]/10 px-2 py-0.5 text-xs text-[var(--accent)] hover:bg-[var(--accent)]/20 disabled:opacity-50"
        >
          + {choice.name}
        </button>
      ))}
    </div>
  )
}

export function DiscordAdmissionFields({ harnessId, saving, surf, onChange }: Props) {
  const labelId = useId()
  const [discovering, setDiscovering] = useState(false)
  const [shown, setShown] = useState<Partial<Record<Kind, boolean>>>({})
  const [discovered, setDiscovered] = useState<DiscordDiscovery | null>(null)
  const channelIds = surf.allowedGroups.filter(id => id !== DISCORD_DENY_ALL_CHANNELS_SENTINEL)
  const roles = surf.allowedRoles ?? []
  const unscoped = surf.groupsUnscoped && surf.allowedGroups.length === 0
  const setChannels = (ids: string[]) => onChange('allowedGroups', ids.length > 0 ? ids : [DISCORD_DENY_ALL_CHANNELS_SENTINEL])

  async function discover(kind: Kind) {
    setShown(current => ({ ...current, [kind]: true }))
    if (discovering || (discovered && !shown[kind])) return
    setDiscovered(null)
    setDiscovering(true)
    try {
      const response = await fetch(`/api/surfaces/discord/channels?harnessId=${encodeURIComponent(harnessId)}`)
      const data = await response.json()
      if (!response.ok) {
        toast.error(typeof data.error === 'string' ? data.error : 'Discord discovery failed')
        return
      }
      setDiscovered(data)
    } catch {
      toast.error('Discord discovery failed')
    } finally {
      setDiscovering(false)
    }
  }

  const discoverButton = (kind: Kind) => (
    <button
      type="button"
      onClick={() => discover(kind)}
      disabled={discovering || saving}
      className="text-xs text-[var(--accent)] hover:underline disabled:opacity-50"
    >
      {discovering && shown[kind] ? 'Discovering…' : `Discover existing ${kind} →`}
    </button>
  )

  return (
    <>
      <div className="space-y-1">
        <label htmlFor={`${labelId}-channels`} className="text-xs font-medium text-muted-foreground">Approved Channel IDs</label>
        <TagInput id={`${labelId}-channels`} values={channelIds} disabled={saving} onChange={setChannels} placeholder="Add channel ID..." />
        <p className="text-xs text-muted-foreground">Use * to approve every channel. An explicit empty list blocks every channel.</p>
        {unscoped && (
          <div className="space-y-1 rounded border border-[var(--border)] p-2 text-xs text-muted-foreground">
            <p>The channel list is unset, so there is no channel restriction from the environment. Choose channels, or lock the empty list before saving.</p>
            <button type="button" className="text-[var(--accent)] hover:underline disabled:opacity-50" disabled={saving} onClick={() => setChannels([])}>
              Lock to no channels
            </button>
          </div>
        )}
        {discoverButton('channels')}
        {shown.channels && discovered && (
          <DiscoveryChips
            disabled={saving}
            choices={addableDiscoveredGroups(discovered.channels, surf)}
            addItem={id => setChannels([...channelIds, id])}
            empty="No eligible channels to add. Ignored channels are excluded."
          />
        )}
      </div>
      <div className="space-y-1">
        <label htmlFor={`${labelId}-roles`} className="text-xs font-medium text-muted-foreground">Allowed Role IDs</label>
        <TagInput
          id={`${labelId}-roles`}
          values={roles}
          disabled={saving}
          onChange={ids => onChange('allowedRoles', ids)}
          placeholder="Add role ID..."
          validate={id => /^\d+$/.test(id)}
        />
        <p className="text-xs text-muted-foreground">Use numeric role IDs. A matching role admits a user alongside the Allowed users list.</p>
        {discoverButton('roles')}
        {shown.roles && discovered && (
          <DiscoveryChips
            disabled={saving}
            choices={addableDiscoveredRoles(discovered.roles, surf)}
            addItem={id => onChange('allowedRoles', [...roles, id])}
            empty="No roles to add."
          />
        )}
      </div>
      <div className="space-y-1">
        <label htmlFor={`${labelId}-ignored`} className="text-xs font-medium text-muted-foreground">Ignored Channel IDs</label>
        <TagInput
          id={`${labelId}-ignored`}
          values={surf.ignoredGroups ?? []}
          disabled={saving}
          onChange={ids => onChange('ignoredGroups', ids)}
          placeholder="Add ignored channel ID..."
        />
        <p className="text-xs text-muted-foreground">Ignored channels override approved channels. Use channel or category IDs, or * to mute all guild channels.</p>
      </div>
    </>
  )
}
