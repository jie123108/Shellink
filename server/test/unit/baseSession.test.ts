import { describe, expect, it } from 'vitest'
import { bus } from '../../src/core/events.js'
import { MockSession } from '../helpers/mockSession.js'
import { sleep } from '../helpers/wait.js'

describe('BaseSession state machine', () => {
  it('only lets one manual controller resize and restores the previous geometry', () => {
    const s = new MockSession({ id: 'sizes', cols: 160, rows: 42 })
    const a = {}, b = {}
    s.resizeFrom(a, 80, 18)
    expect(s.terminalSize).toEqual({ cols: 160, rows: 42 })
    s.setMode('MANUAL')
    s.resizeFrom(a, 80, 18)
    s.resizeFrom(b, 58, 11)
    s.releaseSize(b)
    expect(s.terminalSize).toEqual({ cols: 80, rows: 18 })
    s.releaseSize(a)
    expect(s.terminalSize).toEqual({ cols: 160, rows: 42 })
    s.resizeFrom(b, 58, 11)
    expect(s.terminalSize).toEqual({ cols: 58, rows: 11 })
    s.setMode('AUTO')
    expect(s.terminalSize).toEqual({ cols: 160, rows: 42 })
  })

  it('first prompt completes login -> WAITING_INPUT', async () => {
    const s = new MockSession({ id: 's5' })
    s.feed('welcome\n$ ')
    await sleep(250)
    expect(s.state).toBe('WAITING_INPUT')
  })

  it('does not complete a command on progress, a continuation prompt or a question', async () => {
    const s = new MockSession({ id: 'progress' })
    s.feed('shell$ ')
    await sleep(210)
    for (const line of ['50%', 'Copy 23.5% ', '> ', 'Username: ']) {
      s.feed('\n' + line)
      await sleep(210)
      expect(s.state, line).toBe('IDLE')
    }
    s.feed('\nCOMPLETE\nshell$ ')
    await sleep(210)
    expect(s.state).toBe('WAITING_INPUT')
  })

  it.each(['> ', '% ', 'user@host1% ', 'Router> '])('recognizes a primary prompt %j', async prompt => {
    const s = new MockSession({ id: 'primary-' + prompt })
    s.feed(prompt)
    await sleep(210)
    expect(s.state).toBe('WAITING_INPUT')
    s.feed('\nresult\n' + prompt)
    await sleep(210)
    expect(s.state).toBe('WAITING_INPUT')
  })

  it('keeps custom prompt matching authoritative', async () => {
    const s = new MockSession({ id: 'custom', promptRegex: '^50%$' })
    s.feed('50%')
    await sleep(210)
    expect(s.state).toBe('WAITING_INPUT')
  })

  it('after login, silence without prompt -> IDLE', async () => {
    const s = new MockSession({ id: 's6' })
    s.completeLoginPublic()
    s.feed('running...\nno prompt yet')
    await sleep(250)
    expect(s.state).toBe('IDLE')
  })

  it('waitForStable resolves on WAITING_INPUT', async () => {
    const s = new MockSession({ id: 's7' })
    const p = s.waitForStable(5_000)
    s.completeLoginPublic()
    s.feed('$ ')
    await sleep(250)
    const r = await p
    expect(r.timedOut).toBe(false)
    expect(r.state).toBe('WAITING_INPUT')
  })

  it('waitForStable times out', async () => {
    const s = new MockSession({ id: 's8' })
    const r = await s.waitForStable(50)
    expect(r.timedOut).toBe(true)
  })

  it('setMode emits once', () => {
    const modes: string[] = []
    const onMode = (e: { mode: string }) => modes.push(e.mode)
    bus.on('session.mode', onMode)
    try {
      const s = new MockSession({ id: 's9' })
      s.setMode('MANUAL')
      s.setMode('MANUAL')
      expect(modes).toEqual(['MANUAL'])
    } finally {
      bus.off('session.mode', onMode)
    }
  })

  it('close emits DISCONNECTED', () => {
    const s = new MockSession({ id: 's11' })
    s.close('bye')
    expect(s.state).toBe('DISCONNECTED')
  })
})
