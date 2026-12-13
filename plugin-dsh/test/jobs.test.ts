import { describe, expect, it, vi } from 'vitest'
import { pollDaemonJob, waitForDaemonJob } from '../src/jobs.js'
import type { DaemonJobSnapshot, ExecStatusResult, RpcClient } from '../src/types.js'

function job(status: DaemonJobSnapshot['status'], id = 'job1'): DaemonJobSnapshot {
  return {
    id,
    sessionId: 's1',
    kind: 'exec',
    command: 'uname',
    remotePath: null,
    startSeq: 1,
    startedAt: 0,
    endedAt: status === 'RUNNING' || status === 'TIMED_OUT' ? null : 1,
    timeoutMs: 20_000,
    status,
    state: 'WAITING_INPUT',
    error: status === 'FAILED' ? 'boom' : null,
    result: null,
  }
}

function mockStatusClient(replies: ExecStatusResult[]): RpcClient {
  let index = 0
  return {
    request: async (method) => {
      if (method === 'sessions.execCancel') return job('CANCELED')
      if (method !== 'sessions.execStatus') throw new Error(method)
      const current = replies[Math.min(index, replies.length - 1)]!
      if (index < replies.length - 1) index++
      return current
    },
    subscribe: async () => {
      throw new Error('unused')
    },
    close: () => undefined,
  }
}

describe('pollDaemonJob', () => {
  it('suppresses download protocol traffic from older daemons, including the final poll', async () => {
    const client = mockStatusClient([
      { job: { ...job('DONE'), kind: 'download' }, output: 'SPB_token\nYWJj\nSPE_token', cursor: 2, done: true },
    ])
    const output = vi.fn()
    await pollDaemonJob(client, 'job1', 1, output).done
    expect(output).not.toHaveBeenCalled()
    expect((await waitForDaemonJob(client, 'job1', 1)).output).toBe('')
  })

  it('drains remaining pages even after a job has settled', async () => {
    const client = mockStatusClient([
      { job: job('DONE'), output: 'page 1', cursor: 10001, done: true, hasMore: true },
      { job: job('DONE'), output: 'page 2', cursor: 10002, done: true, hasMore: false },
    ])
    const chunks: string[] = []
    await pollDaemonJob(client, 'job1', 1, text => chunks.push(text), 1).done
    expect(chunks).toEqual(['page 1', 'page 2'])
  })

  it('does not settle on TIMED_OUT and continues until DONE', async () => {
    const client = mockStatusClient([
      { job: job('TIMED_OUT'), output: 'partial\n', cursor: 2, done: false },
      { job: job('DONE'), output: 'rest\n', cursor: 3, done: true },
    ])
    const chunks: string[] = []
    const hooks = pollDaemonJob(client, 'job1', 1, text => { chunks.push(text) }, 1)
    const result = await hooks.done
    expect(result.status).toBe('completed')
    expect(chunks).toEqual(['partial\n', 'rest\n'])
  })

  it('maps CANCELED to killed and FAILED to failed', async () => {
    const canceled = pollDaemonJob(mockStatusClient([
      { job: job('CANCELED'), output: '', cursor: 1, done: true },
    ]), 'job1', 1, () => undefined, 1)
    expect((await canceled.done).status).toBe('killed')

    const failed = pollDaemonJob(mockStatusClient([
      { job: job('FAILED'), output: '', cursor: 1, done: true },
    ]), 'job1', 1, () => undefined, 1)
    expect(await failed.done).toMatchObject({ status: 'failed', detail: 'boom' })
  })

  it('cancel stops polling and requests execCancel', async () => {
    let canceled = false
    const client: RpcClient = {
      request: async (method) => {
        if (method === 'sessions.execCancel') {
          canceled = true
          return job('CANCELED')
        }
        return { job: job('RUNNING'), output: '', cursor: 1, done: false }
      },
      subscribe: async () => { throw new Error('unused') },
      close: () => undefined,
    }
    const hooks = pollDaemonJob(client, 'job1', 1, () => undefined, 5)
    hooks.cancel()
    expect((await hooks.done).status).toBe('killed')
    expect(canceled).toBe(true)
  })

  it('pushes output to the ring without retaining a second copy', async () => {
    const append = vi.fn()
    const hooks = pollDaemonJob(mockStatusClient([
      { job: job('RUNNING'), output: 'first', cursor: 2, done: false },
      { job: job('DONE'), output: 'last', cursor: 3, done: true },
    ]), 'job1', 1, append, 1)
    expect(await hooks.done).toEqual({ status: 'completed' })
    expect(append.mock.calls).toEqual([['first'], ['last']])
  })

  it('propagates RPC failures to the foreground caller or background adapter', async () => {
    const client = mockStatusClient([])
    client.request = async () => { throw new Error('socket disconnected') }
    const hooks = pollDaemonJob(client, 'job1', 1, () => undefined, 1)
    await expect(hooks.done).rejects.toThrow('socket disconnected')
  })

  it('waits for the cancellation RPC and sends it only once', async () => {
    let ack!: () => void
    const request = vi.fn(async (method: string) => {
      if (method === 'sessions.execCancel') await new Promise<void>(resolve => { ack = resolve })
      return { job: job('RUNNING'), output: '', cursor: 1, done: false }
    })
    const client = { request } as unknown as RpcClient
    const hooks = pollDaemonJob(client, 'job1', 1, () => undefined, 1)
    hooks.cancel()
    hooks.cancel()
    let finished = false
    void hooks.done.then(() => { finished = true })
    await Promise.resolve()
    expect(finished).toBe(false)
    ack()
    expect(await hooks.done).toMatchObject({ status: 'killed' })
    expect(request.mock.calls.filter(([method]) => method === 'sessions.execCancel')).toHaveLength(1)
    hooks.cancel()
    expect(request.mock.calls.filter(([method]) => method === 'sessions.execCancel')).toHaveLength(1)
  })

  it('reports cancellation RPC failures without leaving a rejected promise', async () => {
    const client = mockStatusClient([{ job: job('RUNNING'), output: '', cursor: 1, done: false }])
    const request = client.request
    client.request = async (method, ...args) => {
      if (method === 'sessions.execCancel') throw new Error('cancel failed')
      return request(method, ...args)
    }
    const hooks = pollDaemonJob(client, 'job1', 1, () => undefined, 1)
    hooks.cancel()
    await expect(hooks.done).rejects.toThrow('cancel failed')
  })
})

describe('waitForDaemonJob', () => {
  it('returns the settled snapshot', async () => {
    const client = mockStatusClient([
      { job: job('DONE'), output: 'ok', cursor: 2, done: true },
    ])
    const result = await waitForDaemonJob(client, 'job1', 1)
    expect(result.job.status).toBe('DONE')
    expect(result.output).toContain('ok')
  })

  it('falls back to the last status output when the buffer is empty', async () => {
    const client = mockStatusClient([
      { job: job('DONE'), output: '', cursor: 2, done: true },
      { job: job('DONE'), output: 'from-last', cursor: 2, done: true },
    ])
    const result = await waitForDaemonJob(client, 'job1', 1)
    expect(result.output).toBe('from-last')
  })

  it('uses the job status as the failed detail when error is missing', async () => {
    const failed = pollDaemonJob(mockStatusClient([
      { job: { ...job('FAILED'), error: null }, output: '', cursor: 1, done: true },
    ]), 'job1', 1, () => undefined, 1)
    expect(await failed.done).toMatchObject({ status: 'failed', detail: 'FAILED' })
  })

  it('cancels when the abort signal fires', async () => {
    const client = mockStatusClient([
      { job: job('RUNNING'), output: 'partial', cursor: 1, done: false },
    ])
    const ac = new AbortController()
    const pending = waitForDaemonJob(client, 'job1', 1, ac.signal)
    ac.abort()
    const result = await pending
    expect(result.job.status).toBe('RUNNING')
  })

  it('cancels an already-started job when the signal was aborted before waiting', async () => {
    const client = mockStatusClient([
      { job: job('RUNNING'), output: '', cursor: 1, done: false },
    ])
    const request = vi.spyOn(client, 'request')
    await waitForDaemonJob(client, 'job1', 1, AbortSignal.abort())
    expect(request).toHaveBeenCalledWith('sessions.execCancel', { jobId: 'job1' })
  })
})
