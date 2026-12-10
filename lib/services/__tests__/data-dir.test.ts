// @vitest-environment node
/**
 * The data-folder resolver: where state lives, and where compose files live.
 * Every case passes its own environment, so nothing here depends on the
 * DATA_DIR the test runner sets.
 */
import { describe, it, expect } from 'vitest'
import os from 'os'
import path from 'path'
import { ConfigService } from '../config'
import { Storage } from '../storage'
import fs from 'fs'
import {
  DATA_DIR,
  defaultDataDirSetting,
  resolveComposeBaseDir,
  resolveComposeRoot,
  resolveDataDir,
} from '../data-dir'

const HOME = os.homedir()
const DEFAULT = path.join(HOME, '.hermes-swarm-map')

describe('resolveDataDir', () => {
  it('is the default folder in the home directory when DATA_DIR is not set', () => {
    expect(resolveDataDir({})).toBe(DEFAULT)
    expect(resolveDataDir({ DATA_DIR: '' })).toBe(DEFAULT)
  })

  it('is DATA_DIR when that is set, with ~ expanded', () => {
    expect(resolveDataDir({ DATA_DIR: '/srv/swarm-map' })).toBe('/srv/swarm-map')
    expect(resolveDataDir({ DATA_DIR: '~/elsewhere' })).toBe(path.join(HOME, 'elsewhere'))
  })

  it('is absolute for a relative DATA_DIR: the folder the state files open from the working directory', () => {
    for (const rel of ['./data', 'data', 'data/']) {
      expect(resolveDataDir({ DATA_DIR: rel })).toBe(path.join(process.cwd(), 'data'))
    }
    // The compose root and the default for settings.dataDir follow it.
    const env = { DATA_DIR: './data' }
    expect(path.isAbsolute(resolveComposeBaseDir(undefined, env))).toBe(true)
    expect(resolveComposeBaseDir({}, env)).toBe(path.join(process.cwd(), 'data', 'compose'))
    expect(defaultDataDirSetting(env)).toBe(path.join(process.cwd(), 'data'))
  })

  it('reads the process environment by default, and DATA_DIR is that answer', () => {
    expect(DATA_DIR).toBe(resolveDataDir(process.env))
  })
})

describe('resolveComposeRoot', () => {
  it('with no DATA_DIR, an install that stores the default keeps the default folder', () => {
    // What settings.json holds after onboarding on a default install.
    expect(resolveComposeRoot({ dataDir: '~/.hermes-swarm-map' }, {})).toBe(DEFAULT)
    expect(resolveComposeBaseDir({ dataDir: '~/.hermes-swarm-map' }, {})).toBe(path.join(DEFAULT, 'compose'))
  })

  it('with no DATA_DIR and nothing stored, it is the default folder', () => {
    for (const settings of [undefined, null, {}, { dataDir: '' }, { dataDir: 42 }]) {
      expect(resolveComposeRoot(settings, {})).toBe(DEFAULT)
    }
  })

  it('a stored path wins, with or without DATA_DIR, so existing compose files stay put', () => {
    for (const env of [{}, { DATA_DIR: '/srv/state' }]) {
      expect(resolveComposeRoot({ dataDir: '/mnt/compose-home' }, env)).toBe('/mnt/compose-home')
      expect(resolveComposeRoot({ dataDir: '~/agents' }, env)).toBe(path.join(HOME, 'agents'))
      // An install that ran with DATA_DIR and stored the home default keeps
      // its compose files under the home default.
      expect(resolveComposeRoot({ dataDir: '~/.hermes-swarm-map' }, env)).toBe(DEFAULT)
    }
  })

  it('with DATA_DIR and nothing stored, compose files sit beside the state files', () => {
    const env = { DATA_DIR: '/srv/state' }
    for (const settings of [undefined, null, {}, { dataDir: '' }]) {
      expect(resolveComposeRoot(settings, env)).toBe('/srv/state')
      expect(resolveComposeBaseDir(settings, env)).toBe('/srv/state/compose')
    }
  })
})

describe('the default for settings.dataDir', () => {
  it('is the home default, written with ~, when DATA_DIR is not set', () => {
    expect(defaultDataDirSetting({})).toBe('~/.hermes-swarm-map')
    expect(resolveComposeRoot({ dataDir: defaultDataDirSetting({}) }, {})).toBe(resolveDataDir({}))
  })

  it('is DATA_DIR when that is set', () => {
    expect(defaultDataDirSetting({ DATA_DIR: '/srv/state' })).toBe('/srv/state')
    expect(defaultDataDirSetting({ DATA_DIR: '~/x' })).toBe(path.join(HOME, 'x'))
  })

  it('is what an install with no settings.json reports, and it resolves to the data folder', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'data-dir-settings-'))
    try {
      const settings = new ConfigService(new Storage(dir)).getSettings()
      expect(settings.dataDir).toBe(defaultDataDirSetting())
      expect(resolveComposeRoot(settings)).toBe(resolveDataDir())
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('leaves a stored settings.dataDir as it is', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'data-dir-settings-'))
    try {
      const storage = new Storage(dir)
      storage.write('settings.json', { hermesDir: '/h', dataDir: '/mnt/compose-home', theme: 'light', composeFiles: [] })
      const config = new ConfigService(storage)
      expect(config.getSettings().dataDir).toBe('/mnt/compose-home')
      config.updateSettings({ theme: 'dark' })
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf-8')).dataDir).toBe('/mnt/compose-home')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
