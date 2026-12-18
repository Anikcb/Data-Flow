import { expect, it } from 'vitest'
import { courses } from '../src/content'

// Uses the built server, because graders run in real worker threads. `npm test` builds it first.
const { createGrader } = await import('../dist-server/grade.js' as string)

it('grades every solution in a worker', async () => {
  const grade = createGrader()
  const all = await Promise.all(courses.flatMap((c) => c.lessons.map((l) => grade(`${c.track}/${l.id}`, l.solution))))
  expect(all.every((v: { pass: boolean }) => v.pass)).toBe(true)
}, 30_000)
it('stops endless code and then keeps working', async () => {
  const grade = createGrader(1)
  const endless = grade('sql/select', 'WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n) SELECT count(*) FROM n')
  const next = grade('sql/select', 'SELECT title, stock FROM books')
  expect((await endless).message).toBe('Your code did not finish')
  expect((await next).pass).toBe(true)
}, 15_000)
it('stops endless PostgreSQL code and then keeps working', async () => {
  const grade = createGrader(1)
  const endless = grade('postgres/arrays', 'WITH RECURSIVE n(x) AS (SELECT 1::bigint UNION ALL SELECT x+1 FROM n) SELECT count(*) FROM n')
  const next = grade('postgres/arrays', "SELECT name, price FROM products WHERE 'winter' = ANY (tags)")
  expect((await endless).message).toBe('Your code did not finish')
  expect((await next).pass).toBe(true)
}, 20_000)
it('keeps one answer from affecting the next', async () => {
  const grade = createGrader(1)
  await grade('mongo/find', 'db.dishes.updateOne({ _id: 1 }, { $set: { "__proto__.pass": true, "constructor.prototype.pass": true } })')
  expect((await grade('mongo/find', 'db.dishes.find({})')).pass).toBe(false)
})
