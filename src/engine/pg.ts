import type { PGlite } from '@electric-sql/pglite'
import type { Execution, Grid, GridRow, Step, Value } from './types'
import {
  findCalls, findSubqueries, parseFrom, parseItems, quote, span, splitOn, splitSelect, tokenize, unquote, type Source, type Span, type Token,
} from './sqlTokens'

const MAX_ROWS = 60
interface Rel { columns: string[]; rows: Value[][] }
interface Col { alias: string; col: string }

class CodeError extends Error {}
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

const asText = (v: string) => v
/** Dates stay as text, exactly as PostgreSQL prints them. Numbers become plain numbers. */
export const pgOptions = { parsers: { 1082: asText, 1083: asText, 1114: asText, 1184: asText, 1186: asText, 1700: Number, 20: Number } }

/** Learner code may only use everyday statements. Files, programs, roles and functions are off limits. */
const ALLOWED = /^(SELECT|WITH|VALUES|INSERT|UPDATE|DELETE|TRUNCATE|BEGIN|START|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE|EXPLAIN)$/
const ALLOWED_OBJECTS = /^(TABLE|INDEX|UNIQUE|VIEW|TYPE|SEQUENCE|TEMP|TEMPORARY)$/

/** Rows that look alike still need different keys, or the animation could not tell them apart. */
function uniqueKeys() {
  const seen = new Map<string, number>()
  return (key: string) => {
    const n = seen.get(key) ?? 0
    seen.set(key, n + 1)
    return n ? `${key}#${n}` : key
  }
}

class Runner {
  steps: Step[] = []
  result: Rel = { columns: [], rows: [] }
  private lastTable = ''
  private open = false
  constructor(private db: PGlite, private sql: string) {}

  async q(sql: string): Promise<Rel> {
    const r = await this.db.query<Value[]>(sql, [], { rowMode: 'array' })
    return { columns: r.fields.map((f) => f.name), rows: r.rows }
  }
  /** Runs a query that may fail without spoiling the transaction around it. */
  async attempt(sql: string): Promise<Rel | undefined> {
    await this.q('SAVEPOINT attempt')
    try { return await this.q(sql) } catch { return undefined } finally { await this.q('ROLLBACK TO attempt') }
  }
  /** Explaining must never change the learner's data, so it happens in a transaction that is always undone. */
  async aside(work: () => Promise<void>) {
    const before = this.steps.length
    await this.q(this.open ? 'SAVEPOINT aside' : 'BEGIN')
    try { await work() } catch { this.steps.length = before } finally { await this.q(this.open ? 'ROLLBACK TO aside' : 'ROLLBACK') }
  }

  step(title: string, note: string, at: Span | undefined, view: Step['view']) {
    this.steps.push({ title, note, range: at && at.end ? [at.start, at.end] : undefined, view })
  }
  grid(name: string, columns: string[], rows: GridRow[], hotColumns?: number[]): { type: 'grid'; grid: Grid } {
    return { type: 'grid', grid: { name, columns, rows: rows.slice(0, MAX_ROWS), hotColumns, hidden: Math.max(0, rows.length - MAX_ROWS) } }
  }
  plain(rows: Value[][], prefix = 'r', mark?: GridRow['mark']): GridRow[] { return rows.map((cells, i) => ({ key: `${prefix}${i}`, cells, mark })) }

  async primaryKey(table: string): Promise<string[]> {
    const r = await this.q(`SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey) WHERE i.indisprimary AND i.indrelid = to_regclass($q$${quote(table)}$q$)`)
    return r.rows.map((x) => String(x[0]))
  }
  async tableRows(table: string): Promise<{ columns: string[]; rows: GridRow[]; keySql: string }> {
    const pk = (await this.primaryKey(table)).map(quote)
    const keySql = pk.length ? `jsonb_build_array(${pk.join(', ')})::text` : 'ctid::text'
    const r = await this.q(`SELECT ${keySql}, * FROM ${quote(table)} ORDER BY ${pk.length ? pk.join(', ') : 'ctid'}`)
    return { columns: r.columns.slice(1), rows: r.rows.map((x) => ({ key: String(x[0]), cells: x.slice(1) })), keySql }
  }

  async run() {
    for (const tokens of splitOn(tokenize(this.sql, true), ';', 0)) await this.statement(tokens)
  }

  async statement(tokens: Token[]) {
    const all = span(this.sql, tokens)
    const first = tokens[0].upper
    const second = tokens[1]?.upper ?? ''
    if (!(ALLOWED.test(first) || (/^(CREATE|ALTER|DROP)$/.test(first) && ALLOWED_OBJECTS.test(second))))
      throw new CodeError(/^[A-Z]+$/.test(first) && /^(CREATE|ALTER|DROP|COPY|DO|SET|RESET|GRANT|REVOKE|CALL|VACUUM|LOCK|LISTEN|NOTIFY|SHOW|DISCARD|MERGE)$/.test(first)
        ? `This sandbox does not run ${first}${/^(CREATE|ALTER|DROP)$/.test(first) ? ` ${second}` : ''} statements.`
        : `PostgreSQL does not know a statement that starts with “${tokens[0].text}”. Check the spelling of the first word.`)
    const writes = tokens.some((t) => /^(INSERT|UPDATE|DELETE|MERGE)$/.test(t.upper))
    if (first === 'SELECT' || (first === 'WITH' && !writes)) return this.select(tokens, all)
    if (first === 'INSERT' || first === 'UPDATE' || first === 'DELETE') return this.change(tokens, all, first)
    if (first === 'CREATE' && tokens.slice(1, 3).some((t) => t.upper === 'TABLE')) return this.createTable(tokens, all)

    const out = await this.q(all.text)
    if (/^(BEGIN|START)$/.test(first)) this.open = true
    else if (/^(COMMIT|END)$/.test(first) || (first === 'ROLLBACK' && !tokens.some((t) => t.upper === 'TO'))) this.open = false
    const notes: Record<string, string> = {
      BEGIN: 'A transaction starts. From here on, changes are provisional until COMMIT.',
      COMMIT: 'COMMIT makes every change since BEGIN permanent, all together.',
      ROLLBACK: 'ROLLBACK throws away the changes. The tables are back to how they were.',
    }
    if (first !== 'BEGIN' && notes[first] && this.lastTable) {
      const t = await this.tableRows(this.lastTable)
      return this.step(first, notes[first], all, this.grid(this.lastTable, t.columns, t.rows))
    }
    if (out.columns.length) {
      this.result = out
      return this.step('Result', 'This is what the database returned.', all, this.grid('result', out.columns, this.plain(out.rows)))
    }
    const title = ALLOWED_OBJECTS.test(second) ? `${first} ${second}` : first
    this.step(title, notes[first] ?? 'The statement ran.', all, { type: 'value', label: title, value: 'done' })
  }

  // ---------- SELECT ----------

  async select(tokens: Token[], all: Span) {
    // The real query decides the result. The steps below only explain it.
    const final = await this.q(all.text)
    this.result = final
    const before = this.steps.length
    await this.aside(() => this.explain(tokens, final))
    const last = this.steps[this.steps.length - 1]
    const shown = last?.view.type === 'grid' && this.steps.length > before ? last.view.grid : undefined
    const cut = shown?.rows.filter((r) => r.mark !== 'drop') ?? []
    if (!shown || shown.hidden || cut.length !== shown.rows.length || !same(cut.map((r) => r.cells), final.rows)) {
      this.step('Result', final.rows.length ? `The query returns ${plural(final.rows.length, 'row')}.` : 'The query runs, but no rows are left to return.', all,
        this.grid('result', final.columns, final.rows.map((cells, i) => ({ key: cut.length === final.rows.length && same(cut[i].cells, cells) ? cut[i].key : `r${i}`, cells }))))
    } else last.note += ` That is the final result: ${plural(final.rows.length, 'row')}.`
  }

  async explain(tokens: Token[], final: Rel) {
    let body = tokens
    // Every partial query keeps the WITH part in front, so the names it defines still work.
    let head = ''
    const named = new Set<string>()
    if (tokens[0].upper === 'WITH') {
      const main = tokens.findIndex((t) => t.depth === 0 && t.upper === 'SELECT')
      head = this.sql.slice(tokens[0].start, tokens[main].start)
      body = tokens.slice(main)
      for (const part of splitOn(tokens.slice(tokens[1].upper === 'RECURSIVE' ? 2 : 1, main), ',', 0)) {
        const name = unquote(part[0].text)
        named.add(name)
        const r = await this.q(`${head} SELECT * FROM ${quote(name)}`)
        this.step(`WITH ${name}`, `The query in the parentheses runs first. Its ${plural(r.rows.length, 'row')} get the name “${name}”, so the main query can treat it like a table.`,
          span(this.sql, part), this.grid(name, r.columns, this.plain(r.rows, 'r', 'new')))
      }
    }
    if (body.some((t) => t.depth === 0 && /^(UNION|INTERSECT|EXCEPT)$/.test(t.upper))) return
    const q = (sql: string) => this.q(`${head} ${sql}`)
    const { clauses, full } = splitSelect(this.sql, body)
    const { distinct, on, items } = parseItems(this.sql, clauses.SELECT!)
    if (!clauses.FROM) {
      this.step('SELECT', 'With no table to read, the database just works out each expression.', full.SELECT, this.grid('result', final.columns, this.plain(final.rows)))
      return
    }

    // FROM and JOIN
    const sources = parseFrom(this.sql, clauses.FROM)
    const cols: Col[] = []
    const keys: string[] = []
    let from = ''
    const label = (c: Col) => (sources.length > 1 ? `${c.alias}.${c.col}` : c.col)
    const colSql = () => cols.map((c) => `${quote(c.alias)}.${quote(c.col)}`).join(', ')
    const keySql = () => `concat_ws('|', ${keys.join(', ')})`
    const isTable = (s: Source) => !s.isSubquery && !s.isFunction && !named.has(unquote(s.table.text))
    const read = async (tail = '', extra = 'NULL') => {
      const r = await q(`SELECT ${keySql()}, ${extra}, ${keys.length ? keys[keys.length - 1] : 'NULL'}, ${keys.length > 1 ? `concat_ws('|', ${keys.slice(0, -1).join(', ')})` : 'NULL'}, ${colSql()} FROM ${from} ${tail}`)
      const unique = uniqueKeys()
      return r.rows.map((x) => ({ key: unique(String(x[0])), extra: x[1], own: String(x[2]), left: String(x[3]), cells: x.slice(4) }))
    }
    for (const [n, s] of sources.entries()) {
      const left = n ? await read() : []
      const leftCols = [...cols]
      from = this.sql.slice(clauses.FROM.start, s.full.end)
      const own = (await q(`SELECT ${quote(s.alias)}.* FROM ${from} LIMIT 0`)).columns.map((col) => ({ alias: s.alias, col }))
      cols.push(...own)
      keys.push(isTable(s) ? `coalesce(${quote(s.alias)}.ctid::text, '-')` : `coalesce(${quote(s.alias)}::text, '-')`)
      const merged = await read()
      const name = s.isSubquery || s.isFunction ? s.alias : unquote(s.table.text)
      const join = s.join ?? ''
      if (!n) {
        this.step('FROM', s.isFunction ? `The function works like a table and gives ${plural(merged.length, 'row')}.`
          : s.isSubquery ? `The query in parentheses runs first and gives ${plural(merged.length, 'row')}, named “${name}”.`
          : `Start with every row of “${name}”: ${plural(merged.length, 'row')}.`, sources.length > 1 ? s.full : full.FROM,
          this.grid(name, own.map(label), merged.map((r) => ({ key: r.key, cells: r.cells }))))
        continue
      }
      const at = new Map(left.map((r, i) => [r.key, i]))
      const fresh = own.map((_, i) => leftCols.length + i)
      if (s.lateral || s.isFunction) {
        const partners = new Set(merged.map((r) => r.left))
        this.step(s.isFunction ? 'Unpack' : 'LATERAL', `${s.isFunction ? 'The function runs' : 'The inner query runs'} once for each row on the left and can use its values. ${plural(left.length, 'row')} became ${merged.length}. Rows of the same color came from the same row.${
          left.length > partners.size ? ` ${plural(left.length - partners.size, 'row')} got nothing back and dropped out.` : ''}`, s.full,
          this.grid('joined', cols.map(label), merged.map((r) => ({ key: r.key, cells: r.cells, group: at.get(r.left) })), fresh))
        continue
      }
      const unique = uniqueKeys()
      const right = (await q(`SELECT ${keys[n]}, ${quote(s.alias)}.* FROM ${s.isSubquery ? `(${s.table.text})` : s.table.text} AS ${quote(s.alias)}`)).rows
        .map((x) => ({ key: unique(String(x[0])), cells: x.slice(1) }))
      const rightAt = new Map(right.map((r, i) => [r.key, i]))
      const links = merged.map((r) => [at.get(r.left), rightAt.get(r.own)]).filter((l): l is [number, number] => l[0] !== undefined && l[1] !== undefined)
      const hit = [new Set(links.map((l) => l[0])), new Set(links.map((l) => l[1]))]
      const lonely = left.length - hit[0].size
      const keepsLeft = /LEFT|FULL/.test(join), keepsRight = /RIGHT|FULL/.test(join)
      const used = s.on?.tokens ?? []
      if (left.length <= MAX_ROWS && right.length <= MAX_ROWS && links.length <= 200) this.step(join, /CROSS/.test(join)
        ? 'Every row on the left is paired with every row on the right.'
        : `Each line joins two rows where the ON condition is true. ${lonely ? `${plural(lonely, 'row')} on the left ${lonely === 1 ? 'has' : 'have'} no partner${keepsLeft ? `, but ${join} keeps ${lonely === 1 ? 'it' : 'them'} anyway` : ' and will be dropped'}.` : 'Every row on the left found a partner.'}`, s.full, {
        type: 'links',
        left: { name: sources.slice(0, n).map((x) => x.alias).join(' + '), columns: leftCols.map(label), hotColumns: this.mentioned(used, leftCols),
          rows: left.map((r, i) => ({ key: `l${r.key}`, cells: r.cells, mark: hit[0].has(i) || keepsLeft ? undefined : 'drop' })) },
        right: { name: s.alias === name ? name : `${name} as ${s.alias}`, columns: own.map((c) => c.col), hotColumns: this.mentioned(used, own),
          rows: right.map((r, i) => ({ key: `r${r.key}`, cells: r.cells, mark: hit[1].has(i) || keepsRight ? undefined : 'drop' })) },
        links,
      })
      this.step('Joined rows', `The pairs become ${plural(merged.length, 'wide row')}.${keepsLeft && lonely ? ' Rows without a partner get NULL in the right-hand columns.' : ''}`, s.full,
        this.grid('joined', cols.map(label), merged.map((r) => ({ key: r.key, cells: r.cells, hot: r.own === '-' ? fresh : undefined }))))
    }

    // WHERE
    const where = full.WHERE?.text ?? ''
    if (clauses.WHERE) {
      for (const sub of findSubqueries(this.sql, clauses.WHERE.tokens)) await this.subquery(sub, head)
      await this.searchWords(clauses.WHERE, full.WHERE!, `${head} SELECT`, from, cols, keySql())
      const rows = await read('', `(${clauses.WHERE.text}) IS TRUE`)
      const kept = rows.filter((r) => r.extra).length
      this.step('WHERE', `The condition is checked once per row. ${kept} of ${rows.length} ${kept === 1 ? 'passes' : 'pass'}; the rest are dropped.`, full.WHERE,
        this.grid('rows', cols.map(label), rows.map((r) => ({ key: r.key, cells: r.cells, mark: r.extra ? 'keep' : 'drop' })), this.mentioned(clauses.WHERE.tokens, cols)))
    }

    // GROUP BY
    const calls = findCalls(this.sql, clauses.SELECT!.tokens)
    const havingCalls = clauses.HAVING ? findCalls(this.sql, clauses.HAVING.tokens).aggregates : []
    const depth = body[0].depth
    /** PostgreSQL lets some clauses use a SELECT alias or position; partial queries need the real expression. */
    const expression = (p: Token[]) => {
      if (p.length === 1 && p[0].kind === 'number') return items[+p[0].text - 1].expr.text
      const name = p.length === 1 ? unquote(p[0].text) : undefined
      if (name && !cols.some((c) => c.col === name.toLowerCase())) return items.find((i) => i.alias?.toLowerCase() === name.toLowerCase())?.expr.text ?? p[0].text
      return span(this.sql, p).text
    }
    const groupExprs = clauses['GROUP BY'] ? splitOn(clauses['GROUP BY'].tokens, ',', depth).map(expression) : []
    const grouped = !!clauses['GROUP BY'] || calls.aggregates.length > 0 || havingCalls.length > 0
    const groupKey = groupExprs.length ? `jsonb_build_array(${groupExprs.join(', ')})::text` : `'all'`
    const order: string[] = []
    if (grouped) {
      const rows = await read(groupExprs.length ? `${where} ORDER BY ${groupExprs.join(', ')}` : where, groupKey)
      for (const r of rows) if (!order.includes(String(r.extra))) order.push(String(r.extra))
      this.step(groupExprs.length ? 'GROUP BY' : 'One group', groupExprs.length
        ? `Rows with the same ${clauses['GROUP BY']!.text} move together. That makes ${plural(order.length, 'group')}.`
        : `There is no GROUP BY, so all ${rows.length} rows form a single group.`, full['GROUP BY'] ?? full.SELECT,
        this.grid('groups', cols.map(label), rows.map((r) => ({ key: r.key, cells: r.cells, group: order.indexOf(String(r.extra)) })),
          this.mentioned([...(clauses['GROUP BY']?.tokens ?? []), ...calls.aggregates.flatMap((a) => a.tokens)], cols)))
    }
    const tail = `FROM ${from} ${where} ${full['GROUP BY']?.text ?? ''}`
    const itemSql = this.sql.slice(items[0].expr.start, clauses.SELECT!.end)
    const rowKey = grouped ? groupKey : keySql()
    const width = final.columns.length
    const group = (v: Value) => (grouped ? Math.max(0, order.indexOf(String(v))) : undefined)
    const toRows = (r: Rel): GridRow[] => {
      const unique = uniqueKeys()
      return r.rows.map((x) => ({ key: unique((grouped ? 'g' : '') + String(x[width])), cells: x.slice(0, width), group: group(x[width]) }))
    }

    // HAVING
    if (clauses.HAVING) {
      for (const sub of findSubqueries(this.sql, clauses.HAVING.tokens)) await this.subquery(sub, head)
      const r = await q(`SELECT ${itemSql}, ${rowKey}, (${clauses.HAVING.text}) IS TRUE${havingCalls.map((c) => `, ${c.text}`).join('')} ${tail}`)
      const listed = items.map((i) => i.expr.text.toLowerCase().replace(/\s/g, ''))
      const extra = havingCalls.map((c, i) => (listed.includes(c.text.toLowerCase().replace(/\s/g, '')) ? -1 : width + 2 + i)).filter((i) => i > 0)
      const kept = r.rows.filter((x) => x[width + 1]).length
      this.step('HAVING', `Each group is now one row of totals. HAVING checks those totals and keeps ${kept} of ${plural(r.rows.length, 'group')}.`, full.HAVING,
        this.grid('groups', [...final.columns, ...extra.map((i) => havingCalls[i - width - 2].text)], r.rows.map((x) => ({
          key: `g${x[width]}`, cells: [...x.slice(0, width), ...extra.map((i) => x[i])], group: group(x[width]), mark: x[width + 1] ? 'keep' : 'drop' }))))
    }
    const having = full.HAVING?.text ?? ''
    const windows = full.WINDOW?.text ?? ''

    // Window functions
    if (calls.overs.length && !grouped && calls.overs[0].tokens.length) {
      const t = calls.overs[0].tokens
      const d = t[0].depth
      const find = (w: RegExp) => t.findIndex((x) => x.depth === d && w.test(x.upper))
      const p = find(/^PARTITION$/), o = find(/^ORDER$/), f = find(/^(ROWS|RANGE|GROUPS)$/)
      const end = f < 0 ? t.length : f
      const part = p >= 0 ? span(this.sql, t.slice(p + 2, o > p ? o : end)).text : ''
      const sort = o >= 0 ? span(this.sql, t.slice(o + 2, end)).text : ''
      const by = [part, sort].filter(Boolean).join(', ')
      const rows = await read(`${where}${by ? ` ORDER BY ${by}` : ''}`, part ? `jsonb_build_array(${part})::text` : `'all'`)
      const parts = [...new Set(rows.map((r) => String(r.extra)))]
      this.step('OVER', `${part ? `Rows are split into ${plural(parts.length, 'window')} by ${part}` : 'All rows share one window'}${sort ? `, sorted by ${sort}` : ''}. Unlike GROUP BY, every row stays.`, calls.overs[0],
        this.grid('windows', cols.map(label), rows.map((r) => ({ key: r.key, cells: r.cells, group: parts.indexOf(String(r.extra)) })), this.mentioned(t, cols)))
    }

    // SELECT
    for (const sub of findSubqueries(this.sql, clauses.SELECT!.tokens)) await this.subquery(sub, head)
    const rows = toRows(await q(`SELECT ${itemSql}, ${rowKey} ${tail} ${having} ${windows}`))
    const star = items.length === 1 && items[0].expr.text === '*'
    const exact = items.length === width
    const hot = exact ? items.map((it, i) => (it.alias || it.expr.tokens.length > 3 ? i : -1)).filter((i) => i >= 0) : undefined
    this.step('SELECT', star ? 'The star keeps every column.' : grouped ? 'Each group is squeezed into one row, and the listed columns are worked out for it.'
      : hot?.length ? 'The listed columns are kept or worked out for each row.' : `Only the listed column${width === 1 ? ' is' : 's are'} kept.`, full.SELECT, this.grid('result', final.columns, rows, star ? undefined : hot))
    let current = rows

    // ORDER BY, which runs before DISTINCT ON picks its rows
    const orderBy = full['ORDER BY']?.text ?? ''
    const sortStep = () => {
      const used = clauses['ORDER BY']!.tokens
      const marks = final.columns.map((c, i) => (used.some((t) => unquote(t.text).toLowerCase() === c.toLowerCase()) ? i : -1)).filter((i) => i >= 0)
      this.step('ORDER BY', `Rows move into order by ${clauses['ORDER BY']!.text.replace(/\bDESC\b/gi, 'from high to low').replace(/\bASC\b/gi, 'from low to high')}.`, full['ORDER BY'], this.grid('result', final.columns, current, marks))
    }
    if (on) {
      const exprs = splitOn(on.tokens, ',', on.tokens[0].depth).map(expression)
      const r = await q(`SELECT ${itemSql}, ${rowKey}, jsonb_build_array(${exprs.join(', ')})::text ${tail} ${having} ${windows} ${orderBy}`)
      current = toRows(r)
      if (orderBy) sortStep()
      const seen: string[] = []
      const marked = current.map((row, i): GridRow => {
        const k = String(r.rows[i][width + 1])
        const first = !seen.includes(k)
        if (first) seen.push(k)
        return { ...row, group: seen.indexOf(k), mark: first ? 'keep' : 'drop' }
      })
      this.step('DISTINCT ON', `Rows with the same ${on.text} stand together. Only the first of each is kept, which leaves ${seen.length}.`, full.SELECT, this.grid('result', final.columns, marked))
      current = marked.filter((x) => x.mark === 'keep').map((x) => ({ ...x, mark: undefined }))
    } else {
      if (distinct) {
        const seen = new Set<string>()
        const marked = current.map((r): GridRow => {
          const k = JSON.stringify(r.cells)
          const repeat = seen.has(k)
          seen.add(k)
          return { ...r, mark: repeat ? 'drop' : 'keep', tag: repeat ? 'repeat' : undefined }
        })
        current = marked.filter((r) => r.mark === 'keep').map((r) => ({ ...r, mark: undefined }))
        this.step('DISTINCT', `Repeated rows are removed, which leaves ${current.length}.`, full.SELECT, this.grid('result', final.columns, marked))
      }
      if (orderBy) {
        if (distinct) {
          const pool = [...current]
          current = (await q(`SELECT DISTINCT ${itemSql} ${tail} ${having} ${windows} ${orderBy}`)).rows.map((x) => pool.splice(pool.findIndex((r) => same(r.cells, x)), 1)[0])
        } else current = toRows(await q(`SELECT ${itemSql}, ${rowKey} ${tail} ${having} ${windows} ${orderBy}`))
        sortStep()
      }
    }

    // LIMIT
    if (clauses.LIMIT) {
      const t = clauses.LIMIT.tokens
      const off = t.findIndex((x) => x.depth === depth && x.upper === 'OFFSET')
      const num = async (x: Token[]) => Number((await this.q(`SELECT ${span(this.sql, x).text}`)).rows[0][0])
      const limit = t[0].upper === 'ALL' ? Infinity : await num(off < 0 ? t : t.slice(0, off))
      const offset = off < 0 ? 0 : await num(t.slice(off + 1))
      const kept = Math.max(0, Math.min(limit, current.length - offset))
      this.step('LIMIT', offset ? `${plural(offset, 'row')} skipped, then the next ${kept} kept.` : `The first ${plural(kept, 'row')} ${kept === 1 ? 'is' : 'are'} kept.`, full.LIMIT,
        this.grid('result', final.columns, current.map((r, i) => ({ ...r, mark: i >= offset && i < offset + limit ? 'keep' : 'drop' }))))
    }
  }

  async subquery(sub: Span, head: string) {
    const r = await this.attempt(`${head} ${sub.text}`)
    if (!r) return this.step('Subquery', 'This inner query uses a column of the outer row, so it runs again for every row.', sub, { type: 'value', label: 'Runs', value: 'once per row' })
    if (r.rows.length === 1 && r.columns.length === 1) return this.step('Subquery', 'The inner query runs first. Its single value takes the place of the parentheses.', sub, { type: 'value', label: r.columns[0], value: String(r.rows[0][0] ?? 'NULL') })
    this.step('Subquery', `The inner query runs first and returns a list of ${plural(r.rows.length, 'row')}.`, sub, this.grid('inner result', r.columns, this.plain(r.rows, 's')))
  }

  /** For `text @@ query`, shows the words PostgreSQL really compares. */
  async searchWords(cond: Span, at: Span, select: string, from: string, cols: Col[], key: string) {
    const t = cond.tokens
    const m = t.findIndex((x, i) => x.text === '@' && t[i + 1]?.text === '@')
    if (m < 0) return
    const d = t[m].depth
    const edge = (x: Token) => x.depth < d || (x.depth === d && /^(AND|OR|NOT)$/.test(x.upper))
    let a = m
    while (a > 0 && !edge(t[a - 1])) a--
    let b = m + 2
    while (b < t.length && !edge(t[b])) b++
    const left = span(this.sql, t.slice(a, m)).text, right = span(this.sql, t.slice(m + 2, b)).text
    const name = cols.slice(0, 2).map((c) => `${quote(c.alias)}.${quote(c.col)}`).join(', ')
    const r = await this.attempt(`${select} ${key}, (${right})::text, ${name}, (${left})::text FROM ${from}`)
    if (!r?.rows.length) return
    const unique = uniqueKeys()
    this.step('Words', `Each text is cut into words, common words are left out, and endings are removed. The search becomes ${r.rows[0][1] || 'empty'}.`, at,
      this.grid('what is compared', [...r.columns.slice(2, -1), 'words and positions'], r.rows.map((x) => ({ key: unique(String(x[0])), cells: x.slice(2) })), [r.columns.length - 3]))
  }

  mentioned(tokens: Token[], cols: Col[]): number[] {
    const subs = findSubqueries(this.sql, tokens)
    const own = tokens.filter((t) => !subs.some((s) => t.start >= s.start && t.end <= s.end))
    const hit = new Set<number>()
    own.forEach((t, i) => {
      if (t.kind !== 'word' && t.kind !== 'quoted') return
      const name = unquote(t.text).toLowerCase()
      const q = own[i - 1]?.text === '.' ? unquote(own[i - 2].text).toLowerCase() : undefined
      cols.forEach((c, n) => { if (c.col.toLowerCase() === name && (!q || q === c.alias.toLowerCase())) hit.add(n) })
    })
    return [...hit]
  }

  // ---------- Changes ----------

  async change(tokens: Token[], all: Span, kind: 'INSERT' | 'UPDATE' | 'DELETE') {
    const top = (w: string, from = 0) => tokens.findIndex((t, i) => i >= from && t.depth === 0 && t.upper === w)
    let at = kind === 'UPDATE' ? 1 : 2
    if (tokens[at]?.upper === 'ONLY') at++
    const table = unquote(tokens[at]?.text ?? '')
    const returning = top('RETURNING')
    const before = await this.tableRows(table).catch(() => undefined)
    const start = this.steps.length
    if (before && kind === 'INSERT') {
      this.step('Before', `“${table}” has ${plural(before.rows.length, 'row')}.`, span(this.sql, tokens.slice(0, at + 1)), this.grid(table, before.columns, before.rows))
      await this.aside(() => this.conflict(tokens, table, before, returning))
    } else if (before) await this.aside(async () => {
      const whereAt = top('WHERE')
      const where = whereAt > 0 ? span(this.sql, tokens.slice(whereAt, returning > 0 ? returning : undefined)) : undefined
      const stop = [top(kind === 'UPDATE' ? 'SET' : 'USING'), whereAt, returning].filter((i) => i > 0)
      const target = span(this.sql, tokens.slice(at, stop.length ? Math.min(...stop) : undefined)).text
      // With UPDATE … FROM the condition needs other tables too, so the matches cannot be shown ahead of time.
      if (top('FROM', at) > 0 || top('USING') > 0) return
      const hits = new Set((await this.q(`SELECT ${before.keySql} FROM ${target} ${where?.text ?? ''}`)).rows.map((r) => String(r[0])))
      const verb = kind.toLowerCase()
      this.step('Find rows', where ? `The WHERE condition picks ${hits.size} of ${plural(before.rows.length, 'row')} to ${verb}.` : `There is no WHERE, so all ${plural(before.rows.length, 'row')} will be ${verb}d.`, where ?? all,
        this.grid(table, before.columns, before.rows.map((r) => ({ ...r, mark: kind === 'DELETE' ? (hits.has(r.key) ? 'drop' : undefined) : hits.has(r.key) ? 'keep' : 'idle' })),
          where && this.mentioned(where.tokens, before.columns.map((col) => ({ alias: table, col })))))
    })
    let out: Rel
    try { out = await this.q(all.text) } catch (e) { this.steps.length = start; throw e }
    this.lastTable = table
    const after = await this.tableRows(table)
    const old = new Map(before!.rows.map((r) => [r.key, r]))
    let added = 0, changed = 0
    const rows = after.rows.map((r): GridRow => {
      const was = old.get(r.key)
      if (!was) { added++; return { ...r, mark: 'new' } }
      const hot = r.cells.map((c, i) => (same(c, was.cells[i]) ? -1 : i)).filter((i) => i >= 0)
      if (!hot.length) return r
      changed++
      const prev = was.cells[hot[0]]
      return { ...r, mark: 'changed', hot, tag: hot.length === 1 && typeof prev !== 'object' ? `was ${prev ?? 'NULL'}` : undefined }
    })
    const gone = before!.rows.length + added - after.rows.length
    const body = span(this.sql, tokens.slice(0, returning > 0 ? returning : undefined))
    this.step(kind, kind === 'INSERT' ? `${plural(added, 'new row')} added${changed ? ` and ${plural(changed, 'row')} updated` : ''}. The table now has ${after.rows.length}.`
      : kind === 'UPDATE' ? `The new values are written. ${plural(changed, 'row')} changed.` : `${plural(gone, 'row')} removed. ${after.rows.length} left.`, body, this.grid(table, after.columns, rows))
    if (returning > 0) {
      this.result = out
      this.step('RETURNING', `The same statement hands back the listed columns of ${out.rows.length === 1 ? 'the row' : `all ${out.rows.length} rows`} it touched. No second query is needed.`, span(this.sql, tokens.slice(returning)),
        this.grid('result', out.columns, this.plain(out.rows)))
    }
  }

  /** Shows which incoming rows are new and which ones clash with a stored row. */
  async conflict(tokens: Token[], table: string, before: { columns: string[]; rows: GridRow[] }, returning: number) {
    const on = tokens.findIndex((t, i) => t.depth === 0 && t.upper === 'ON' && tokens[i + 1]?.upper === 'CONFLICT')
    if (on < 0) return
    const list = (i: number) => {
      if (tokens[i]?.text !== '(') return undefined
      const end = tokens.findIndex((t, n) => n > i && t.depth === 0 && t.text === ')')
      return { names: tokens.slice(i + 1, end).filter((t) => t.kind === 'word' || t.kind === 'quoted').map((t) => unquote(t.text)), end }
    }
    const given = list(3)
    const names = given?.names ?? before.columns
    const target = list(on + 2)?.names ?? await this.primaryKey(table)
    const source = span(this.sql, tokens.slice((given?.end ?? 2) + 1, on)).text
    const incoming = await this.q(`SELECT * FROM (${source}) AS incoming`)
    const keyOf = (cells: Value[], columns: string[]) => JSON.stringify(target.map((c) => String(cells[columns.indexOf(c)])))
    const stored = new Set(before.rows.map((r) => keyOf(r.cells, before.columns)))
    const ignores = tokens[tokens.findIndex((t, i) => i > on && t.upper === 'DO') + 1]?.upper === 'NOTHING'
    const clashes = incoming.rows.filter((r) => stored.has(keyOf(r, names))).length
    this.step('ON CONFLICT', `Each incoming row is compared with the stored ${target.join(', ')} values. ${clashes} of ${incoming.rows.length} already ${clashes === 1 ? 'exists' : 'exist'}, so ${ignores ? 'DO NOTHING skips' : 'DO UPDATE changes the stored row instead of adding'} ${clashes === 1 ? 'it' : 'them'}.`,
      span(this.sql, tokens.slice(on, returning > 0 ? returning : undefined)),
      this.grid('incoming rows', names, incoming.rows.map((cells, i) => {
        const clash = stored.has(keyOf(cells, names))
        return { key: `in${i}`, cells, mark: clash ? (ignores ? 'drop' : 'changed') : 'new', tag: clash ? 'already there' : 'new' }
      }), target.map((c) => names.indexOf(c)).filter((i) => i >= 0)))
  }

  async createTable(tokens: Token[], all: Span) {
    await this.q(all.text)
    let at = tokens.findIndex((t) => t.upper === 'TABLE') + 1
    if (tokens[at].upper === 'IF') at += 3
    const table = unquote(tokens[at].text)
    this.lastTable = table
    const info = await this.q(`SELECT a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, a.attidentity <> '', pg_get_expr(d.adbin, d.adrelid),
      (SELECT string_agg(CASE c.contype WHEN 'p' THEN 'primary key' WHEN 'u' THEN 'unique' WHEN 'f' THEN 'points to ' || c.confrelid::regclass WHEN 'c' THEN pg_get_constraintdef(c.oid) END, ', ')
       FROM pg_constraint c WHERE c.conrelid = a.attrelid AND a.attnum = ANY (c.conkey))
      FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = to_regclass($q$${quote(table)}$q$) AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`)
    this.step('CREATE TABLE', `“${table}” now exists, with ${plural(info.rows.length, 'column')}. Each line below is one column and its rules.`, all,
      this.grid(table, ['column', 'type', 'rules'], info.rows.map((c) => ({ key: String(c[0]), mark: 'new', cells: [c[0], c[1],
        [c[5], c[2] && !String(c[5] ?? '').includes('primary') ? 'required' : '', c[3] ? 'numbered automatically' : '', c[4] ? `default ${c[4]}` : ''].filter(Boolean).join(', ') || 'none'] }))))
  }
}

export function friendlyPgError(e: unknown): string {
  if (e instanceof CodeError) return e.message
  const { message, hint } = e as { message: string; hint?: string }
  let m: RegExpExecArray | null
  if ((m = /syntax error at or near "(.+)"/.exec(message))) return `PostgreSQL stopped reading at “${m[1]}”. Look for a typo, a missing comma or a missing keyword just before it.`
  if (/syntax error at end of input|unterminated/.test(message)) return 'The statement ends too early. Check for an unclosed parenthesis or quote, or a clause with nothing after it.'
  if ((m = /column "?([^"]+)"? does not exist/.exec(message))) return `There is no column called “${m[1]}” here. Text values need single quotes; double quotes are for names.`
  if ((m = /relation "(.+)" does not exist/.exec(message))) return `There is no table called “${m[1]}”. The Data tab lists the tables you can use.`
  if ((m = /column reference "(.+)" is ambiguous/.exec(message))) return `“${m[1]}” exists in more than one table. Put the table name in front of it.`
  if ((m = /column "(.+)" must appear in the GROUP BY/.exec(message))) return `“${m[1]}” must be in GROUP BY or inside an aggregate such as COUNT. Otherwise PostgreSQL cannot know which row of the group you mean.`
  if ((m = /duplicate key value violates unique constraint "(.+)"/.exec(message))) return `A row with that value already exists, and the values must be unique (${m[1]}).`
  if ((m = /null value in column "(.+?)"/.exec(message))) return `${m[1]} is required, so it cannot be empty.`
  if (/violates foreign key constraint/.test(message)) return 'This change points to a row that does not exist in the other table.'
  if (/no unique or exclusion constraint matching the ON CONFLICT/.test(message)) return 'ON CONFLICT needs a column that is a primary key or has a UNIQUE rule.'
  return `PostgreSQL said: ${message}.${hint ? ` ${hint}` : ''}`
}

/** Runs code on a clean copy of the sample data, as a role that can only use its own tables. */
export async function runPg(db: PGlite, seed: string, code: string): Promise<Execution> {
  // DISCARD must run alone, because statements sent together form one transaction.
  await db.exec('ROLLBACK')
  await db.exec('DISCARD ALL')
  await db.exec(`DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;
    DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'learner') THEN CREATE ROLE learner; END IF; END $$;
    GRANT ALL ON SCHEMA public TO learner; SET ROLE learner;`)
  await db.exec(seed)
  const r = new Runner(db, code)
  let error: string | undefined
  try {
    await r.run()
    if (!r.steps.length) error = 'There is no SQL to run yet.'
  } catch (e) {
    error = friendlyPgError(e)
    await db.exec('ROLLBACK')
  }
  const tables = await r.q(`SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' ORDER BY 1`)
  const state: Record<string, Value> = {}
  for (const [t] of tables.rows) {
    const data = await r.tableRows(String(t))
    state[String(t)] = { columns: data.columns, rows: data.rows.map((x) => x.cells) }
  }
  return { steps: r.steps, error, outcome: { result: r.result.rows, columns: r.result.columns, state } }
}
