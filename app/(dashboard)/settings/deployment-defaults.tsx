'use client'

import { useState, type FormEvent } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { DEFAULT_DEPLOY_MAX_TURNS, isValidMaxTurns, MAX_MAX_TURNS, MIN_MAX_TURNS } from '@/lib/agent-turn-limits'

type DeploymentDefaultsProps = {
  defaultMaxTurns?: number
  saving: boolean
  onSave: (maxTurns: number | null) => Promise<boolean>
}

export function DeploymentDefaults({ defaultMaxTurns, saving, onSave }: DeploymentDefaultsProps) {
  const [maxTurnsDraft, setMaxTurnsDraft] = useState<string | null>(null)
  const maxTurnsInput = maxTurnsDraft ?? String(defaultMaxTurns ?? '')
  const maxTurns = maxTurnsInput === '' ? null : Number(maxTurnsInput)
  const maxTurnsValid = maxTurns === null || isValidMaxTurns(maxTurns)

  async function saveMaxTurns(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving || !maxTurnsValid) return
    if (await onSave(maxTurns)) {
      setMaxTurnsDraft(null)
      toast.success('Default max turns updated')
    }
  }

  return (
    <section>
      <h3 className="mb-3 text-base font-medium">Deployment defaults</h3>
      <form onSubmit={saveMaxTurns} className="space-y-3 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 text-sm">
        <div>
          <label htmlFor="default-max-turns" className="font-medium">Max turns for new agents</label>
          <p id="default-max-turns-help" className="mt-0.5 text-xs text-muted-foreground">
            Caps model and tool steps per response for newly deployed Hermes agents. Higher limits can make responses longer and more expensive. Clear the field and save to restore {DEFAULT_DEPLOY_MAX_TURNS}.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Input
            id="default-max-turns"
            aria-describedby="default-max-turns-help"
            aria-invalid={!maxTurnsValid || undefined}
            className="w-28 font-mono"
            type="number"
            min={MIN_MAX_TURNS}
            max={MAX_MAX_TURNS}
            step={1}
            placeholder={String(DEFAULT_DEPLOY_MAX_TURNS)}
            value={maxTurnsInput}
            onChange={(event) => setMaxTurnsDraft(event.target.value)}
            disabled={saving}
          />
          <Button type="submit" size="sm" disabled={saving || !maxTurnsValid || maxTurns === (defaultMaxTurns ?? null)}>
            Save
          </Button>
        </div>
      </form>
    </section>
  )
}
