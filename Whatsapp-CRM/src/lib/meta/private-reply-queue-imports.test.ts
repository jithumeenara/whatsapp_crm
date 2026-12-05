import { describe, expect, it, vi } from 'vitest'

// server.ts loads the private reply queue drain. Anything in its import
// graph that pulls in next/server crashes the server at start-up while the
// build still passes. This fails instead — including the send it imports
// on demand.
vi.mock('next/server', () => {
  throw new Error('next/server was imported from the server.ts private-reply-queue graph')
})

describe('the private reply queue drain stays loadable from server.ts', () => {
  it('neither the queue nor the send it loads imports next/server', async () => {
    await expect(import('./private-reply-queue')).resolves.toBeTruthy()
    await expect(import('./social-comments')).resolves.toBeTruthy()
  }, 120_000)
})
