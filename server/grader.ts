import { parentPort, workerData } from 'node:worker_threads'
import initSqlJs from 'sql.js'
import { handle } from '../src/engine/run'
import { findLesson } from './lessons'

const { lesson: id, code } = workerData as { lesson: string; code: string }
const { course, lesson } = findLesson(id)!
const SQL = course.track === 'sql' ? await initSqlJs() : undefined
parentPort!.postMessage({ started: true })
const { verdict } = handle(SQL, { track: course.track, seed: course.seed, code, grade: { solution: lesson.solution, check: lesson.check } })
parentPort!.postMessage({ verdict })
