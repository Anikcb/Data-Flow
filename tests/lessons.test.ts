import { beforeAll, describe, expect, it } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import initSqlJs from 'sql.js'
import { courses } from '../src/content'
import { pgOptions } from '../src/engine/pg'
import { execute, handle, type Engines } from '../src/engine/run'

const engines: Engines = {}
beforeAll(async () => { [engines.SQL, engines.pg] = await Promise.all([initSqlJs(), PGlite.create(pgOptions)]) })

for (const course of courses) {
  describe(course.name, () => {
    for (const lesson of course.lessons) {
      const submit = (code: string) =>
        handle(engines, { track: course.track, seed: course.seed, code, grade: { solution: lesson.solution, check: lesson.check } })

      it(`${lesson.id}: the solution passes and is explained`, async () => {
        const r = await submit(lesson.solution)
        expect(r.execution.error).toBeUndefined()
        expect(r.verdict).toEqual({ pass: true, message: 'Correct' })
        expect(r.execution.steps.length).toBeGreaterThan(0)
      })
      it(`${lesson.id}: the starter does not pass`, async () => {
        expect((await submit(lesson.starter)).verdict?.pass).toBe(false)
      })
      it(`${lesson.id}: every example runs, with valid highlights`, async () => {
        for (const b of lesson.body) {
          if (typeof b === 'string' || !('code' in b)) continue
          const x = await execute(engines, course.track, course.seed, b.code)
          expect(x.error, b.code).toBeUndefined()
          expect(x.steps.length).toBeGreaterThan(0)
          // A lone Result step would mean the explainer gave up on this query.
          expect(x.steps.map((s) => s.title), b.code).not.toEqual(['Result'])
          for (const s of x.steps) if (s.range) {
            expect(s.range[0]).toBeGreaterThanOrEqual(0)
            expect(s.range[1]).toBeLessThanOrEqual(b.code.length)
          }
        }
      })
    }
  })
}
