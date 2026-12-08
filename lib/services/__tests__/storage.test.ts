import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { Storage, StoreCorruptError } from '../storage'
import fs from 'fs'
import path from 'path'
import os from 'os'

describe('Storage', () => {
  let tmpDir: string
  let storage: Storage

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-test-'))
    storage = new Storage(tmpDir)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('reads a file that does not exist and returns default', () => {
    const result = storage.read<{ items: string[] }>('missing.json', { items: [] })
    expect(result).toEqual({ items: [] })
  })

  it('writes and reads back JSON', () => {
    storage.write('test.json', { name: 'hello', count: 42 })
    const result = storage.read<{ name: string; count: number }>('test.json', { name: '', count: 0 })
    expect(result).toEqual({ name: 'hello', count: 42 })
  })

  it('creates nested directories on write', () => {
    storage.write('sub/dir/data.json', { ok: true })
    const result = storage.read<{ ok: boolean }>('sub/dir/data.json', { ok: false })
    expect(result).toEqual({ ok: true })
  })

  it('appends a line to a JSONL file', () => {
    storage.appendLine('log.jsonl', { ts: 1, msg: 'first' })
    storage.appendLine('log.jsonl', { ts: 2, msg: 'second' })
    const lines = storage.readLines<{ ts: number; msg: string }>('log.jsonl')
    expect(lines).toEqual([
      { ts: 1, msg: 'first' },
      { ts: 2, msg: 'second' },
    ])
  })

  it('readLines returns empty array for missing file', () => {
    const lines = storage.readLines('missing.jsonl')
    expect(lines).toEqual([])
  })
  describe('a damaged file', () => {
    const TRUNCATED = '[\n  { "id": "h_one", "name": "one", "tier": "trus'
    const file = () => path.join(tmpDir, 'harnesses.json')

    it('is not replaced by an empty list on the next write', () => {
      fs.writeFileSync(file(), TRUNCATED)

      // The read-modify-write every caller does: the read fails, so the write never runs.
      const addRow = () => {
        const rows = storage.read<Array<{ id: string }>>('harnesses.json', [])
        storage.write('harnesses.json', [...rows, { id: 'h_two' }])
      }
      expect(addRow).toThrow(StoreCorruptError)
      expect(fs.readFileSync(file(), 'utf-8')).toBe(TRUNCATED)
    })

    it('raises an error that names the file and keeps a copy beside it', () => {
      fs.writeFileSync(file(), TRUNCATED)

      let caught: unknown
      try { storage.read('harnesses.json', []) } catch (err) { caught = err }

      expect(caught).toBeInstanceOf(StoreCorruptError)
      const err = caught as StoreCorruptError
      expect(err.filename).toBe('harnesses.json')
      expect(err.filePath).toBe(file())
      expect(err.preservedAs).toBe('harnesses.json.corrupt-1')
      expect(err.message).toContain('harnesses.json')
      expect(fs.readFileSync(path.join(tmpDir, 'harnesses.json.corrupt-1'), 'utf-8')).toBe(TRUNCATED)
    })

    it('keeps one copy however often it is read, and a new one when the damage differs', () => {
      fs.writeFileSync(file(), TRUNCATED)
      for (let i = 0; i < 3; i++) expect(() => storage.read('harnesses.json', [])).toThrow(StoreCorruptError)
      const copies = () => fs.readdirSync(tmpDir).filter((n) => n.includes('.corrupt-')).sort()
      expect(copies()).toEqual(['harnesses.json.corrupt-1'])

      fs.writeFileSync(file(), '{"other":')
      expect(() => storage.read('harnesses.json', [])).toThrow(StoreCorruptError)
      expect(copies()).toEqual(['harnesses.json.corrupt-1', 'harnesses.json.corrupt-2'])
      expect(fs.readFileSync(path.join(tmpDir, 'harnesses.json.corrupt-1'), 'utf-8')).toBe(TRUNCATED)
    })

    it('counts an empty file as damaged, not as missing', () => {
      fs.writeFileSync(file(), '')
      expect(() => storage.read('harnesses.json', [])).toThrow(StoreCorruptError)
    })

    it('still raises when the copy cannot be made', () => {
      fs.writeFileSync(file(), TRUNCATED)
      vi.spyOn(fs, 'readdirSync').mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) })

      let caught: unknown
      try { storage.read('harnesses.json', []) } catch (err) { caught = err }
      expect(caught).toBeInstanceOf(StoreCorruptError)
      expect((caught as StoreCorruptError).preservedAs).toBeNull()
    })

    it('yields the default for a file marked as rebuildable, and makes no copy', () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      fs.writeFileSync(path.join(tmpDir, 'cache.json'), '{"models": [')
      expect(storage.read('cache.json', null, { ifDamaged: 'default' })).toBeNull()
      expect(fs.readdirSync(tmpDir)).toEqual(['cache.json'])
    })

    it('keeps the copy byte for byte when the damage is not text', () => {
      const bytes = Buffer.from([0x7b, 0xff, 0xfe, 0x80, 0x22])
      fs.writeFileSync(file(), bytes)
      expect(() => storage.read('harnesses.json', [])).toThrow(StoreCorruptError)
      expect(fs.readFileSync(path.join(tmpDir, 'harnesses.json.corrupt-1')).equals(bytes)).toBe(true)
      // The same bytes again leave the one copy.
      expect(() => storage.read('harnesses.json', [])).toThrow(StoreCorruptError)
      expect(fs.readdirSync(tmpDir).filter((n) => n.includes('.corrupt-'))).toEqual(['harnesses.json.corrupt-1'])
    })

    it('can be replaced outright by a write', () => {
      fs.writeFileSync(file(), TRUNCATED)
      storage.write('harnesses.json', [{ id: 'h_new' }])
      expect(storage.read('harnesses.json', [])).toEqual([{ id: 'h_new' }])
    })
  })

  it('reads a file saved with a byte order mark', () => {
    fs.writeFileSync(path.join(tmpDir, 'settings.json'), '\ufeff{"theme":"dark"}')
    expect(storage.read('settings.json', {})).toEqual({ theme: 'dark' })
    expect(fs.readdirSync(tmpDir)).toEqual(['settings.json'])
  })

  it('raises a read failure that is not a missing file', () => {
    fs.mkdirSync(path.join(tmpDir, 'settings.json'))
    expect(() => storage.read('settings.json', {})).toThrow(/EISDIR/)
  })

  describe('write', () => {
    it('leaves the old content when it is interrupted before the rename', () => {
      storage.write('harnesses.json', [{ id: 'h_one' }])
      const before = fs.readFileSync(path.join(tmpDir, 'harnesses.json'), 'utf-8')

      let half: string | undefined
      vi.spyOn(fs, 'renameSync').mockImplementation((from) => {
        // The new content is complete in the temporary file at this point.
        half = fs.readFileSync(from, 'utf-8')
        throw Object.assign(new Error('interrupted'), { code: 'EIO' })
      })
      expect(() => storage.write('harnesses.json', [])).toThrow(/interrupted/)
      vi.restoreAllMocks()

      expect(half).toBe('[]')
      expect(fs.readFileSync(path.join(tmpDir, 'harnesses.json'), 'utf-8')).toBe(before)
      expect(storage.read('harnesses.json', [])).toEqual([{ id: 'h_one' }])
      expect(fs.readdirSync(tmpDir)).toEqual(['harnesses.json'])
    })

    it('ignores a temporary file a killed process left behind', () => {
      storage.write('harnesses.json', [{ id: 'h_one' }])
      fs.writeFileSync(path.join(tmpDir, '.harnesses.json.0123456789ab.tmp'), '[{ "id": "h_o')
      expect(storage.read('harnesses.json', [])).toEqual([{ id: 'h_one' }])
    })

    it('keeps the mode of an existing file and gives a new one the umask default', () => {
      storage.write('new.json', {})
      expect(fs.statSync(path.join(tmpDir, 'new.json')).mode & 0o777).toBe(0o666 & ~process.umask())

      fs.writeFileSync(path.join(tmpDir, 'keys.json'), '[]', { mode: 0o600 })
      storage.write('keys.json', [{ id: 'k' }])
      expect(fs.statSync(path.join(tmpDir, 'keys.json')).mode & 0o777).toBe(0o600)
    })

    it('writes through a symlink to the file it points at', () => {
      const real = path.join(tmpDir, 'real-settings.json')
      fs.writeFileSync(real, '{}')
      fs.symlinkSync(real, path.join(tmpDir, 'settings.json'))

      storage.write('settings.json', { theme: 'dark' })

      expect(fs.lstatSync(path.join(tmpDir, 'settings.json')).isSymbolicLink()).toBe(true)
      expect(JSON.parse(fs.readFileSync(real, 'utf-8'))).toEqual({ theme: 'dark' })
    })

    it('creates the target of a symlink that points at a file not made yet', () => {
      const real = path.join(tmpDir, 'elsewhere', 'real-settings.json')
      fs.mkdirSync(path.dirname(real))
      fs.symlinkSync(path.join('elsewhere', 'real-settings.json'), path.join(tmpDir, 'settings.json'))
      expect(storage.read('settings.json', { theme: 'light' })).toEqual({ theme: 'light' })

      storage.write('settings.json', { theme: 'dark' })

      expect(fs.lstatSync(path.join(tmpDir, 'settings.json')).isSymbolicLink()).toBe(true)
      expect(JSON.parse(fs.readFileSync(real, 'utf-8'))).toEqual({ theme: 'dark' })
      expect(storage.read('settings.json', {})).toEqual({ theme: 'dark' })
    })

    it('follows a relative link from the real data directory when the directory is itself a link', () => {
      // data -> vol/swarm, and vol/swarm/settings.json -> ../shared/settings.json (not made yet)
      fs.mkdirSync(path.join(tmpDir, 'vol', 'swarm'), { recursive: true })
      fs.mkdirSync(path.join(tmpDir, 'vol', 'shared'))
      fs.symlinkSync(path.join('vol', 'swarm'), path.join(tmpDir, 'data'))
      fs.symlinkSync(path.join('..', 'shared', 'settings.json'), path.join(tmpDir, 'vol', 'swarm', 'settings.json'))
      const linked = new Storage(path.join(tmpDir, 'data'))

      linked.write('settings.json', { theme: 'dark' })

      expect(JSON.parse(fs.readFileSync(path.join(tmpDir, 'vol', 'shared', 'settings.json'), 'utf-8'))).toEqual({ theme: 'dark' })
      expect(fs.existsSync(path.join(tmpDir, 'shared'))).toBe(false)
      expect(linked.read('settings.json', {})).toEqual({ theme: 'dark' })
    })

    // Root may write anything, so the two permission cases only mean something for another user.
    const asUser = process.getuid?.() === 0 ? it.skip : it

    asUser('refuses a file that is read-only, and leaves it as it is', () => {
      const ro = path.join(tmpDir, 'ro.json')
      fs.writeFileSync(ro, '{"locked":true}', { mode: 0o444 })
      expect(() => storage.write('ro.json', {})).toThrow(/EACCES/)
      expect(fs.readFileSync(ro, 'utf-8')).toBe('{"locked":true}')
      expect(fs.readdirSync(tmpDir)).toEqual(['ro.json'])
    })

    asUser('writes in place, and says so once, when the directory does not allow a new file', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const sub = path.join(tmpDir, 'locked')
      fs.mkdirSync(sub)
      fs.writeFileSync(path.join(sub, 'f.json'), '{"n":0}')
      fs.chmodSync(sub, 0o555)
      try {
        storage.write('locked/f.json', { n: 1 })
        storage.write('locked/f.json', { n: 2 })
        expect(storage.read('locked/f.json', {})).toEqual({ n: 2 })
        expect(warn).toHaveBeenCalledTimes(1)
        expect(String(warn.mock.calls[0][0])).toContain('locked/f.json')
        // A file that does not exist yet cannot be made there, as before.
        expect(() => storage.write('locked/new.json', {})).toThrow(/EACCES/)
      } finally {
        fs.chmodSync(sub, 0o755)
      }
    })

    it('does not write in place when the failure is one an in-place write shares', () => {
      storage.write('harnesses.json', [{ id: 'h_one' }])
      const inPlace = vi.spyOn(fs, 'writeFileSync')
      vi.spyOn(fs, 'renameSync').mockImplementation(() => {
        throw Object.assign(new Error('no space left'), { code: 'ENOSPC', syscall: 'rename' })
      })
      expect(() => storage.write('harnesses.json', [])).toThrow(/no space left/)
      expect(inPlace).not.toHaveBeenCalled()
      vi.restoreAllMocks()
      expect(storage.read('harnesses.json', [])).toEqual([{ id: 'h_one' }])
    })
  })
})
