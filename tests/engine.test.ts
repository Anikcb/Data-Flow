import { beforeAll, describe, expect, it } from 'vitest'
import initSqlJs, { type SqlJsStatic } from 'sql.js'
import { courses } from '../src/content'
import { runSql } from '../src/engine/sql'
import { runMongo, type MongoSeed } from '../src/engine/mongo'
import { runRedis } from '../src/engine/redis'
import { handle } from '../src/engine/run'
import type { Execution } from '../src/engine/types'

let SQL: SqlJsStatic
beforeAll(async () => { SQL = await initSqlJs() })
const [sqlC, , mongoC, redisC] = courses
const sql = (code: string) => runSql(SQL, sqlC.seed as string, code)
const mongo = (code: string) => runMongo(mongoC.seed as MongoSeed, code)
const redis = (code: string) => runRedis(redisC.seed as string, code)
const titles = (x: Execution) => x.steps.map((s) => s.title)

describe('SQL explainer', () => {
  it('shows clauses in the order they run', () => {
    expect(titles(sql('SELECT genre, SUM(stock) AS s FROM books WHERE price < 25 GROUP BY genre HAVING s > 5 ORDER BY s DESC LIMIT 1')))
      .toEqual(['FROM', 'WHERE', 'GROUP BY', 'HAVING', 'SELECT', 'ORDER BY', 'LIMIT', 'Result'])
  })
  // Each shape must be explained by real steps (not only the fallback "Result"), ending at the true result.
  const shapes = [
    'SELECT * FROM books', 'SELECT DISTINCT genre FROM books ORDER BY genre DESC', 'SELECT genre g, count(*) n FROM books GROUP BY 1 ORDER BY 2 DESC, 1',
    'SELECT c.name, b.title FROM orders o JOIN customers c ON c.id=o.customer_id JOIN books b ON b.id=o.book_id WHERE b.price>15 ORDER BY 1,2 LIMIT 3',
    'SELECT a.name, COUNT(b.id) FROM authors a LEFT JOIN books b ON b.author_id=a.id GROUP BY a.id', 'SELECT a.name, b.name FROM customers a, customers b WHERE a.city=b.city AND a.id<b.id',
    'SELECT t.genre FROM (SELECT genre, AVG(price) p FROM books GROUP BY genre) AS t WHERE t.p > 15', 'SELECT title, (SELECT name FROM authors a WHERE a.id=books.author_id) who FROM books',
    "SELECT title, CASE WHEN price>20 THEN 'high' ELSE 'low' END AS band FROM books WHERE title LIKE '%e%'", 'SELECT COUNT(*) FROM books WHERE price > 1000',
    'SELECT city FROM customers UNION SELECT country FROM authors ORDER BY 1', 'SELECT title FROM books LIMIT 2 OFFSET 3', 'SELECT title FROM books WHERE 0', 'SELECT 1 + 1 AS two',
    'WITH a AS (SELECT * FROM books WHERE price>15), b AS (SELECT * FROM a WHERE stock>3) SELECT title FROM b ORDER BY price', 'SELECT title, price*2 dbl FROM books WHERE dbl > 40',
    'SELECT genre, title, ROW_NUMBER() OVER (PARTITION BY genre ORDER BY price) n FROM books ORDER BY genre, n', 'SELECT name FROM customers RIGHT JOIN orders ON customers.id=orders.customer_id',
  ]
  it.each(shapes)('%s', (code) => {
    const x = sql(code)
    expect(x.error).toBeUndefined()
    if (!/SELECT 1/.test(code)) expect(x.steps.length).toBeGreaterThan(1)
    const v = x.steps.at(-1)!.view
    expect(v.type === 'grid' && v.grid.rows.filter((r) => r.mark !== 'drop').map((r) => r.cells)).toEqual(x.outcome.result)
    for (const s of x.steps) if (s.view.type === 'grid') expect(new Set(s.view.grid.rows.map((r) => r.key)).size).toBe(s.view.grid.rows.length)
  })
  it('uses the index only when one exists', () => {
    expect(titles(sql("SELECT * FROM books WHERE genre='Travel'"))).not.toContain('Index search')
    expect(titles(sql("CREATE INDEX i ON books(genre); SELECT * FROM books WHERE genre='Travel'"))).toContain('Index search')
  })
  it('counts only the pointers the index can give', () => {
    const x = sql("CREATE INDEX i ON books(genre); SELECT title FROM books WHERE genre='Fiction' AND price > 13")
    expect(titles(x)).toEqual(['CREATE INDEX', 'Index search', 'WHERE', 'SELECT'])
    expect(x.steps[1].note).toContain('3 pointers')
    expect(x.steps[2].view).toMatchObject({ grid: { rows: [{ mark: 'keep' }, { mark: 'keep' }, { mark: 'drop' }] } })
  })
  it('rolls back', () => {
    const x = sql('BEGIN; DELETE FROM orders; ROLLBACK;')
    expect((x.outcome.state as any).orders.rows).toHaveLength(9)
  })
  it('explains errors in plain words', () => {
    expect(sql('SELEC * FROM books').error).toMatch(/SELEC/)
    expect(sql('SELECT titel FROM books').error).toMatch(/no column called “titel”/)
    expect(sql('SELECT * FROM book').error).toMatch(/no table called “book”/)
    expect(sql("SELECT 'oops FROM books").error).toBeTruthy()
    expect(sql('  ').error).toBeTruthy()
    expect(sql('INSERT INTO books (id,title) VALUES (1, \'x\')').error).toMatch(/already exists/)
  })
})

describe('MongoDB', () => {
  it('sorts before it limits, however it is written', () => {
    const x = mongo('db.dishes.find().limit(1).sort({ price: -1 })')
    expect(x.outcome.result).toMatchObject([{ name: 'Lamb Shawarma' }])
  })
  it('refuses code that is not a database command', () => {
    for (const c of ['alert(1)', 'db.dishes.find(fetch("x"))', 'process.exit()', 'db.dishes.find({a: (() => 1)()})', 'db.nope.find()', 'db.dishes.find({'])
      expect(mongo(c).error, c).toBeTruthy()
  })
  it('supports regular expressions, deletes, counts and distinct', () => {
    expect(mongo('db.dishes.find({ name: /curry/i })').outcome.result).toHaveLength(1)
    expect(mongo("db.orders.deleteOne({ customer: 'Ines' })").outcome.result).toEqual({ deletedCount: 1 })
    expect(mongo('db.dishes.countDocuments({ price: { $gt: 12 } })').outcome.result).toBe(3)
    expect(mongo("db.dishes.distinct('kitchen')").outcome.result).toEqual(['Cedar', 'Forno', 'Lotus'])
  })
  it('updates only the first match with updateOne', () => {
    expect(mongo("db.dishes.updateOne({ kitchen: 'Lotus' }, { $set: { price: 1 } })").outcome.result).toEqual({ matchedCount: 1, modifiedCount: 1 })
  })
  it('checks the rest of the filter after an index search', () => {
    const x = mongo("db.orders.createIndex({ status: 1 }); db.orders.find({ status: 'delivered', total: { $gt: 32 } })")
    expect(titles(x)).toEqual(['Create index', 'Index search', 'Filter', 'Result'])
    expect(x.outcome.result).toHaveLength(2)
  })
  it('never leaks its internal keys', () => {
    const x = mongo("db.dishes.aggregate([{ $unwind: '$tags' }, { $sort: { price: 1 } }, { $project: { name: 1 } }])")
    expect(JSON.stringify(x)).not.toContain('__k')
  })
})

describe('Redis', () => {
  it('replies like the real thing', () => {
    expect(redis('GET nothing').outcome.result).toBeNull()
    expect(redis('ZRANGE scores 0 -1 REV').outcome.result).toEqual(['Noor', 'Iris', 'Sam'])
    expect(redis('LRANGE queue:match -1 -1').outcome.result).toEqual(['Iris'])
    expect(redis('SET visits 1 NX').outcome.result).toBeNull()
    expect(redis('TTL visits').outcome.result).toBe(-1)
  })
  it('reports mistakes', () => {
    expect(redis('LPUSH visits 1').error).toMatch(/holds a string/)
    expect(redis('INCR site:name').error).toMatch(/not a whole number/)
    expect(redis('NOPE x').error).toMatch(/does not know/)
    expect(redis('SET a').error).toMatch(/needs at least 2/)
  })
})

describe('grading', () => {
  const grade = async (c: number, id: string, code: string) => {
    const l = courses[c].lessons.find((x) => x.id === id)!
    return (await handle({ SQL }, { track: courses[c].track, seed: courses[c].seed, code, grade: { solution: l.solution, check: l.check } })).verdict!
  }
  it('accepts other correct answers', async () => {
    expect((await grade(0, 'where', "select title, price from books where not (price < 14) and genre in ('Fiction')")).pass).toBe(true)
    expect((await grade(0, 'create-table', 'create table reviews (id integer primary key, book_id integer, rating integer not null, comment text, foreign key (book_id) references books(id))')).pass).toBe(true)
    expect((await grade(3, 'caching', 'SET cache:weather sunny\nEXPIRE cache:weather 120\nTTL cache:weather')).pass).toBe(true)
  })
  it('explains what is wrong', async () => {
    expect((await grade(0, 'order-limit', 'SELECT title, price FROM books ORDER BY price LIMIT 3')).pass).toBe(false)
    expect((await grade(0, 'select', 'SELECT stock, title FROM books')).detail).toMatch(/in this order: title, stock/)
    expect((await grade(0, 'where', "SELECT title, price FROM books WHERE genre='Fiction' AND price > 14")).detail).toMatch(/Expected 2/)
    expect((await grade(0, 'create-table', 'CREATE TABLE reviews (id INTEGER PRIMARY KEY, book_id INTEGER, rating INTEGER NOT NULL, comment TEXT)')).pass).toBe(false)
    expect((await grade(0, 'indexes', 'SELECT * FROM orders WHERE customer_id = 1')).pass).toBe(false)
    expect((await grade(0, 'left-join', 'SELECT title FROM books WHERE id NOT IN (SELECT book_id FROM orders) -- left join')).message).toMatch(/different route/)
  })
})
