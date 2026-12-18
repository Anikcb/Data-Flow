export interface Token {
  text: string
  upper: string
  start: number
  end: number
  depth: number
  kind: 'word' | 'quoted' | 'string' | 'number' | 'punct'
}

/** In PostgreSQL, square brackets belong to arrays. In SQLite, they quote a name. */
export function tokenize(sql: string, arrays = false): Token[] {
  const out: Token[] = []
  let i = 0
  let depth = 0
  const push = (kind: Token['kind'], start: number, end: number, d = depth) => {
    const text = sql.slice(start, end)
    out.push({ text, upper: kind === 'word' ? text.toUpperCase() : text, start, end, depth: d, kind })
  }
  while (i < sql.length) {
    const c = sql[i]
    if (/\s/.test(c)) { i++; continue }
    if (sql.startsWith('--', i)) {
      const n = sql.indexOf('\n', i)
      i = n < 0 ? sql.length : n
      continue
    }
    if (sql.startsWith('/*', i)) {
      const n = sql.indexOf('*/', i + 2)
      i = n < 0 ? sql.length : n + 2
      continue
    }
    const start = i
    if (c === "'" || c === '"' || c === '`' || (c === '[' && !arrays)) {
      const close = c === '[' ? ']' : c
      i++
      while (i < sql.length) {
        if (sql[i] === close) {
          if (close !== ']' && sql[i + 1] === close) { i += 2; continue }
          break
        }
        i++
      }
      i = Math.min(i + 1, sql.length)
      push(c === "'" ? 'string' : 'quoted', start, i)
      continue
    }
    if (/[A-Za-z_\u0080-￿]/.test(c)) {
      while (i < sql.length && /[\w$\u0080-￿]/.test(sql[i])) i++
      push('word', start, i)
      continue
    }
    if (/\d/.test(c)) {
      while (i < sql.length && /[\w.]/.test(sql[i])) i++
      push('number', start, i)
      continue
    }
    i++
    if (c === '(' || c === '[') { push('punct', start, i, depth); depth++; continue }
    if (c === ')' || c === ']') { depth = Math.max(0, depth - 1); push('punct', start, i, depth); continue }
    const two = sql.slice(start, start + 2)
    if (['<=', '>=', '<>', '!=', '||', '=='].includes(two)) i++
    push('punct', start, i)
  }
  return out
}

/** A slice of the source: its text and where it sits. */
export interface Span { text: string; start: number; end: number; tokens: Token[] }

export function span(sql: string, tokens: Token[]): Span {
  if (!tokens.length) return { text: '', start: 0, end: 0, tokens }
  const start = tokens[0].start
  const end = tokens[tokens.length - 1].end
  return { text: sql.slice(start, end), start, end, tokens }
}

export function splitOn(tokens: Token[], text: string, depth: number): Token[][] {
  const parts: Token[][] = [[]]
  for (const t of tokens) {
    if (t.depth === depth && t.kind === 'punct' && t.text === text) parts.push([])
    else parts[parts.length - 1].push(t)
  }
  return parts.filter((p) => p.length)
}

export const unquote = (t: string) =>
  /^["`[]/.test(t) ? t.slice(1, -1).replace(/""/g, '"') : t
export const quote = (t: string) => `"${t.replace(/"/g, '""')}"`

const CLAUSES = ['SELECT', 'FROM', 'WHERE', 'GROUP', 'HAVING', 'WINDOW', 'ORDER', 'LIMIT'] as const
export type Clause = 'SELECT' | 'FROM' | 'WHERE' | 'GROUP BY' | 'HAVING' | 'WINDOW' | 'ORDER BY' | 'LIMIT'
export interface SelectParts {
  clauses: Partial<Record<Clause, Span>>
  /** Same spans, but including the keyword. */
  full: Partial<Record<Clause, Span>>
}

/** Splits one SELECT (no WITH, no UNION) into its clauses. */
export function splitSelect(sql: string, tokens: Token[]): SelectParts {
  const d = tokens[0].depth
  const starts: { name: Clause; at: number; skip: number }[] = []
  tokens.forEach((t, i) => {
    if (t.depth !== d || t.kind !== 'word') return
    if (!(CLAUSES as readonly string[]).includes(t.upper)) return
    const by = t.upper === 'GROUP' || t.upper === 'ORDER'
    if (by && tokens[i + 1]?.upper !== 'BY') return
    starts.push({ name: (by ? `${t.upper} BY` : t.upper) as Clause, at: i, skip: by ? 2 : 1 })
  })
  const parts: SelectParts = { clauses: {}, full: {} }
  starts.forEach((s, n) => {
    const end = starts[n + 1]?.at ?? tokens.length
    parts.clauses[s.name] = span(sql, tokens.slice(s.at + s.skip, end))
    parts.full[s.name] = span(sql, tokens.slice(s.at, end))
  })
  return parts
}

export interface Source {
  join?: string
  /** Text of the table name, or the subquery without its parentheses. */
  table: Span
  isSubquery: boolean
  /** A function used as a table, such as unnest(tags). */
  isFunction: boolean
  lateral: boolean
  alias: string
  on?: Span
  full: Span
}

const JOIN_WORDS = new Set(['NATURAL', 'LEFT', 'RIGHT', 'FULL', 'INNER', 'CROSS', 'OUTER', 'JOIN'])

export function parseFrom(sql: string, from: Span): Source[] {
  const tokens = from.tokens
  const d = tokens[0].depth
  const out: Source[] = []
  let i = 0
  while (i < tokens.length) {
    const begin = i
    let join: string | undefined
    if (tokens[i].text === ',') { join = 'CROSS JOIN'; i++ }
    else {
      const words: string[] = []
      while (i < tokens.length && JOIN_WORDS.has(tokens[i].upper)) words.push(tokens[i++].upper)
      if (words.length) join = words.join(' ')
    }
    const bodyStart = i
    while (
      i < tokens.length &&
      !(i > bodyStart && tokens[i].depth === d && (tokens[i].text === ',' || JOIN_WORDS.has(tokens[i].upper)))
    ) i++
    const body = tokens.slice(bodyStart, i)
    if (!body.length) throw new Error('Could not read the FROM clause')
    const onAt = body.findIndex((t) => t.depth === d && (t.upper === 'ON' || t.upper === 'USING'))
    const head = onAt < 0 ? body : body.slice(0, onAt)
    const lateral = head[0].upper === 'LATERAL'
    if (lateral) head.shift()
    const isSubquery = head[0].text === '('
    const isFunction = !isSubquery && head[1]?.text === '('
    let close = 0
    if (isSubquery || isFunction) close = head.findIndex((t, n) => n > 0 && t.text === ')' && t.depth === d)
    const rest = head.slice(close + 1).filter((t) => t.upper !== 'AS' && t.depth === d && t.kind !== 'punct')
    const table = span(sql, isSubquery ? head.slice(1, close) : head.slice(0, close + 1))
    out.push({
      join,
      table,
      isSubquery,
      isFunction,
      lateral,
      alias: unquote(rest.length ? rest[rest.length - 1].text : head[0].text),
      on: onAt < 0 ? undefined : span(sql, body.slice(onAt)),
      full: span(sql, tokens.slice(begin, i)),
    })
  }
  return out
}

export interface SelectItem { expr: Span; alias?: string }
export function parseItems(sql: string, select: Span): { distinct: boolean; on?: Span; items: SelectItem[] } {
  let tokens = select.tokens
  const distinct = tokens[0]?.upper === 'DISTINCT'
  if (distinct || tokens[0]?.upper === 'ALL') tokens = tokens.slice(1)
  let on: Span | undefined
  if (distinct && tokens[0]?.upper === 'ON' && tokens[1]?.text === '(') {
    const c = closing(tokens, 1)
    on = span(sql, tokens.slice(2, c))
    tokens = tokens.slice(c + 1)
  }
  if (!tokens.length) return { distinct, on, items: [] }
  const d = tokens[0].depth
  const items = splitOn(tokens, ',', d).map((part): SelectItem => {
    const as = part.findIndex((t) => t.depth === d && t.upper === 'AS')
    if (as > 0) return { expr: span(sql, part.slice(0, as)), alias: part[as + 1] && unquote(part[as + 1].text) }
    const last = part[part.length - 1]
    const prev = part[part.length - 2]
    const bare =
      part.length > 1 && (last.kind === 'word' || last.kind === 'quoted') && last.upper !== 'END' &&
      (prev.kind !== 'punct' || prev.text === ')')
    if (bare && prev.kind !== 'punct' && /^(NOT|AND|OR|IS|LIKE|IN|OVER)$/.test(prev.upper)) return { expr: span(sql, part) }
    if (bare && last.upper !== 'NULL') return { expr: span(sql, part.slice(0, -1)), alias: unquote(last.text) }
    return { expr: span(sql, part) }
  })
  return { distinct, on, items }
}

const AGG = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'TOTAL', 'GROUP_CONCAT',
  'STRING_AGG', 'ARRAY_AGG', 'JSON_AGG', 'JSONB_AGG', 'JSONB_OBJECT_AGG', 'BOOL_AND', 'BOOL_OR', 'EVERY'])
/** Finds aggregate calls outside subqueries; window calls (followed by OVER) are reported apart. */
export function findCalls(sql: string, tokens: Token[]): { aggregates: Span[]; overs: Span[] } {
  const aggregates: Span[] = []
  const overs: Span[] = []
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if (t.text === '(' && tokens[i + 1]?.upper === 'SELECT') {
      i = closing(tokens, i)
      continue
    }
    if (t.upper === 'OVER' && tokens[i + 1]?.text === '(') {
      const c = closing(tokens, i + 1)
      overs.push(span(sql, tokens.slice(i + 2, c)))
      i = c
      continue
    }
    if (t.kind === 'word' && AGG.has(t.upper) && tokens[i + 1]?.text === '(') {
      const c = closing(tokens, i + 1)
      if (tokens[c + 1]?.upper !== 'OVER') aggregates.push(span(sql, tokens.slice(i, c + 1)))
      i = c
    }
  }
  return { aggregates, overs }
}

export function closing(tokens: Token[], open: number): number {
  const d = tokens[open].depth
  for (let i = open + 1; i < tokens.length; i++) if (tokens[i].text === ')' && tokens[i].depth === d) return i
  return tokens.length - 1
}

/** Subqueries written directly in an expression: `( SELECT ... )`. */
export function findSubqueries(sql: string, tokens: Token[]): Span[] {
  const out: Span[] = []
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].text === '(' && tokens[i + 1]?.upper === 'SELECT') {
      const c = closing(tokens, i)
      out.push(span(sql, tokens.slice(i + 1, c)))
      i = c
    }
  }
  return out
}
