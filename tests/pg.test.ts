import { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, it } from 'vitest'
import { postgres } from '../src/content/postgres'
import { pgOptions, runPg } from '../src/engine/pg'

let db: PGlite
beforeAll(async () => { db = await PGlite.create(pgOptions) })
const run = (code: string) => runPg(db, postgres.seed as string, code)

describe('PostgreSQL explainer', () => {
  it.each([
    ['SELECT DISTINCT ON (customer_id) customer_id, total FROM orders ORDER BY customer_id, placed_on DESC LIMIT 2', ['FROM', 'SELECT', 'ORDER BY', 'DISTINCT ON', 'LIMIT', 'Result']],
    ['SELECT status, count(*) FILTER (WHERE total > 100) AS big FROM orders GROUP BY status HAVING count(*) > 1 ORDER BY big DESC, status', ['FROM', 'GROUP BY', 'HAVING', 'SELECT', 'ORDER BY']],
    ['SELECT tag FROM products, unnest(tags) AS tag WHERE price < 50', ['FROM', 'Unpack', 'WHERE', 'SELECT']],
    ['SELECT c.name FROM customers c LEFT JOIN orders o ON o.customer_id = c.id WHERE o.id IS NULL', ['FROM', 'LEFT JOIN', 'Joined rows', 'WHERE', 'SELECT']],
    ["WITH big AS (SELECT * FROM orders WHERE total > 100) SELECT c.name, b.total FROM big b JOIN customers c ON c.id = b.customer_id", ['WITH big', 'FROM', 'JOIN', 'Joined rows', 'SELECT']],
    ['SELECT id, rank() OVER (PARTITION BY status ORDER BY total DESC) AS r FROM orders ORDER BY id', ['FROM', 'OVER', 'SELECT', 'ORDER BY']],
    ['SELECT tags[1] AS first, specs->>\'color\' c FROM products ORDER BY 1, 2', ['FROM', 'SELECT', 'ORDER BY']],
    ['SELECT DISTINCT status FROM orders ORDER BY status', ['FROM', 'SELECT', 'DISTINCT', 'ORDER BY']],
    ['SELECT name FROM products WHERE price > (SELECT avg(price) FROM products)', ['FROM', 'Subquery', 'WHERE', 'SELECT']],
  ])('%s', async (code, want) => {
    const x = await run(code)
    expect(x.error).toBeUndefined()
    expect(x.steps.map((s) => s.title)).toEqual(want)
    const v = x.steps.at(-1)!.view
    expect(v.type === 'grid' && v.grid.rows.map((r) => r.cells)).toEqual(x.outcome.result)
    for (const s of x.steps) if (s.view.type === 'grid') expect(new Set(s.view.grid.rows.map((r) => r.key)).size).toBe(s.view.grid.rows.length)
  })
  it('shows which incoming rows clash', async () => {
    const x = await run('INSERT INTO stock VALUES (4, 6), (5, 10) ON CONFLICT (product_id) DO UPDATE SET quantity = stock.quantity + EXCLUDED.quantity RETURNING *')
    expect(x.steps.map((s) => s.title)).toEqual(['Before', 'ON CONFLICT', 'INSERT', 'RETURNING'])
    expect(x.steps[1].view).toMatchObject({ grid: { rows: [{ mark: 'changed' }, { mark: 'new' }] } })
    expect(x.outcome.result).toEqual([[4, 31], [5, 10]])
  })
  it('runs a change only once, and explaining does not disturb a transaction', async () => {
    const x = await run("BEGIN; UPDATE stock SET quantity = quantity + 1 WHERE product_id = 1; SELECT c.id, (SELECT max(total) FROM orders o WHERE o.customer_id = c.id) FROM customers c; COMMIT;")
    expect(x.error).toBeUndefined()
    expect((x.outcome.state as any).stock.rows[0]).toEqual([1, 5])
    expect(((await run('BEGIN; DELETE FROM stock; ROLLBACK;')).outcome.state as any).stock.rows).toHaveLength(4)
  })
  it('handles joins inside changes, and changes inside WITH', async () => {
    expect((await run('UPDATE stock SET quantity = 1 FROM products p WHERE p.id = product_id AND p.price > 200')).error).toBeUndefined()
    const x = await run('WITH gone AS (DELETE FROM stock WHERE quantity = 0 RETURNING *) SELECT * FROM gone')
    expect(x.outcome.result).toEqual([[3, 0]])
    expect((x.outcome.state as any).stock.rows).toHaveLength(3)
  })
  it('shows the rules of a new table', async () => {
    const x = await run('CREATE TABLE notes (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, product_id int REFERENCES products, body text NOT NULL)')
    expect(JSON.stringify(x.steps[0].view)).toMatch(/primary key.*points to products.*required/)
  })
  it('explains errors in plain words, and recovers', async () => {
    expect((await run('SELEC 1')).error).toMatch(/SELEC/)
    expect((await run('SELECT nope FROM products')).error).toMatch(/no column called “nope”/)
    expect((await run('SELECT * FROM nope')).error).toMatch(/no table called “nope”/)
    expect((await run('UPDATE nope SET a = 1')).error).toMatch(/no table called “nope”/)
    expect((await run('SELECT name, count(*) FROM products')).error).toMatch(/must be in GROUP BY/)
    expect((await run("INSERT INTO customers (name, email) VALUES ('x', 'ana@example.com')")).error).toMatch(/must be unique/)
    expect((await run('INSERT INTO')).error).toBeTruthy()
    expect((await run('')).error).toBeTruthy()
    expect((await run('SELECT 1')).error).toBeUndefined()
  })
})

describe('PostgreSQL sandbox', () => {
  it.each(["COPY stock TO '/tmp/x'", "COPY stock TO PROGRAM 'id'", 'DO $$ BEGIN END $$', "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'SELECT 1'", 'RESET ROLE', 'SET ROLE postgres', 'CREATE EXTENSION x', 'DROP ROLE learner', 'ALTER SYSTEM SET x = 1', 'DISCARD ALL', "SELECT pg_read_file('/etc/passwd')"])('refuses %s', async (code) => {
    expect((await run(code)).error).toBeTruthy()
  })
  it('refuses a second statement hidden from the splitter', async () => {
    expect((await run("SELECT $$ ' $$; COPY stock TO PROGRAM 'id'; SELECT $$ ' $$")).error).toBeTruthy()
  })
  it('starts clean every time', async () => {
    await run("CREATE TABLE extra (a int); CREATE TEMP TABLE stock (a int); SELECT set_config('role', 'postgres', false); DROP TABLE articles")
    const x = await run('SELECT current_user')
    expect(x.outcome.result).toEqual([['learner']])
    expect(Object.keys(x.outcome.state as object)).toEqual(['articles', 'customers', 'orders', 'products', 'stock'])
  })
})
