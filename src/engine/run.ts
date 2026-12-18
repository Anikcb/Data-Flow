import type { PGlite } from '@electric-sql/pglite'
import type { SqlJsStatic } from 'sql.js'
import type { Check, Execution, RunReply, Track } from './types'
import { runPg } from './pg'
import { runSql } from './sql'
import { runMongo, type MongoSeed } from './mongo'
import { runRedis } from './redis'
import { judge } from './check'

export interface RunRequest {
  track: Track
  seed: string | MongoSeed
  code: string
  /** Present when the learner submits; absent for a plain run. */
  grade?: { solution: string; check: Check }
}

/** The databases that have to be loaded before use. Only the one a track needs has to be there. */
export interface Engines { SQL?: SqlJsStatic; pg?: PGlite }

export async function execute({ SQL, pg }: Engines, track: Track, seed: string | MongoSeed, code: string): Promise<Execution> {
  if (track === 'sql') return runSql(SQL!, seed as string, code)
  if (track === 'postgres') return runPg(pg!, seed as string, code)
  if (track === 'mongo') return runMongo(seed as MongoSeed, code)
  return runRedis(seed as string, code)
}

export async function handle(engines: Engines, r: RunRequest): Promise<RunReply> {
  const execution = await execute(engines, r.track, r.seed, r.code)
  if (!r.grade) return { execution }
  if (execution.error) return { execution, verdict: { pass: false, message: 'Your code has an error', detail: execution.error } }
  const { solution, check } = r.grade
  const probe = check.probe ? `;\n${check.probe}` : ''
  const want = await execute(engines, r.track, r.seed, solution + probe)
  const got = probe ? await execute(engines, r.track, r.seed, r.code + probe) : execution
  if (got.error) return { execution, verdict: { pass: false, message: 'Not quite yet', detail: got.error } }
  return { execution, verdict: judge(r.code, check, got.outcome, want.outcome) }
}
