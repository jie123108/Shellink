import { DAEMON_JOB_SETTLED, type DaemonJobSnapshot, type ExecStatusResult, type RpcClient } from './types.js'

export interface JobPollHooks {
  cancel(reason?: string): void
  done: Promise<{ status: 'completed' | 'killed' | 'failed'; detail?: string }>
}

/** Poll until settlement and stream output; RPC failures reject. TIMED_OUT is not settled. */
export function pollDaemonJob(client: RpcClient, jobId: string, startSeq: number, onOutput: (text: string) => void, waitMs = 20_000): JobPollHooks {
  let cursor = startSeq
  let canceled = false
  let finished = false
  let cancellation: Promise<unknown> | undefined

  const done = (async () => {
    while (!canceled) {
      const status = await client.request<ExecStatusResult>('sessions.execStatus', { jobId, since: cursor, waitMs })
      if (status.job.kind === 'exec' && status.output) {
        onOutput(status.output)
      }
      if (status.hasMore && status.cursor > cursor) {
        cursor = status.cursor
        continue
      }
      cursor = status.cursor
      if (status.done || DAEMON_JOB_SETTLED.has(status.job.status)) {
        return outcomeOf(status.job)
      }
    }
    return { status: 'killed' as const }
  })().finally(async () => {
    // A pending cancellation RPC is still owned work even if polling won the race.
    try { await cancellation } finally { finished = true }
  })

  return {
    cancel: () => {
      if (canceled || finished) return
      canceled = true
      cancellation = client.request('sessions.execCancel', { jobId })
      // The poller's done promise reports this failure after both requests settle.
      void cancellation.catch(() => undefined)
    },
    done,
  }
}

/** Wait for a daemon job to settle and return the accumulated output. */
export async function waitForDaemonJob(
  client: RpcClient,
  jobId: string,
  startSeq: number,
  signal?: AbortSignal,
): Promise<{ job: DaemonJobSnapshot; output: string }> {
  let output = ''
  const hooks = pollDaemonJob(client, jobId, startSeq, text => { output += text })
  const abort = () => hooks.cancel('aborted')
  signal?.addEventListener('abort', abort, { once: true })
  if (signal?.aborted) abort()
  try {
    await hooks.done
    const last = await client.request<ExecStatusResult>('sessions.execStatus', { jobId, since: 0, waitMs: 0 })
    return { job: last.job, output: last.job.kind === 'exec' ? output || last.output : '' }
  } finally {
    signal?.removeEventListener('abort', abort)
  }
}

function outcomeOf(job: DaemonJobSnapshot): { status: 'completed' | 'killed' | 'failed'; detail?: string } {
  if (job.status === 'DONE') return { status: 'completed' }
  if (job.status === 'CANCELED') return { status: 'killed' }
  return { status: 'failed', detail: job.error ?? job.status }
}
