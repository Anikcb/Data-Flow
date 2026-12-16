import { beforeAll, describe, expect, it } from 'vitest'
import initSqlJs, { type SqlJsStatic } from 'sql.js'
import { courses } from '../src/content'
import { execute, handle } from '../src/engine/run'

let SQL: SqlJsStatic
beforeAll(async () => { SQL = await initSqlJs() })

for (const course of courses) {
  describe(course.name, () => {
    for (const lesson of course.lessons) {
      const submit = (code: string) =>
        handle(SQL, { track: course.track, seed: course.seed, code, grade: { solution: lesson.solution, check: lesson.check } })

      it(`${lesson.id}: the solution passes and is explained`, () => {
        const r = submit(lesson.solution)
        expect(r.execution.error).toBeUndefined()
        expect(r.verdict).toEqual({ pass: true, message: 'Correct' })
        expect(r.execution.steps.length).toBeGreaterThan(0)
      })
      it(`${lesson.id}: the starter does not pass`, () => {
        expect(submit(lesson.starter).verdict?.pass).toBe(false)
      })
      it(`${lesson.id}: every example runs, with valid highlights`, () => {
        for (const b of lesson.body) {
          if (typeof b === 'string' || !('code' in b)) continue
          const x = execute(SQL, course.track, course.seed, b.code)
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
