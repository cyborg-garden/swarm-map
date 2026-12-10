// The two secrets a real run needs: the Discord bot token and the model key.
// Each is read from a file the environment points at. Never from the repo,
// never from the config, never from a variable that holds the secret itself.
// What is read is handed to the door and to nothing else: it is not logged,
// not put in an error, and not given to the cell.
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'

export const TOKEN_FILE_ENV = 'SMLAB_DISCORD_TOKEN_FILE'
export const MODEL_KEY_FILE_ENV = 'SMLAB_MODEL_KEY_FILE'
/** The search provider's key, needed only when the config switches web search on. */
export const SEARCH_KEY_FILE_ENV = 'SMLAB_SEARCH_KEY_FILE'

function inside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * Why the file a variable points at is not in a fit place, or undefined if it
 * is: set, a full path, a plain file of this user's that nobody else can
 * read, outside the repo. The file is never opened.
 */
export function secretFilePlaceProblem(name: string, env: Record<string, string | undefined>, repoRoot: string): string | undefined {
  const file = env[name]
  if (!file) return `${name} is not set. Point it at a file that holds the secret`
  if (!path.isAbsolute(file)) return `${name} must be an absolute path`
  let stat
  try { stat = lstatSync(file) } catch { return `${name} points at a file that is not there` }
  if (stat.isSymbolicLink()) return `${name} points at a link. Point it at the file itself`
  if (!stat.isFile()) return `${name} does not point at a file`
  if ((stat.mode & 0o077) !== 0) return `${name} points at a file others can read. Run: chmod 600 on it`
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return `${name} points at a file owned by someone else`
  if (inside(realpathSync(file), realpathSync(repoRoot))) return `${name} points inside the repo. Keep the secret outside it`
  return undefined
}

/**
 * Why a secret cannot be written to the file a variable names, or undefined if
 * it can: set, a full path, outside the repo, in a folder that is there. A file
 * already there must be in a fit place, as above. Nothing is opened.
 */
export function secretFileWriteProblem(name: string, env: Record<string, string | undefined>, repoRoot: string): string | undefined {
  const file = env[name]
  if (!file) return `${name} is not set. Point it at the file to keep the secret in`
  if (!path.isAbsolute(file)) return `${name} must be an absolute path`
  try { lstatSync(file); return secretFilePlaceProblem(name, env, repoRoot) } catch { /* not there yet */ }
  let folder: string
  try { folder = realpathSync(path.dirname(file)) } catch { return `${name} points into a folder that is not there` }
  if (inside(folder, realpathSync(repoRoot))) return `${name} points inside the repo. Keep the secret outside it`
  return undefined
}

/** Why the file a variable points at cannot be used, or undefined if it can. Says where, never what. */
export function secretFileProblem(name: string, env: Record<string, string | undefined>, repoRoot: string): string | undefined {
  const misplaced = secretFilePlaceProblem(name, env, repoRoot)
  if (misplaced) return misplaced
  const file = env[name] as string
  const value = readFileSync(file, 'utf8').trim()
  if (value.length < 8 || /\s/.test(value)) return `${name} points at a file that does not hold one secret on one line`
  return undefined
}

/** The secret a variable's file holds. Throws, without the value, if the file cannot be used. */
export function readSecretFile(name: string, env: Record<string, string | undefined>, repoRoot: string): string {
  const problem = secretFileProblem(name, env, repoRoot)
  if (problem) throw new Error(problem)
  return readFileSync(env[name] as string, 'utf8').trim()
}
