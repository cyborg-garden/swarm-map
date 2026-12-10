// @vitest-environment node
/**
 * The onboarding check reads settings.json from the data folder the server
 * opened (lib/services/data-dir.ts), the same file ConfigService writes.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import fs from 'fs'
import path from 'path'
import { DATA_DIR } from '@/lib/services/data-dir'

const redirect = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ redirect }))
vi.mock('@/components/shell/sidebar', () => ({ Sidebar: () => null, MobileNav: () => null }))
vi.mock('@/components/shell/topbar', () => ({ Topbar: () => null }))

import DashboardLayout from './layout'

const settingsFile = path.join(DATA_DIR, 'settings.json')

describe('the dashboard onboarding check', () => {
  beforeEach(() => {
    redirect.mockClear()
    fs.mkdirSync(DATA_DIR, { recursive: true })
    fs.rmSync(settingsFile, { force: true })
  })

  it('sends a data folder with no settings.json to setup', () => {
    DashboardLayout({ children: null })
    expect(redirect).toHaveBeenCalledWith('/setup')
  })

  it('sends a data folder that is not onboarded to setup', () => {
    fs.writeFileSync(settingsFile, JSON.stringify({ onboarded: false }))
    DashboardLayout({ children: null })
    expect(redirect).toHaveBeenCalledWith('/setup')
  })

  it('shows the dashboard once settings.json in the data folder says onboarded', () => {
    fs.writeFileSync(settingsFile, JSON.stringify({ onboarded: true }))
    DashboardLayout({ children: null })
    expect(redirect).not.toHaveBeenCalled()
  })
})
