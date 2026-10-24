import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import { JobId } from '@deepseek-ai/dsh-jobs'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { startBackgroundJob } from '../src/harnessJobs.js'
import { pollDaemonJob } from '../src/jobs.js'
import type { DaemonJobSnapshot, ExecStatusResult, RpcClient } from '../src/types.js'

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
})

function snapshot(status: DaemonJobSnapshot['status'], output = ''): ExecStatusResult {
  return {
    job: {
      id: 'daemon-1', sessionId: 'remote-1', kind: 'exec', command: 'uname',
      remotePath: null, startSeq: 0, startedAt: 0, endedAt: status === 'RUNNING' ? null : 1,
      timeoutMs: 20_000, status, state: 'WAITING_INPUT', error: null, result: null,
    },
    output, cursor: 1, done: status !== 'RUNNING' && status !== 'TIMED_OUT',
  }
}

function setup(controller = true) {
  const ctx = new Context()
  const ownerCtx = new Context()
  contexts.push(ownerCtx, ctx)
  const append = vi.fn()
  const agent = { id: SessionId('owner-1'), ctx: ownerCtx, session: { append } }
  ctx.provide('agents', { get: (id: string) => id === agent.id ? agent : undefined })
  const jobs = new LocalJobRegistry(ctx, LocalJobRegistry.Config({}))
  if (controller) jobs.attachController('test')
  let pending: ((status: ExecStatusResult) => void) | undefined
  const replies: ExecStatusResult[] = []
  const respond = (status: ExecStatusResult) => {
    if (pending) {
      const resolve = pending
      pending = undefined
      resolve(status)
    } else replies.push(status)
  }
  const request = vi.fn(async (method: string) => {
    if (method === 'sessions.execCancel') {
      respond(snapshot('CANCELED'))
      return snapshot('CANCELED').job
    }
    if (method !== 'sessions.execStatus') throw new Error(method)
    if (replies.length) return replies.shift()!
    return new Promise<ExecStatusResult>(resolve => { pending = resolve })
  })
  const client = { request } as unknown as RpcClient
  ctx.provide('shellink', {
    pollJob: (id: string, since: number, onOutput: (text: string) => void) => (
      pollDaemonJob(client, id, since, onOutput, 100)
    ),
  })
  const exec = {
    agent, callId: 'nested-call', rootCallId: 'root-call', signal: new AbortController().signal,
  } as unknown as ToolRunContext
  const start = vi.fn(async () => ({ jobId: 'daemon-1', startSeq: 0 }))
  return { ctx, jobs, agent, ownerCtx, exec, start, respond, request, append }
}

describe('Harness 0.2.1 job registry integration', () => {
  it('streams output once, fences ownership, and records nested call identity', async () => {
    const { ctx, jobs, agent, exec, start, respond, append } = setup()
    const id = JobId(startBackgroundJob(ctx, exec, 'uname', start))
    respond(snapshot('RUNNING', 'first\n'))
    await vi.waitFor(() => expect(jobs.readAt(id, 0, agent.id).chunks.map(c => c.text).join('')).toBe('first\n'))
    expect(() => jobs.read(id, SessionId('another-owner'))).toThrow()
    respond(snapshot('DONE', 'last\n'))
    expect((await jobs.wait(id, 1000, agent.id)).status).toBe('completed')
    const read = jobs.read(id, agent.id)
    expect(read.chunks.map(c => c.text).join('')).toBe('first\nlast\n')
    expect(read.result).toBeUndefined()
    expect(jobs.read(id, agent.id).chunks).toEqual([])
    expect(append).toHaveBeenCalledWith('job/registered', expect.objectContaining({
      owner: agent.id, toolCall: { callId: 'nested-call', rootCallId: 'root-call' },
    }))
  })

  it('rejects missing controllers before starting any remote work', () => {
    const { ctx, exec, start } = setup(false)
    expect(() => startBackgroundJob(ctx, exec, 'uname', start)).toThrow(/no job controller/)
    expect(start).not.toHaveBeenCalled()
  })

  it('reports startup failures through the registered job', async () => {
    const { ctx, jobs, agent, exec } = setup()
    const id = JobId(startBackgroundJob(ctx, exec, 'uname', async () => { throw new Error('daemon down') }))
    expect(await jobs.wait(id, 1000, agent.id)).toMatchObject({ status: 'failed', detail: 'daemon down' })
  })

  it('contains polling failures in a failed job outcome', async () => {
    const { ctx, jobs, agent, exec, start, request } = setup()
    request.mockRejectedValueOnce(new Error('socket disconnected'))
    const id = JobId(startBackgroundJob(ctx, exec, 'uname', start))
    expect(await jobs.wait(id, 1000, agent.id)).toMatchObject({ status: 'failed', detail: 'socket disconnected' })
  })

  it('cancels a job killed while its remote start is still pending', async () => {
    const { ctx, jobs, agent, exec, request } = setup()
    let finishStart!: (value: { jobId: string; startSeq: number }) => void
    let taskSignal: AbortSignal | undefined
    const id = JobId(startBackgroundJob(ctx, exec, 'uname', signal => {
      taskSignal = signal
      return new Promise(resolve => { finishStart = resolve })
    }))
    jobs.kill(id, agent.id)
    expect(taskSignal?.aborted).toBe(true)
    finishStart({ jobId: 'daemon-1', startSeq: 0 })
    expect((await jobs.wait(id, 1000, agent.id)).status).toBe('killed')
    expect(request.mock.calls.filter(([method]) => method === 'sessions.execCancel')).toHaveLength(1)
  })

  it('keeps published work alive when the outer call is aborted', async () => {
    const { ctx, jobs, agent, exec, start, respond } = setup()
    const outer = new AbortController()
    const id = JobId(startBackgroundJob(ctx, { ...exec, signal: outer.signal }, 'uname', start))
    outer.abort()
    respond(snapshot('DONE', 'still running independently'))
    expect((await jobs.wait(id, 1000, agent.id)).status).toBe('completed')
  })

  it('cancels owned work when its agent is disposed', async () => {
    const { ctx, ownerCtx, exec, start, request } = setup()
    startBackgroundJob(ctx, exec, 'uname', start)
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith('sessions.execStatus', expect.anything()))
    await ownerCtx.fiber.dispose()
    expect(request).toHaveBeenCalledWith('sessions.execCancel', { jobId: 'daemon-1' })
  })

  it('reports failed remote cancellation instead of claiming the work was killed', async () => {
    const { ctx, jobs, agent, exec, start, request, respond } = setup()
    const id = JobId(startBackgroundJob(ctx, exec, 'uname', start))
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith('sessions.execStatus', expect.anything()))
    request.mockRejectedValueOnce(new Error('cancel unreachable'))
    jobs.kill(id, agent.id)
    respond(snapshot('RUNNING'))
    expect(await jobs.wait(id, 1000, agent.id)).toMatchObject({ status: 'failed', detail: 'cancel unreachable' })
  })
})
