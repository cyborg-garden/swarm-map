import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { AuditService } from '../audit'
import { Storage } from '../storage'
import fs from 'fs'
import path from 'path'
import os from 'os'

describe('AuditService', () => {
  let tmpDir: string
  let audit: AuditService

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-audit-'))
    const storage = new Storage(tmpDir)
    audit = new AuditService(storage)
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('appends and queries entries', () => {
    audit.append({ who: 'admin', what: 'restart', target: 'audrey' })
    audit.append({ who: 'admin', what: 'stop', target: 'cryptid' })
    const all = audit.query({})
    expect(all).toHaveLength(2)
    expect(all[0].what).toBe('stop')
    expect(all[1].what).toBe('restart')
  })

  it('filters by who', () => {
    audit.append({ who: 'admin', what: 'restart', target: 'audrey' })
    audit.append({ who: 'system', what: 'error', target: 'frontdesk' })
    const filtered = audit.query({ who: 'admin' })
    expect(filtered).toHaveLength(1)
    expect(filtered[0].who).toBe('admin')
  })

  it('filters by what', () => {
    audit.append({ who: 'admin', what: 'restart', target: 'audrey' })
    audit.append({ who: 'admin', what: 'stop', target: 'cryptid' })
    const filtered = audit.query({ what: 'restart' })
    expect(filtered).toHaveLength(1)
    expect(filtered[0].target).toBe('audrey')
  })

  it('returns empty array when no entries', () => {
    const result = audit.query({})
    expect(result).toEqual([])
  })
})

describe('AuditService parsed-log cache', () => {
  let tmpDir: string
  let file: string
  let audit: AuditService
  let reads: () => number

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-map-audit-cache-'))
    file = path.join(tmpDir, 'audit.jsonl')
    audit = new AuditService(new Storage(tmpDir))
    const spy = vi.spyOn(fs, 'readFileSync')
    reads = () => spy.mock.calls.filter(([p]) => p === file).length
  })

  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  const line = (what: string) => JSON.stringify({ ts: 1, who: 'admin', what, target: 't' }) + '\n'
  const whats = () => audit.query({}).map((e) => e.what)

  it('reads an unchanged file once', () => {
    audit.append({ who: 'admin', what: 'a', target: 't' })
    audit.append({ who: 'admin', what: 'b', target: 't' })
    for (let i = 0; i < 20; i++) expect(whats()).toEqual(['b', 'a'])
    expect(audit.query({ what: 'a' })).toHaveLength(1)
    expect(reads()).toBe(1)
  })

  it('answers with the same bytes as an uncached read', () => {
    audit.append({ who: 'admin', what: 'a', target: 't', meta: { n: 1, nested: { deep: [1, 2] } } })
    audit.append({ who: 'system', what: 'b', target: 'u' })
    const uncached = JSON.stringify(new Storage(tmpDir).readLines('audit.jsonl').reverse())
    expect(JSON.stringify(audit.query({}))).toBe(uncached)
    expect(JSON.stringify(audit.query({}))).toBe(uncached)
  })

  it('sees an append on the next read', () => {
    audit.append({ who: 'admin', what: 'a', target: 't' })
    expect(whats()).toEqual(['a'])
    audit.append({ who: 'admin', what: 'b', target: 't' })
    expect(whats()).toEqual(['b', 'a'])
    // Another process appends too (the launcher, a second server).
    fs.appendFileSync(file, line('c'))
    expect(whats()).toEqual(['c', 'b', 'a'])
    expect(reads()).toBe(3)
  })

  it('sees a truncated file', () => {
    fs.writeFileSync(file, line('a') + line('b') + line('c'))
    expect(whats()).toEqual(['c', 'b', 'a'])
    fs.writeFileSync(file, line('z'))
    expect(whats()).toEqual(['z'])
    fs.writeFileSync(file, '')
    expect(whats()).toEqual([])
  })

  it('sees a file replaced by one of the same size', () => {
    fs.writeFileSync(file, line('a'))
    expect(whats()).toEqual(['a'])
    // A rotation: the old log is moved away and a new one starts.
    fs.renameSync(file, file + '.1')
    fs.writeFileSync(file, line('b'))
    expect(whats()).toEqual(['b'])
  })

  it('reads again when only the modification time moves', () => {
    fs.writeFileSync(file, line('a'))
    expect(whats()).toEqual(['a'])
    fs.writeFileSync(file, line('b'))
    fs.utimesSync(file, new Date(2_000_000_000_000), new Date(2_000_000_000_000))
    expect(whats()).toEqual(['b'])
  })

  it('treats a missing file as an empty log, and reads it when it comes back', () => {
    expect(whats()).toEqual([])
    audit.append({ who: 'admin', what: 'a', target: 't' })
    expect(whats()).toEqual(['a'])
    fs.rmSync(file)
    expect(whats()).toEqual([])
    audit.append({ who: 'admin', what: 'b', target: 't' })
    expect(whats()).toEqual(['b'])
  })

  it('does not keep a log it could not parse', () => {
    fs.writeFileSync(file, line('a') + '{"ts":1,"who":')
    expect(whats()).toEqual([])
    expect(whats()).toEqual([])
    expect(reads()).toBe(2)
  })

  it('does not let a caller change what the next caller reads', () => {
    audit.append({ who: 'admin', what: 'a', target: 't' })
    audit.append({ who: 'admin', what: 'b', target: 't' })

    const first = audit.query({})
    first.reverse()
    first.sort(() => 1)
    first.push({ ts: 0, who: 'x', what: 'forged', target: 'x' })
    first.length = 0
    expect(whats()).toEqual(['b', 'a'])

    const entry = audit.query({})[0]
    expect(() => { entry.what = 'forged' }).toThrow(TypeError)
    expect(whats()).toEqual(['b', 'a'])
    expect(reads()).toBe(1)
  })
})
