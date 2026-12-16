import type { Database, SqlJsStatic } from 'sql.js'
import type { Execution, Grid, GridRow, Step, Value } from './types'
import {
  findCalls, findSubqueries, parseFrom, parseItems, quote, span, splitOn, splitSelect, tokenize, unquote,
  type SelectItem, type Source, type Span, type Token,
} from './sqlTokens'

const MAX_ROWS = 60

interface Rel { columns: string[]; rows: Value[][] }

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const idKey = (ids: Value[]) => ids.map((v) => v ?? '-').join('|')

class Runner {
  steps: Step[] = []
  result: Rel = { columns: [], rows: [] }
  private temp = 0
  constructor(private db: Database, private sql: string) {}

  q(sql: string): Rel {
    const st = this.db.prepare(sql)
    try {
      const rows: Value[][] = []
      const columns = st.getColumnNames()
      while (st.step()) rows.push(st.get() as Value[])
      return { columns, rows }
    } finally {
      st.free()
    }
  }

  step(title: string, note: string, at: Span | undefined, view: Step['view']) {
    this.steps.push({ title, note, range: at && at.end ? [at.start, at.end] : undefined, view })
  }

  grid(name: string, columns: string[], rows: GridRow[], hotColumns?: number[]): { type: 'grid'; grid: Grid } {
    return { type: 'grid', grid: { name, columns, rows: rows.slice(0, MAX_ROWS), hotColumns, hidden: Math.max(0, rows.length - MAX_ROWS) } }
  }

  columnsOf(table: string): string[] {
    return this.q(`PRAGMA table_info(${quote(table)})`).rows.map((r) => String(r[1]))
  }
  tableRows(table: string): { columns: string[]; rows: GridRow[] } {
    const r = this.q(`SELECT rowid, * FROM ${quote(table)}`)
    return { columns: r.columns.slice(1), rows: r.rows.map((x) => ({ key: String(x[0]), cells: x.slice(1) })) }
  }

  run() {
    for (const tokens of splitOn(tokenize(this.sql), ';', 0)) this.statement(tokens)
  }

  statement(tokens: Token[]) {
    const all = span(this.sql, tokens)
    const main = tokens.find((t) => t.depth === 0 && /^(SELECT|INSERT|UPDATE|DELETE|REPLACE|VALUES)$/.test(t.upper))
    const first = tokens[0].upper
    const kind = first === 'WITH' ? main?.upper : first
    if (kind === 'SELECT') return this.select(tokens, all)
    if (first === 'INSERT' || first === 'REPLACE') return this.change(tokens, all, 'insert')
    if (first === 'UPDATE') return this.change(tokens, all, 'update')
    if (first === 'DELETE') return this.change(tokens, all, 'delete')
    if (first === 'CREATE' && tokens.some((t) => t.upper === 'INDEX')) return this.createIndex(tokens, all)
    if (first === 'CREATE' && tokens.some((t) => t.upper === 'TABLE')) return this.createTable(tokens, all)
    const out = this.q(all.text)
    const notes: Record<string, string> = {
      BEGIN: 'A transaction starts. From here on, changes are provisional until COMMIT.',
      COMMIT: 'COMMIT makes every change since BEGIN permanent, all together.',
      END: 'The transaction ends and its changes become permanent.',
      ROLLBACK: 'ROLLBACK throws away every change since BEGIN. The tables are back to how they were.',
    }
    if (notes[first]) {
      const table = this.lastTable
      if (table && first !== 'BEGIN') {
        const t = this.tableRows(table)
        this.step(first, notes[first], all, this.grid(table, t.columns, t.rows))
      } else this.step(first, notes[first], all, { type: 'value', label: 'Transaction', value: first === 'BEGIN' ? 'open' : 'closed' })
      return
    }
    if (out.columns.length) {
      this.result = out
      this.step('Result', 'This is what the database returned.', all, this.grid('result', out.columns, out.rows.map((cells, i) => ({ key: `r${i}`, cells }))))
    } else this.step(first, 'The statement ran.', all, { type: 'value', label: first, value: 'done' })
  }

  lastTable = ''

  // ---------- SELECT ----------

  select(tokens: Token[], all: Span) {
    // The real query decides the result. The steps below only explain it.
    const final = this.q(all.text)
    this.result = final
    const before = this.steps.length
    const temps: string[] = []
    try {
      let body = tokens
      if (tokens[0].upper === 'WITH') body = this.materialiseCtes(tokens, temps)
      const setAt = body.findIndex((t) => t.depth === 0 && /^(UNION|INTERSECT|EXCEPT)$/.test(t.upper))
      if (setAt > 0) this.setOperation(body, final)
      else this.explainSelect(body, final, temps)
    } catch {
      // A query shape the explainer does not know: still show the true result.
      this.steps.length = before
    }
    for (const t of temps.reverse()) this.db.exec(`DROP TABLE IF EXISTS temp.${quote(t)}`)
    const last = this.steps[this.steps.length - 1]
    const shown = last?.view.type === 'grid' && this.steps.length > before ? last.view.grid : undefined
    const cut = shown?.rows.filter((r) => r.mark !== 'drop') ?? []
    if (!shown || shown.hidden || !same(cut.map((r) => r.cells), final.rows) || cut.length !== shown.rows.length) {
      this.step(
        'Result',
        final.rows.length ? `The query returns ${plural(final.rows.length, 'row')}.` : 'The query runs, but no rows are left to return.',
        all,
        this.grid('result', final.columns, final.rows.map((cells, i) => ({
          key: cut.length === final.rows.length && same(cut[i].cells, cells) ? cut[i].key : `r${i}`, cells,
        }))),
      )
    } else last.note += ` That is the final result: ${plural(final.rows.length, 'row')}.`
  }

  materialiseCtes(tokens: Token[], temps: string[]): Token[] {
    let i = tokens[1].upper === 'RECURSIVE' ? 2 : 1
    const recursive = i === 2
    for (;;) {
      const name = unquote(tokens[i].text)
      const start = i++
      let cols = ''
      if (tokens[i].text === '(') {
        const c = this.close(tokens, i)
        cols = span(this.sql, tokens.slice(i, c + 1)).text
        i = c + 1
      }
      while (tokens[i].text !== '(') i++
      const c = this.close(tokens, i)
      const inner = span(this.sql, tokens.slice(i + 1, c))
      const prefix = recursive ? 'WITH RECURSIVE' : 'WITH'
      this.db.exec(`CREATE TEMP TABLE ${quote(name)} AS ${prefix} ${quote(name)}${cols} AS (${inner.text}) SELECT * FROM ${quote(name)}`)
      temps.push(name)
      const t = this.tableRows(name)
      this.step(`WITH ${name}`, `The query in the parentheses runs first. Its ${plural(t.rows.length, 'row')} get the name “${name}”, so the main query can treat it like a table.`,
        span(this.sql, tokens.slice(start, c + 1)), this.grid(name, t.columns, t.rows.map((r) => ({ ...r, mark: 'new' }))))
      i = c + 1
      if (tokens[i]?.text !== ',') break
      i++
    }
    return tokens.slice(i)
  }
  close(tokens: Token[], open: number) {
    return tokens.findIndex((t, n) => n > open && t.text === ')' && t.depth === tokens[open].depth)
  }

  setOperation(body: Token[], final: Rel) {
    const parts: Token[][] = [[]]
    const ops: string[] = []
    for (let i = 0; i < body.length; i++) {
      const t = body[i]
      if (t.depth === 0 && /^(UNION|INTERSECT|EXCEPT)$/.test(t.upper)) {
        const withAll = body[i + 1]?.upper === 'ALL'
        ops.push(withAll ? `${t.upper} ALL` : t.upper)
        if (withAll) i++
        parts.push([])
      } else parts[parts.length - 1].push(t)
    }
    const tail = parts[parts.length - 1]
    const order = tail.findIndex((t) => t.depth === 0 && (t.upper === 'ORDER' || t.upper === 'LIMIT'))
    if (order > 0) parts[parts.length - 1] = tail.slice(0, order)
    parts.forEach((p, n) => {
      const s = span(this.sql, p)
      const r = this.q(s.text)
      this.step(`Query ${n + 1}`, `Query ${n + 1} runs on its own and gives ${plural(r.rows.length, 'row')}.`, s,
        this.grid(`query ${n + 1}`, r.columns, r.rows.map((cells, i) => ({ key: `q${n}-${i}`, cells, group: n }))))
    })
    const op = ops[0]
    const note = op === 'UNION ALL' ? 'UNION ALL stacks the results and keeps every row.'
      : op === 'UNION' ? 'UNION stacks the results and removes duplicate rows.'
      : op === 'INTERSECT' ? 'INTERSECT keeps only rows that appear in both results.'
      : 'EXCEPT keeps rows from the first result that are missing from the second.'
    this.step(op, note, span(this.sql, body), this.grid('result', final.columns, final.rows.map((cells, i) => ({ key: `r${i}`, cells }))))
  }

  explainSelect(body: Token[], final: Rel, temps: string[]) {
    const { clauses, full } = splitSelect(this.sql, body)
    const { distinct, items } = parseItems(this.sql, clauses.SELECT!)
    if (!clauses.FROM) {
      this.step('SELECT', 'With no table to read, the database just works out the expression.', full.SELECT,
        this.grid('result', final.columns, final.rows.map((cells, i) => ({ key: `r${i}`, cells }))))
      return
    }
    const sources = parseFrom(this.sql, clauses.FROM)

    // FROM and JOIN
    const names: string[] = []
    const fromSql: string[] = []
    const cols: { alias: string; col: string }[] = []
    const label = (c: { alias: string; col: string }) => (sources.length > 1 ? `${c.alias}.${c.col}` : c.col)
    const colSql = () => cols.map((c) => `${quote(c.alias)}.${quote(c.col)}`).join(', ')
    const ids = () => names.map((n) => `${quote(n)}.rowid`).join(', ')
    const readBase = (tail = '', extra = '') => {
      const r = this.q(`SELECT ${ids()}, ${extra}${colSql()} FROM ${fromSql.join(' ')} ${tail}`)
      const skip = names.length + (extra ? 1 : 0)
      return r.rows.map((x) => ({ ids: x.slice(0, names.length), extra: x[names.length], cells: x.slice(skip), key: idKey(x.slice(0, names.length)) }))
    }

    sources.forEach((s, n) => {
      const table = this.sourceTable(s, temps)
      const tableName = s.isSubquery ? s.alias : unquote(s.table.text)
      const leftRows = n ? readBase() : []
      const leftCols = cols.map(label)
      const own = this.columnsOf(table).map((col) => ({ alias: s.alias, col }))
      names.push(s.alias)
      cols.push(...own)
      fromSql.push(`${s.join ?? ''} ${quote(table)} AS ${quote(s.alias)} ${s.on?.text ?? ''}`)
      const merged = readBase()
      if (!n) {
        this.step('FROM', `Start with every row of “${tableName}”: ${plural(merged.length, 'row')}.`, sources.length > 1 ? s.full : full.FROM,
          this.grid(tableName, own.map(label), merged.map((r) => ({ key: r.key, cells: r.cells }))))
        return
      }
      const right = this.tableRows(table)
      const leftAt = new Map(leftRows.map((r, i) => [r.key, i]))
      const rightAt = new Map(right.rows.map((r, i) => [r.key, i]))
      const links: [number, number][] = []
      const leftHit = new Set<number>()
      const rightHit = new Set<number>()
      for (const r of merged) {
        const l = leftAt.get(idKey(r.ids.slice(0, -1)))
        const own = r.ids[r.ids.length - 1]
        const rr = own == null ? undefined : rightAt.get(String(own))
        if (l != null && rr != null) { links.push([l, rr]); leftHit.add(l); rightHit.add(rr) }
      }
      const on = s.on?.tokens ?? []
      const small = leftRows.length <= MAX_ROWS && right.rows.length <= MAX_ROWS
      const join = s.join ?? 'JOIN'
      const keepsLeft = /LEFT|FULL/.test(join)
      const lonely = leftRows.length - leftHit.size
      if (small && links.length <= 200) {
        const leftName = names.slice(0, -1).join(' + ')
        const own2 = right.columns
        this.step(join, /CROSS/.test(join) && !on.length
          ? 'Every row on the left is paired with every row on the right.'
          : `Each line joins two rows where the ON condition is true. ${lonely
            ? `${plural(lonely, 'row')} on the left ${lonely === 1 ? 'has' : 'have'} no partner${keepsLeft ? `, but ${join} keeps ${lonely === 1 ? 'it' : 'them'} anyway` : ' and will be dropped'}.`
            : 'Every row on the left found a partner.'}`, s.full, {
          type: 'links',
          left: { name: leftName, columns: leftCols, hotColumns: this.mentioned(on, cols.slice(0, -own.length)),
            rows: leftRows.map((r, i) => ({ key: `l${r.key}`, cells: r.cells, mark: leftHit.has(i) || keepsLeft ? undefined : 'drop' })) },
          right: { name: s.alias === tableName ? tableName : `${tableName} as ${s.alias}`, columns: own2, hotColumns: this.mentioned(on, own),
            rows: right.rows.map((r, i) => ({ key: `r${r.key}`, cells: r.cells, mark: rightHit.has(i) || /RIGHT|FULL/.test(join) ? undefined : 'drop' })) },
          links,
        })
      }
      this.step('Joined rows', `The pairs become ${plural(merged.length, 'wide row')}.${keepsLeft && lonely ? ' Rows without a partner get NULL in the right-hand columns.' : ''}`, s.full,
        this.grid('joined', cols.map(label), merged.map((r) => ({
          key: r.key, cells: r.cells, hot: r.ids[r.ids.length - 1] == null ? own.map((_, i) => cols.length - own.length + i) : undefined,
        }))))
    })

    const aliasMap = new Map(items.filter((i) => i.alias).map((i) => [i.alias!.toLowerCase(), i.expr.text]))
    const isColumn = (name: string) => cols.some((c) => c.col.toLowerCase() === name)
    /** SQLite lets later clauses use SELECT aliases; partial queries need the real expression. */
    const expand = (tokens: Token[]) => {
      let out = ''
      let at = tokens[0].start
      tokens.forEach((t, i) => {
        const name = unquote(t.text).toLowerCase()
        const expr = (t.kind === 'word' || t.kind === 'quoted') && tokens[i - 1]?.text !== '.' && tokens[i + 1]?.text !== '.' &&
          !isColumn(name) ? aliasMap.get(name) : undefined
        out += this.sql.slice(at, t.start) + (expr ? `(${expr})` : t.text)
        at = t.end
      })
      return out
    }

    // WHERE
    let where = ''
    if (clauses.WHERE) {
      for (const sub of findSubqueries(this.sql, clauses.WHERE.tokens)) this.subquery(sub)
      const cond = expand(clauses.WHERE.tokens)
      where = `WHERE ${cond}`
      const found = sources.length === 1 ? this.indexLookup(sources[0], fromSql[0], clauses.WHERE, expand, full.WHERE!) : undefined
      const rows = readBase('', `(${cond}), `).filter((r) => !found || found.has(r.key))
      const kept = rows.filter((r) => r.extra).length
      this.step('WHERE', found
        ? `Only the ${plural(rows.length, 'row')} the index pointed to ${rows.length === 1 ? 'is' : 'are'} read. ${kept} ${kept === 1 ? 'passes' : 'pass'} the whole condition.`
        : `The condition is checked once per row. ${kept} of ${rows.length} ${kept === 1 ? 'passes' : 'pass'}; the rest are dropped.`, full.WHERE,
        this.grid('rows', cols.map(label), rows.map((r) => ({ key: r.key, cells: r.cells, mark: r.extra ? 'keep' : 'drop' })),
          this.mentioned(clauses.WHERE.tokens, cols)))
    }

    // GROUP BY
    const calls = findCalls(this.sql, clauses.SELECT!.tokens)
    const havingCalls = clauses.HAVING ? findCalls(this.sql, clauses.HAVING.tokens).aggregates : []
    const grouped = !!clauses['GROUP BY'] || calls.aggregates.length > 0 || havingCalls.length > 0
    const groupExprs = clauses['GROUP BY']
      ? splitOn(clauses['GROUP BY'].tokens, ',', body[0].depth).map((p) =>
          p.length === 1 && p[0].kind === 'number' ? items[+p[0].text - 1].expr.text : expand(p))
      : []
    const groupKey = groupExprs.length ? `json_array(${groupExprs.join(', ')})` : `'all'`
    const groupOrder: string[] = []
    if (grouped) {
      const rows = readBase(groupExprs.length ? `${where} ORDER BY ${groupExprs.join(', ')}` : where, `${groupKey}, `)
      for (const r of rows) if (!groupOrder.includes(String(r.extra))) groupOrder.push(String(r.extra))
      this.step(groupExprs.length ? 'GROUP BY' : 'One group', groupExprs.length
        ? `Rows with the same ${clauses['GROUP BY']!.text} move together. That makes ${plural(groupOrder.length, 'group')}.`
        : `There is no GROUP BY, so all ${rows.length} rows form a single group.`, full['GROUP BY'] ?? full.SELECT,
        this.grid('groups', cols.map(label), rows.map((r) => ({ key: r.key, cells: r.cells, group: groupOrder.indexOf(String(r.extra)) })),
          this.mentioned([...(clauses['GROUP BY']?.tokens ?? []), ...calls.aggregates.flatMap((a) => a.tokens)], cols)))
    }
    const groupTail = groupExprs.length ? `GROUP BY ${groupExprs.join(', ')}` : ''
    const rowKey = grouped ? groupKey : names.map((n) => `coalesce(${quote(n)}.rowid, '-')`).join(` || '|' || `)
    const toKey = (v: Value) => (grouped ? `g${v}` : String(v))
    const from = `FROM ${fromSql.join(' ')} ${where} ${groupTail}`
    const groupOf = (v: Value) => (grouped ? Math.max(0, groupOrder.indexOf(String(v))) : undefined)
    const selectText = items.map((i) => this.sql.slice(i.expr.start, i.expr.end) + (i.alias ? ` AS ${quote(i.alias)}` : '')).join(', ')
    const width = final.columns.length

    // HAVING
    let having = ''
    if (clauses.HAVING) {
      for (const sub of findSubqueries(this.sql, clauses.HAVING.tokens)) this.subquery(sub)
      const cond = expand(clauses.HAVING.tokens)
      having = `HAVING ${cond}`
      const shown = new Set(items.map((i) => norm(i.expr.text)))
      const extra = havingCalls.filter((c) => !shown.has(norm(c.text)))
      const r = this.q(`SELECT ${selectText}${extra.map((e) => `, ${e.text}`).join('')}, (${cond}), ${rowKey} ${from}`)
      const n = r.columns.length
      const kept = r.rows.filter((x) => x[n - 2]).length
      this.step('HAVING', `Each group is now one row of totals. HAVING checks those totals and keeps ${kept} of ${plural(r.rows.length, 'group')}.`, full.HAVING,
        this.grid('groups', r.columns.slice(0, n - 2), r.rows.map((x) => ({
          key: toKey(x[n - 1]), cells: x.slice(0, n - 2), group: groupOf(x[n - 1]), mark: x[n - 2] ? 'keep' : 'drop' }))))
    }

    // Window functions
    if (calls.overs.length) this.window(calls.overs[0], cols.map(label), readBase, where, cols)

    // SELECT
    for (const sub of findSubqueries(this.sql, clauses.SELECT!.tokens)) this.subquery(sub)
    const named = clauses.WINDOW ? full.WINDOW!.text : ''
    const selected = this.q(`SELECT ${selectText}, ${rowKey} ${from} ${having} ${named}`)
    const star = items.length === 1 && items[0].expr.text === '*'
    const rows = selected.rows.map((x): GridRow => ({ key: toKey(x[width]), cells: x.slice(0, width), group: groupOf(x[width]) }))
    const hotItems = items.map((it, i) => (it.alias || findCalls(this.sql, it.expr.tokens).aggregates.length ? i : -1)).filter((i) => i >= 0)
    this.step('SELECT', star ? 'The star keeps every column.'
      : grouped ? `Each group is squeezed into one row, and the listed columns are worked out for it.`
      : `Only the listed column${width === 1 ? ' is' : 's are'} kept.`, full.SELECT,
      this.grid('result', final.columns, rows, star || items.some((i) => i.expr.text.endsWith('*') && i.expr.tokens.length < 4) ? undefined : hotItems))

    // DISTINCT
    let current = rows
    if (distinct) {
      const seen = new Set<string>()
      const marked = rows.map((r): GridRow => {
        const k = JSON.stringify(r.cells)
        const dup = seen.has(k)
        seen.add(k)
        return { ...r, mark: dup ? 'drop' : 'keep', tag: dup ? 'repeat' : undefined }
      })
      current = marked.filter((r) => r.mark === 'keep').map((r) => ({ ...r, mark: undefined }))
      this.step('DISTINCT', `Repeated rows are removed, which leaves ${current.length}.`, full.SELECT, this.grid('result', final.columns, marked))
    }

    // ORDER BY
    if (clauses['ORDER BY']) {
      const sortedRel = this.q(`SELECT ${distinct ? 'DISTINCT ' : ''}${selectText}${distinct ? '' : `, ${rowKey}`} ${from} ${having} ${named} ${full['ORDER BY']!.text}`)
      const pool = [...current]
      current = sortedRel.rows.map((x) => {
        const at = pool.findIndex((r) => (distinct ? same(r.cells, x) : r.key === toKey(x[width])))
        return pool.splice(at, 1)[0]
      })
      const keys = clauses['ORDER BY'].tokens
      const hot = final.columns.map((c, i) => (keys.some((t) => unquote(t.text).toLowerCase() === c.toLowerCase()) ? i : -1)).filter((i) => i >= 0)
      this.step('ORDER BY', `Rows move into order by ${clauses['ORDER BY'].text.replace(/\bDESC\b/gi, 'from high to low').replace(/\bASC\b/gi, 'from low to high')}.`,
        full['ORDER BY'], this.grid('result', final.columns, current, hot))
    }

    // LIMIT
    if (clauses.LIMIT) {
      const { tokens } = clauses.LIMIT
      const off = tokens.findIndex((t) => t.depth === body[0].depth && (t.upper === 'OFFSET' || t.text === ','))
      const num = (t: Token[]) => Number(this.q(`SELECT ${span(this.sql, t).text}`).rows[0][0])
      let limit = num(off < 0 ? tokens : tokens.slice(0, off))
      let offset = off < 0 ? 0 : num(tokens.slice(off + 1))
      if (off >= 0 && tokens[off].text === ',') [limit, offset] = [offset, limit]
      const end = limit < 0 ? Infinity : offset + limit
      const marked = current.map((r, i): GridRow => ({ ...r, mark: i >= offset && i < end ? 'keep' : 'drop' }))
      this.step('LIMIT', `${offset ? `The first ${offset} ${offset === 1 ? 'row is' : 'rows are'} skipped, then the` : 'The'} next ${Math.min(limit, Math.max(0, current.length - offset))} rows are kept.`.replace('The next', 'The first'),
        full.LIMIT, this.grid('result', final.columns, marked))
    }
  }

  sourceTable(s: Source, temps: string[]): string {
    if (!s.isSubquery) return unquote(s.table.text)
    const name = `__sub${this.temp++}`
    this.db.exec(`CREATE TEMP TABLE ${quote(name)} AS ${s.table.text}`)
    temps.push(name)
    const t = this.tableRows(name)
    this.step('Subquery', `The query in parentheses runs first and builds a temporary table called “${s.alias}”.`, s.table,
      this.grid(s.alias, t.columns, t.rows.map((r) => ({ ...r, mark: 'new' }))))
    return name
  }

  subquery(sub: Span) {
    let r: Rel
    try { r = this.q(sub.text) } catch {
      // It refers to the outer row, so it cannot run alone.
      this.step('Subquery', 'This inner query uses a column of the outer row, so it runs again for every row.', sub,
        { type: 'value', label: 'Runs', value: 'once per row' })
      return
    }
    if (r.rows.length === 1 && r.columns.length === 1) {
      this.step('Subquery', 'The inner query runs first. Its single value takes the place of the parentheses.', sub,
        { type: 'value', label: r.columns[0], value: String(r.rows[0][0] ?? 'NULL') })
    } else {
      this.step('Subquery', `The inner query runs first and returns a list of ${plural(r.rows.length, 'row')}.`, sub,
        this.grid('inner result', r.columns, r.rows.map((cells, i) => ({ key: `s${i}`, cells }))))
    }
  }

  window(over: Span, labels: string[], read: (t: string, e: string) => { key: string; cells: Value[]; extra: Value }[], where: string, cols: { alias: string; col: string }[]) {
    const t = over.tokens
    if (!t.length) return
    const d = t[0].depth
    const p = t.findIndex((x) => x.depth === d && x.upper === 'PARTITION')
    const o = t.findIndex((x) => x.depth === d && x.upper === 'ORDER')
    const frame = t.findIndex((x) => x.depth === d && /^(ROWS|RANGE|GROUPS)$/.test(x.upper))
    const end = frame < 0 ? t.length : frame
    const part = p >= 0 ? span(this.sql, t.slice(p + 2, o > p ? o : end)).text : ''
    const order = o >= 0 ? span(this.sql, t.slice(o + 2, end)).text : ''
    const key = part ? `json_array(${part})` : `'all'`
    const sort = [part, order].filter(Boolean).join(', ')
    const rows = read(`${where}${sort ? ` ORDER BY ${sort}` : ''}`, `${key}, `)
    const groups = [...new Set(rows.map((r) => String(r.extra)))]
    this.step('OVER', `${part ? `Rows are split into ${plural(groups.length, 'window')} by ${part}` : 'All rows share one window'}${order ? `, sorted by ${order}` : ''}. Unlike GROUP BY, every row stays.`, over,
      this.grid('windows', labels, rows.map((r) => ({ key: r.key, cells: r.cells, group: groups.indexOf(String(r.extra)) })), this.mentioned(t, cols)))
  }

  /** When SQLite would use a named index, draw the sorted index and the rows it points to. */
  indexLookup(s: Source, from: string, cond: Span, expand: (t: Token[]) => string, at: Span): Set<string> | undefined {
    const where = `WHERE ${expand(cond.tokens)}`
    const plan = this.q(`EXPLAIN QUERY PLAN SELECT * FROM ${from} ${where}`).rows.map((r) => String(r[3])).join(' ')
    const name = /USING (?:COVERING )?INDEX (\S+)/.exec(plan)?.[1]
    if (!name || name.startsWith('sqlite_')) return undefined
    const table = unquote(s.table.text)
    // The index only answers the parts of the condition about its own columns. The rest is checked on the rows it finds.
    const d = cond.tokens[0].depth
    const indexed = this.q(`PRAGMA index_info(${quote(name)})`).rows.map((r) => ({ alias: s.alias, col: String(r[2]) }))
    const simple = !cond.tokens.some((t) => t.depth === d && (t.upper === 'OR' || t.upper === 'BETWEEN'))
    const parts: Token[][] = [[]]
    for (const t of cond.tokens) if (simple && t.depth === d && t.upper === 'AND') parts.push([]); else parts[parts.length - 1].push(t)
    const own = parts.filter((p) => this.mentioned(p, indexed).length)
    const search = (own.length ? own : parts).map((p) => `(${expand(p)})`).join(' AND ')
    const hits = new Set(this.q(`SELECT ${quote(s.alias)}.rowid FROM ${from} WHERE ${search}`).rows.map((r) => String(r[0])))
    const view = this.indexView(name, table, hits)
    if (!view) return undefined
    // The table was not read from the top after all.
    this.steps.pop()
    this.step('Index search', `The database jumps to the right spot in the sorted index “${name}” and follows ${plural(hits.size, 'pointer')}. It never looks at the other rows.`, at, view)
    return hits
  }
  indexView(index: string, table: string, hits?: Set<string>): Step['view'] | undefined {
    const cols = this.q(`PRAGMA index_info(${quote(index)})`).rows.map((r) => String(r[2]))
    const t = this.tableRows(table)
    if (!cols.length || t.rows.length > MAX_ROWS) return undefined
    const list = cols.map(quote).join(', ')
    const entries = this.q(`SELECT rowid, ${list} FROM ${quote(table)} ORDER BY ${list}, rowid`).rows
    const at = new Map(t.rows.map((r, i) => [r.key, i]))
    const hit = (k: string) => !hits || hits.has(k)
    return {
      type: 'links',
      left: { name: `${index} (sorted)`, columns: cols, rows: entries.map((e) => ({ key: `i${e[0]}`, cells: e.slice(1), mark: hit(String(e[0])) ? (hits ? 'keep' : undefined) : 'idle' })) },
      right: { name: table, columns: t.columns, hotColumns: cols.map((c) => t.columns.indexOf(c)), rows: t.rows.map((r) => ({ ...r, mark: hit(r.key) ? (hits ? 'keep' : undefined) : 'idle' })) },
      links: entries.map((e, i): [number, number] => [i, at.get(String(e[0]))!]).filter(([i]) => hit(String(entries[i][0]))),
    }
  }

  /** Columns whose names appear in an expression, ignoring nested subqueries. */
  mentioned(tokens: Token[], cols: { alias: string; col: string }[]): number[] {
    const subs = findSubqueries(this.sql, tokens)
    const own = tokens.filter((t) => !subs.some((s) => t.start >= s.start && t.end <= s.end))
    const hit = new Set<number>()
    own.forEach((t, i) => {
      if (t.kind !== 'word' && t.kind !== 'quoted') return
      const name = unquote(t.text).toLowerCase()
      const q = own[i - 1]?.text === '.' ? unquote(own[i - 2].text).toLowerCase() : undefined
      cols.forEach((c, n) => {
        if (c.col.toLowerCase() === name && (!q || q === c.alias.toLowerCase())) hit.add(n)
      })
    })
    return [...hit]
  }

  // ---------- Changes ----------

  change(tokens: Token[], all: Span, kind: 'insert' | 'update' | 'delete') {
    const nameAt = kind === 'update' ? 1 : tokens.findIndex((t) => t.upper === 'INTO' || t.upper === 'FROM') + 1
    const table = unquote(tokens[nameAt].text)
    this.lastTable = table
    const before = this.tableRows(table)
    const whereAt = tokens.findIndex((t) => t.depth === 0 && t.upper === 'WHERE')
    const where = whereAt > 0 && kind !== 'insert' ? span(this.sql, tokens.slice(whereAt)) : undefined
    let targets = new Set(before.rows.map((r) => r.key))
    if (where) targets = new Set(this.q(`SELECT rowid FROM ${quote(table)} ${where.text}`).rows.map((r) => String(r[0])))
    const start = this.steps.length
    if (kind === 'insert') {
      this.step('Before', `“${table}” has ${plural(before.rows.length, 'row')}.`, span(this.sql, tokens.slice(0, nameAt + 1)), this.grid(table, before.columns, before.rows))
    } else {
      this.step('Find rows', where
        ? `The WHERE condition picks ${targets.size} of ${plural(before.rows.length, 'row')} to ${kind}.`
        : `There is no WHERE, so all ${plural(before.rows.length, 'row')} will be ${kind}d.`, where ?? all,
        this.grid(table, before.columns, before.rows.map((r) => ({
          ...r, mark: kind === 'delete' ? (targets.has(r.key) ? 'drop' : undefined) : targets.has(r.key) ? 'keep' : 'idle' })),
          where && this.mentioned(where.tokens, before.columns.map((col) => ({ alias: table, col })))))
    }
    try { this.db.exec(all.text) } catch (e) { this.steps.length = start; throw e }
    const after = this.tableRows(table)
    const old = new Map(before.rows.map((r) => [r.key, r]))
    let added = 0
    let changed = 0
    const rows = after.rows.map((r): GridRow => {
      const was = old.get(r.key)
      if (!was) { added++; return { ...r, mark: 'new' } }
      const hot = r.cells.map((c, i) => (same(c, was.cells[i]) ? -1 : i)).filter((i) => i >= 0)
      if (!hot.length) return r
      changed++
      return { ...r, mark: 'changed', hot, tag: hot.length === 1 ? `was ${was.cells[hot[0]] ?? 'NULL'}` : undefined }
    })
    const gone = before.rows.length + added - after.rows.length
    const [title, note] = kind === 'insert' ? ['INSERT', `${plural(added, 'new row')} added. The table now has ${after.rows.length}.`]
      : kind === 'update' ? ['SET', `The new values are written. ${plural(changed, 'row')} changed.`]
      : ['DELETE', `${plural(gone, 'row')} removed. ${after.rows.length} left.`]
    this.step(title, note, kind === 'update' ? span(this.sql, tokens.slice(nameAt + 1, whereAt > 0 ? whereAt : undefined)) : all, this.grid(table, after.columns, rows))
  }

  createTable(tokens: Token[], all: Span) {
    this.db.exec(all.text)
    let at = tokens.findIndex((t) => t.upper === 'TABLE') + 1
    if (tokens[at].upper === 'IF') at += 3
    const table = unquote(tokens[at].text)
    this.lastTable = table
    const info = this.q(`PRAGMA table_info(${quote(table)})`).rows
    const refs = new Map(this.q(`PRAGMA foreign_key_list(${quote(table)})`).rows.map((r) => [String(r[3]), `points to ${r[2]}${r[4] ? `.${r[4]}` : ''}`]))
    this.step('CREATE TABLE', `“${table}” now exists, with ${plural(info.length, 'column')} and no rows. Each line below is one column and its rules.`, all,
      this.grid(table, ['column', 'type', 'rules'], info.map((c) => ({
        key: String(c[1]), mark: 'new',
        cells: [c[1], c[2] || 'any', [c[5] ? 'primary key' : '', c[3] ? 'required' : '', c[4] != null ? `default ${c[4]}` : '', refs.get(String(c[1])) ?? ''].filter(Boolean).join(', ') || 'none'],
      }))))
  }

  createIndex(tokens: Token[], all: Span) {
    this.db.exec(all.text)
    const on = tokens.findIndex((t) => t.upper === 'ON')
    const index = unquote(tokens[on - 1].text)
    const table = unquote(tokens[on + 1].text)
    this.step('CREATE INDEX', `The index is a separate, sorted copy of the column. Each entry points back to its row in “${table}”.`, all,
      this.indexView(index, table) ?? { type: 'value', label: index, value: 'created' })
  }
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, '')

export function friendlySqlError(message: string): string {
  let m: RegExpExecArray | null
  if ((m = /near "(.+)": syntax error/.exec(message))) return `The database stopped reading at “${m[1]}”. Look for a typo, a missing comma or a missing keyword just before it.`
  if (/incomplete input/.test(message)) return 'The statement ends too early. Check for an unclosed parenthesis or quote, or a clause with nothing after it.'
  if ((m = /no such column: (.+)/.exec(message))) return `There is no column called “${m[1]}” here. Check the spelling in the Data tab. Text values need single quotes.`
  if ((m = /no such table: (.+)/.exec(message))) return `There is no table called “${m[1]}”. The Data tab lists the tables you can use.`
  if ((m = /ambiguous column name: (.+)/.exec(message))) return `“${m[1]}” exists in more than one table. Put the table name in front, like books.${m[1].split('.').pop()}.`
  if ((m = /UNIQUE constraint failed: (.+)/.exec(message))) return `A row with that ${m[1]} already exists, and the values must be unique.`
  if ((m = /NOT NULL constraint failed: (.+)/.exec(message))) return `${m[1]} is required, so it cannot be empty.`
  if (/FOREIGN KEY constraint failed/.test(message)) return 'This change points to a row that does not exist in the other table.'
  return `The database said: ${message}`
}

export function runSql(SQL: SqlJsStatic, seed: string, code: string): Execution {
  const db = new SQL.Database()
  const runner = new Runner(db, code)
  let error: string | undefined
  try {
    db.exec(seed)
    db.exec('PRAGMA foreign_keys = ON')
    runner.run()
    if (!runner.steps.length) error = 'There is no SQL to run yet.'
  } catch (e) {
    error = friendlySqlError(e instanceof Error ? e.message : String(e))
  }
  const tables = runner.q(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).rows.map((r) => String(r[0]))
  const state = Object.fromEntries(tables.map((t) => [t, {
    columns: runner.columnsOf(t),
    rows: runner.q(`SELECT * FROM ${quote(t)}`).rows,
    indexes: runner.q(`PRAGMA index_list(${quote(t)})`).rows.filter((r) => !String(r[1]).startsWith('sqlite_'))
      .map((r) => runner.q(`PRAGMA index_info(${quote(String(r[1]))})`).rows.map((c) => c[2])),
  }])) as Value
  db.close()
  return { steps: runner.steps, error, outcome: { result: runner.result.rows, columns: runner.result.columns, state } }
}
export type { SelectItem }
