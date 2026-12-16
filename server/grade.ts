import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { Verdict } from '../src/engine/types'

export type Grade = (lesson: string, code: string) => Promise<Verdict>
const TIME_LIMIT = 4000
const START_LIMIT = 10_000
const stopped: Verdict = { pass: false, message: 'Your code did not finish', detail: 'This ran for more than 4 seconds and was stopped.' }

function once(lesson: string, code: string): Promise<Verdict> {
  return new Promise((resolve, reject) => {
    // Every answer gets its own worker, so one learner's code cannot affect the grading of another's.
    const w = new Worker(join(import.meta.dirname, 'grader.js'), {
      workerData: { lesson, code }, env: {}, resourceLimits: { maxOldGenerationSizeMb: 256 },
    })
    let timer = setTimeout(() => end(() => reject(new Error('The grader did not start'))), START_LIMIT)
    const end = (settle: () => void) => { clearTimeout(timer); w.removeAllListeners(); w.on('error', () => {}); void w.terminate(); settle() }
    w.on('message', (m: { started?: true; verdict?: Verdict }) => {
      if (m.verdict) return end(() => resolve(m.verdict!))
      clearTimeout(timer)
      timer = setTimeout(() => end(() => resolve(stopped)), TIME_LIMIT)
    })
    w.on('error', (e) => end(() => (e as NodeJS.ErrnoException).code === 'ERR_WORKER_OUT_OF_MEMORY' ? resolve({ ...stopped, detail: 'This used too much memory and was stopped.' }) : reject(e)))
    w.on('exit', () => end(() => reject(new Error('The grader stopped early'))))
  })
}

/** Grades a few answers at a time; the rest wait their turn. */
export function createGrader(parallel = 4): Grade {
  let busy = 0
  const waiting: (() => void)[] = []
  return async (lesson, code) => {
    if (busy >= parallel) await new Promise<void>((go) => waiting.push(go))
    else busy++
    try { return await once(lesson, code) } finally {
      const next = waiting.shift()
      if (next) next(); else busy--
    }
  }
}
