import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { parentPort, workerData } from 'node:worker_threads'
import initSqlJs from 'sql.js'
import { pgOptions } from '../src/engine/pg'
import { handle, type Engines } from '../src/engine/run'
import { findLesson } from './lessons'

// Nothing here ever needs to start a program, so make sure that nothing can.
for (const f of ['exec', 'execFile', 'execFileSync', 'execSync', 'fork', 'spawn', 'spawnSync'] as const)
  Object.assign(childProcess, { [f]: () => { throw new Error('Not allowed') } })
syncBuiltinESMExports()

const { lesson: id, code } = workerData as { lesson: string; code: string }
const { course, lesson } = findLesson(id)!
const engines: Engines = {}
if (course.track === 'sql') engines.SQL = await initSqlJs()
if (course.track === 'postgres') engines.pg = await (await import('@electric-sql/pglite')).PGlite.create(pgOptions)
parentPort!.postMessage({ started: true })
const { verdict } = await handle(engines, { track: course.track, seed: course.seed, code, grade: { solution: lesson.solution, check: lesson.check } })
parentPort!.postMessage({ verdict })
