import { describe, expect, it } from 'vitest'
import { bus } from '../../src/core/events.js'
import { FileTransfer } from '../../src/core/FileTransfer.js'
import { SessionOpLock } from '../../src/core/SessionOpLock.js'
import { extractEchoProofMarker } from '../helpers/echoProofMarker.js'
import { MockSession } from '../helpers/mockSession.js'

describe('FileTransfer upload scripted', () => {
  it.each(['base64', 'openssl', 'python3', 'xxd'] as const)(
    'uploads via %s codec',
    async (codecName) => {
      const sessionId = `up-${codecName}`
      const stored: Array<{ seq: number; plain: string }> = []
      const onData = (e: { sessionId: string; seq: number; direction: string; plain: string }) => {
        if (e.sessionId === sessionId && e.direction === 'output') {
          stored.push({ seq: e.seq, plain: e.plain })
        }
      }
      bus.on('session.data', onData)
      const historySource = {
        history(_id: string, since = 0) {
          const parts = stored.filter((c) => c.seq > since)
          return {
            cursor: parts.length ? parts[parts.length - 1]!.seq : since,
            text: parts.map((c) => c.plain).join(''),
          }
        },
      }
      const ft = new FileTransfer(historySource, new SessionOpLock())
      const s = new MockSession({ id: sessionId })
      s.forceState('WAITING_INPUT')
      s.resize = () => {}

      const data = Buffer.from('hi')
      const encoded = codecName === 'xxd' ? data.toString('hex') : data.toString('base64')
      let echoRestored = false
      const origWrite = s.write.bind(s)
      s.write = (chunk: string, opts?) => {
        origWrite(chunk, opts)
        if (chunk.includes('SP_CODEC') || chunk.includes('command -v base64')) {
          queueMicrotask(() => s.feed(`SP_CODEC:${codecName}\n$ `))
          return
        }
        if (chunk.includes('stty echo')) {
          // SIGWINCH or the preceding mv can redraw the old prompt first.
          queueMicrotask(() => { s.feed('$ '); s.forceState('WAITING_INPUT') })
          setTimeout(() => {
            echoRestored = true
            s.feed('\n' + extractEchoProofMarker(chunk) + '\n$ ')
            s.forceState('WAITING_INPUT')
          }, 60)
          return
        }
        if (chunk.includes('stty cols') || chunk.includes('stty -echo')) {
          queueMicrotask(() => s.feed('$ '))
          return
        }
        if (chunk.includes('SP_SZ')) {
          queueMicrotask(() => s.feed(`SP_SZ:${encoded.length}\n$ `))
          return
        }
        if (chunk.includes("printf '\\n%s%s\\n'")) {
          const marker = extractEchoProofMarker(chunk)
          if (marker) {
            queueMicrotask(() => s.feed(`${marker}\n$ `))
            return
          }
        }
        if (chunk.includes('SP_UP')) {
          queueMicrotask(() => { s.feed(`SP_UP:${data.length}\n$ `); s.forceState('WAITING_INPUT') })
        }
      }

      try {
        const meta = await ft.upload(s, '/tmp/u.txt', data, { timeoutMs: 5_000 })
        expect(echoRestored).toBe(true)
        expect(s.state).toBe('WAITING_INPUT')
        expect(s.isInternal()).toBe(false)
        expect(s.recentOutput()).not.toContain('SP_READY_')
        expect(meta.size).toBe(2)
        expect(meta.codec).toBe(codecName)
      } finally {
        bus.off('session.data', onData)
      }
    },
  )
})
