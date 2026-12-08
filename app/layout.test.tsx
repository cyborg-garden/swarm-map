/**
 * A toast() only shows if a Toaster is mounted. The app calls toast() in
 * well over a hundred places and mounts the Toaster in exactly one: the root
 * layout. Without it every "saved", "failed" and "copied" is silent.
 */
import { describe, it, expect, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('next/font/google', () => ({
  Inter: () => ({ variable: 'font-inter' }),
  JetBrains_Mono: () => ({ variable: 'font-mono' }),
}))
vi.mock('@/components/auth/auth-guard', () => ({ AuthGuard: () => null }))
vi.mock('@/components/ui/sonner', () => ({ Toaster: () => <div data-testid="toaster" /> }))
vi.mock('./globals.css', () => ({}))

import RootLayout from './layout'

describe('root layout', () => {
  it('mounts the toast container once, beside the page', () => {
    const html = renderToStaticMarkup(<RootLayout><main>page</main></RootLayout>)
    expect(html.match(/data-testid="toaster"/g)).toHaveLength(1)
    expect(html).toContain('<main>page</main>')
  })
})
