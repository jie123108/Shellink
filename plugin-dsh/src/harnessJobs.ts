/** Background jobs using the Harness output-ring API. */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JobPollHooks } from './jobs.js'
import { formatRpcError } from './errors.js'

/** Admit work before starting daemon operations; published jobs own their cancellation. */
export function startBackgroundJob(
  ctx: Context,
  exec: ToolRunContext,
  label: string,
  start: (signal: AbortSignal) => Promise<{ jobId: string; startSeq: number }>,
): string {
  exec.signal.throwIfAborted()
  const jobs = ctx.get('jobs')
  if (jobs === undefined) {
    throw new Error('background jobs unavailable: load @deepseek-ai/dsh-jobs-local and @deepseek-ai/dsh-tool-jobs')
  }

  return String(jobs.start({
    kind: 'shellink',
    label,
    ...exec.agent ? { owner: exec.agent.id } : {},
    toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
    run: job => {
      const controller = new AbortController()
      let polling: JobPollHooks | undefined
      const done = (async () => {
        const started = await start(controller.signal)
        polling = ctx.shellink.pollJob(started.jobId, started.startSeq, text => job.append(text, { channel: 'stdout' }))
        if (controller.signal.aborted) polling.cancel()
        return await polling.done
      })().catch(error => ({
        status: controller.signal.aborted && polling === undefined ? 'killed' as const : 'failed' as const,
        detail: formatRpcError(error),
      }))
      return {
        cancel: reason => {
          controller.abort(reason)
          polling?.cancel(reason)
        },
        done,
      }
    },
  }))
}
