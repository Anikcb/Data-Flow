import type { RunReply } from './types'
import type { RunRequest } from './run'

const TIME_LIMIT = 4000
let worker: Worker | undefined
let queue: Promise<unknown> = Promise.resolve()

const failure = (error: string): RunReply => ({
  execution: { steps: [], error, outcome: { result: null, state: null } },
  verdict: { pass: false, message: 'Your code did not finish', detail: error },
})

function once(request: RunRequest): Promise<RunReply> {
  return new Promise((resolve) => {
    const w = (worker ??= new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' }))
    let timer: ReturnType<typeof setTimeout> | undefined
    const done = (reply: RunReply, kill = false) => {
      clearTimeout(timer)
      if (kill) { w.terminate(); worker = undefined }
      resolve(reply)
    }
    w.onmessage = ({ data }) => {
      // Count only the learner's code, not the time taken to load the database.
      if (data.started) timer = setTimeout(() => done(failure('This ran for more than 4 seconds and was stopped. Look for a join with no condition, or recursion that never ends.'), true), TIME_LIMIT)
      else if (data.reply) done(data.reply)
      else done(failure(`The sandbox could not run this: ${data.failed}`))
    }
    w.onerror = () => done(failure('The database could not be loaded. Check your connection and reload the page.'), true)
    w.postMessage(request)
  })
}

/** Runs code off the main thread, one request at a time. */
export function run(request: RunRequest): Promise<RunReply> {
  const next = queue.then(() => once(request))
  queue = next
  return next
}
