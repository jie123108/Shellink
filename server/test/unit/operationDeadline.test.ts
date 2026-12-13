import { expect, it, vi } from 'vitest'
import { sessionManager } from '../../src/core/SessionManager.js'
import { OperationBudget } from '../../src/core/OperationBudget.js'
import { extractEchoProofMarker } from '../helpers/echoProofMarker.js'
import { MockSession } from '../helpers/mockSession.js'

it('never commits when the cumulative edit deadline passes before the candidate is ready', async () => {
  const s = new MockSession({ id: 'edit-deadline' })
  s.forceState('WAITING_INPUT')
  const write = s.write.bind(s)
  s.write = (command, opts) => {
    write(command, opts)
    const marker = extractEchoProofMarker(command)
    if (command.startsWith('/bin/sh ')) {
      setTimeout(() => s.feed('\nSP_EDIT:ok:1\n$ '), 350)
      return
    }
    const text = marker ?? (command.includes('SP_EDIT_ENGINE') ? 'SP_EDIT_ENGINE:sed' :
      command.includes('SP_DEC') ? 'SP_DEC:base64' : '')
    queueMicrotask(() => { s.feed(`\n${text}\n$ `); s.forceState('WAITING_INPUT') })
  }
  vi.useFakeTimers()
  try {
    const pending = expect(sessionManager.edit(s, '/tmp/edit', [{ oldText: 'a', newText: 'b' }], 250))
      .rejects.toMatchObject({ statusCode: 504 })
    await vi.advanceTimersByTimeAsync(700)
    await pending
  } finally {
    vi.useRealTimers()
  }
  expect(s.writes.some(w => w.startsWith('/bin/sh '))).toBe(true)
  expect(s.writes.some(w => w.includes('mv -f'))).toBe(false)
  expect(s.isInternal()).toBe(false)
})

it('keeps an already submitted commit queryable while waiting for its result', async () => {
  const s = new MockSession({ id: 'pending-rename' })
  const result = { ok: true as const, engine: 'python3' as const, path: '/tmp/edit', replaced: 1, durationMs: 150 }
  const spy = vi.spyOn(sessionManager.remoteEdit, 'edit').mockImplementation(async (_, __, ___, ____, _____, sent) => {
    sent!(10)
    await new Promise(r => setTimeout(r, 150))
    return result
  })
  try {
    const reason = await sessionManager.edit(s, result.path, [{ oldText: 'a', newText: 'b' }], 100)
      .then(() => null, err => err)
    expect(reason).toMatchObject({ statusCode: 504, details: { status: 'TIMED_OUT', jobId: expect.any(String) } })
    const job = await sessionManager.jobs.waitUntilTerminal(reason.details.jobId, 1000)
    expect(job).toMatchObject({ status: 'DONE', result })
    expect(spy).toHaveBeenCalledTimes(1)
  } finally {
    spy.mockRestore()
  }
})

it('limits a blocked transport drain and observes cancellation', async () => {
  const s = new MockSession({ id: 'blocked-drain' })
  s.drain = () => new Promise(() => {})
  await expect(new OperationBudget('Upload', 30).drain(s)).rejects.toMatchObject({ statusCode: 504 })
  const ctrl = new AbortController()
  const waiting = new OperationBudget('Upload', 5000, ctrl.signal).drain(s)
  ctrl.abort()
  await expect(waiting).rejects.toMatchObject({ statusCode: 499 })
})
