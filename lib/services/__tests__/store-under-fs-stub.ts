import { vi } from 'vitest'
import { Storage } from '../storage'

/**
 * For a test file that stubs fs.readFileSync to answer every path with one
 * agent file (an .env, a config.yaml) or to fail every other path. The store
 * files get that answer too, which is not JSON, so this makes the store read
 * as absent, which is what such a file means by its stub: no stored rows.
 * Call it from a top-level beforeEach; the file's vi.restoreAllMocks() undoes
 * it. A file that needs stored rows gives the store a real directory instead.
 */
export function readStoreAsAbsentUnderFsStub(): void {
  vi.spyOn(Storage.prototype, 'read').mockImplementation(<T>(_filename: string, defaultValue: T): T => defaultValue)
}
