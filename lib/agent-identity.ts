/**
 * Agent identity: how an agent's name, fleet id, compose service, container
 * and data folder are derived from one another.
 *
 * An agent has a name (`scout-alpha`). Everything else is built from it:
 *
 *   id         h_scout_alpha
 *   service    hermes-scout-alpha
 *   container  hermes-scout-alpha
 *   folder     ~/.hermes-scout-alpha   (the built-in `personal` agent: ~/.hermes)
 *
 * A name made of lowercase letters, digits and single hyphens survives the
 * trip to an id and back. Any other name does not: `my_agent` becomes
 * `h_my_agent`, and `nameFromId` answers `my-agent`. So a name is never
 * rebuilt from an id when a stored row carries one: use `nameForRow`.
 *
 * Plain functions over plain values. The folder functions take the home
 * directory as their last argument, and read `os.homedir()` only when it is
 * left out.
 */

import os from 'os'
import path from 'path'

/** What every fleet id starts with. */
export const ID_PREFIX = 'h_'

/** What a Hermes compose service and container name starts with. */
export const SERVICE_PREFIX = 'hermes-'

/** The built-in agent whose data folder is `~/.hermes`. */
export const PERSONAL_NAME = 'personal'

// --- name → id ---------------------------------------------------------------

/** The fleet id of the agent named `name`: `scout-alpha` → `h_scout_alpha`. */
export function idFromName(name: string): string {
  return ID_PREFIX + name.replace(/-/g, '_')
}

/**
 * The id variant used where a new agent is made from a name (create, import,
 * duplicate): runs of whitespace become one `_` as well. Equal to `idFromName`
 * for every name without whitespace.
 */
export function idFromNewName(name: string): string {
  return ID_PREFIX + name.replace(/-/g, '_').replace(/\s+/g, '_')
}

/** A reference that is an id is kept; a name becomes its id. */
export function idFromRef(idOrName: string): string {
  return idOrName.startsWith(ID_PREFIX) ? idOrName : idFromName(idOrName)
}

// --- id → name ---------------------------------------------------------------

/**
 * The name an id spells: `h_scout_alpha` → `scout-alpha`. Only a guess for a
 * name that held an underscore. Prefer `nameForRow` wherever a row is at hand.
 */
export function nameFromId(id: string): string {
  return id.replace(/^h_/, '').replace(/_/g, '-')
}

/** A row's stored name, else the name its id spells. */
export function nameForRow(row: { id?: string; name?: string }): string {
  return row.name ?? nameFromId(row.id ?? '')
}

/** A reference that is an id becomes the name it spells; a name is kept. */
export function nameFromRef(idOrName: string): string {
  return idOrName.startsWith(ID_PREFIX) ? nameFromId(idOrName) : idOrName
}

// --- compose service and container -------------------------------------------

/** The compose service of the Hermes agent named `name`. */
export function composeServiceName(name: string): string {
  return `${SERVICE_PREFIX}${name}`
}

/** The container of the Hermes agent named `name`. The same string as its service. */
export function containerName(name: string): string {
  return composeServiceName(name)
}

/** The agent name a container name carries. A name without the prefix is kept. */
export function nameFromContainerName(container: string): string {
  return container.replace(/^hermes-/, '')
}

// --- data folder -------------------------------------------------------------

/** `~/.hermes`, the built-in personal agent's folder. */
export function personalDataDir(home: string = os.homedir()): string {
  return path.join(home, '.hermes')
}

/** The folder of the agent named `name`: `~/.hermes-<name>`, or `~/.hermes` for `personal`. */
export function agentDataDir(name: string, home: string = os.homedir()): string {
  if (name === PERSONAL_NAME) return personalDataDir(home)
  return path.join(home, `.hermes-${name}`)
}

/**
 * The folder a new agent is scaffolded into: always `~/.hermes-<name>`. Unlike
 * `agentDataDir` it has no `personal` case, so `personal` answers
 * `~/.hermes-personal`.
 */
export function newAgentDataDir(name: string, home: string = os.homedir()): string {
  return path.join(home, `.hermes-${name}`)
}

/** The folder of the agent an id spells. Goes through `nameFromId`, with its limits. */
export function agentDataDirForId(id: string, home: string = os.homedir()): string {
  return agentDataDir(nameFromId(id), home)
}

/**
 * The folder for a compose service and its container:
 *
 *   hermes-personal (either argument)  ~/.hermes
 *   no service                         ~/.hermes-<container>, or ~/.hermes-unknown
 *   hermes-research                    ~/.hermes-research
 *   any other service                  ~/.hermes-<service>
 */
export function dataDirForService(service: string, container: string, home: string = os.homedir()): string {
  if (container === 'hermes-personal' || service === 'hermes-personal') {
    return path.join(home, '.hermes')
  }
  if (!service) {
    return path.join(home, '.hermes-' + (container || 'unknown'))
  }
  if (service.startsWith(SERVICE_PREFIX)) {
    return path.join(home, '.' + service)
  }
  return path.join(home, '.hermes-' + service)
}

/**
 * The `(service, container)` pair a harness row's folder is looked up by. A
 * row with a recorded service is keyed by it; a row without one by its name.
 * The `personal` case rides on the recorded service: a personal row without
 * one is keyed `personal`, which names `~/.hermes-personal`.
 */
export function dataDirKeyForRow(row: { name: string; serviceName?: string }): [service: string, container: string] {
  const container = row.serviceName
    ? row.name === PERSONAL_NAME
      ? containerName(PERSONAL_NAME)
      : containerName(row.name)
    : row.name
  return [row.serviceName ?? row.name, container]
}

/**
 * The folder of a harness row: `dataDirForService` over `dataDirKeyForRow`.
 * Services and routes reach the same folder as
 * `guessDataDir(...dataDirKeyForRow(row))`, through the `guessDataDir` export
 * of `lib/services/harness.ts` that their tests stub. The sites test holds
 * that composition equal to this function.
 */
export function dataDirForRow(row: { name: string; serviceName?: string }, home: string = os.homedir()): string {
  return dataDirForService(...dataDirKeyForRow(row), home)
}
