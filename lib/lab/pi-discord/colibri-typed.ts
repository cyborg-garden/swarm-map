// What a person types on the page of an agent on Colibri in place of an id: a handle for an
// account, and a web link for a channel. Plain functions, with no import that touches a disk or
// the network, so the page and the server read what is typed the same way.
import { COLIBRI_ACCOUNT, isColibriChannel } from './channels.ts'

const HANDLE_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
// Last labels that name no host on the public internet. AT Protocol resolves no handle under them.
const NOT_FOR_HANDLES: readonly string[] = ['alt', 'arpa', 'example', 'internal', 'invalid', 'local', 'localhost', 'onion', 'test']

/**
 * The handle in what was typed, in lower case, or undefined where it is not one. One `@` in front
 * and the space around it are taken off. The rest is held to the AT Protocol handle grammar: plain
 * letters, digits and hyphens in two or more labels of 63 characters at most, 253 in all, and a
 * last label that begins with a letter. So an address written as numbers, a port, a path, a user
 * and a dot at the end are all refused, and a handle names a host and nothing else.
 */
export function colibriHandle(typed: string): string | undefined {
  const text = typed.trim()
  const bare = text.startsWith('@') ? text.slice(1) : text
  // Checked before the case is changed: a letter that only looks plain is never folded into one.
  if (bare.length === 0 || bare.length > 253 || !/^[A-Za-z0-9.-]+$/.test(bare)) return undefined
  const handle = bare.toLowerCase()
  const labels = handle.split('.')
  if (labels.length < 2 || !labels.every((label) => HANDLE_LABEL.test(label))) return undefined
  const last = labels[labels.length - 1]
  if (!/^[a-z]/.test(last) || NOT_FOR_HANDLES.includes(last)) return undefined
  return handle
}

/** The hosts Colibri serves its web app from. */
export const COLIBRI_LINK_HOSTS: readonly string[] = ['colibri.social', 'spaces.colibri.social']
// The address of a channel, and of one message in it: /app/c/<community>/<space type>/<key>, then /m/<message>.
const CHANNEL_LINK = /^https:\/\/([a-z.]+)\/app\/c\/([^/?#]+)\/([^/?#]+)\/([^/?#]+)(?:\/m\/([^/?#]+))?\/?$/
const CHANNEL_TYPE = /^social\.colibri\.beta\.channel\.[a-z][a-z0-9]*$/
const LINK_KEY = /^[a-zA-Z0-9._~:-]+$/
const keyOf = (part: string): string | undefined => {
  let key: string
  try { key = decodeURIComponent(part) } catch { return undefined }
  return LINK_KEY.test(key) && !/^\.+$/.test(key) ? key : undefined
}

/**
 * The reference of the channel a Colibri web link points at, or undefined where the link is not
 * one to a channel. Colibri's address for a channel holds the community's account, the channel's
 * space type and the key of its space, which are the three parts of the reference, so nothing is
 * looked up. Only https, only Colibri's own hosts, and only the address of a channel or of one
 * message in it: a port, a user, a query, a fragment and any other path are refused, not trimmed.
 */
export function channelFromLink(typed: string): string | undefined {
  const text = typed.trim()
  if (text.length > 600) return undefined
  // The scheme and the host read the same in either case. The path does not.
  const at = text.indexOf('/', 8)
  const m = CHANNEL_LINK.exec(at < 0 ? '' : `${text.slice(0, at).toLowerCase()}${text.slice(at)}`)
  if (!m || !COLIBRI_LINK_HOSTS.includes(m[1])) return undefined
  const [, , community, type, keyPart, messagePart] = m
  if (!COLIBRI_ACCOUNT.test(community) || !CHANNEL_TYPE.test(type)) return undefined
  const key = keyOf(keyPart)
  if (key === undefined || (messagePart !== undefined && keyOf(messagePart) === undefined)) return undefined
  const space = `at:space/${community}/${type}/${key}`
  return isColibriChannel(space) ? space : undefined
}
