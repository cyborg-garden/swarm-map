/**
 * A sign-out that could not end sessions on other devices sends the person
 * here with a notice. The dashboard cannot hold the message: its cookie is
 * already cleared, so its next request sends it to this page anyway.
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

let query = ''
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(query) }))

import LoginPage from './page'

describe('login page notice', () => {
  it('says sessions elsewhere are still open when asked to', async () => {
    query = 'notice=sessions-open'
    render(<LoginPage />)
    expect(await screen.findByRole('alert')).toHaveTextContent(/other devices could not be ended/)
  })

  it.each(['', 'notice=other', 'next=%2Fsettings'])('says nothing for %j', async (q) => {
    query = q
    render(<LoginPage />)
    await screen.findByPlaceholderText('Sign-in code or operator token')
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
