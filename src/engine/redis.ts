import type { Execution, RedisKey, Step, Value } from './types'

type Entry =
  | { type: 'string'; v: string }
  | { type: 'list'; v: string[] }
  | { type: 'hash'; v: Map<string, string> }
  | { type: 'set'; v: Set<string> }
  | { type: 'zset'; v: Map<string, number> }
type Kind = Entry['type']
type Reply = string | number | null | Reply[]

class CodeError extends Error {}
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`

interface Line { words: string[]; start: number; end: number }
function parse(code: string): Line[] {
  const out: Line[] = []
  let at = 0
  for (const raw of code.split('\n')) {
    const start = at + raw.length - raw.trimStart().length
    const text = raw.trim()
    at += raw.length + 1
    if (!text || text.startsWith('#')) continue
    const words: string[] = []
    const re = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^\s"']+)|(["'])/g
    for (let m; (m = re.exec(text)); ) {
      if (m[4]) throw new CodeError(`A quote is never closed in: ${text}`)
      words.push(m[3] ?? (m[1] ?? m[2]).replace(/\\(.)/g, '$1'))
    }
    out.push({ words, start, end: start + text.length })
  }
  return out
}

const int = (s: string) => {
  if (!/^-?\d+$/.test(s ?? '')) throw new CodeError(`“${s}” is not a whole number.`)
  return Number(s)
}
const num = (s: string) => {
  if (s === undefined || s === '' || Number.isNaN(Number(s))) throw new CodeError(`“${s}” is not a number.`)
  return Number(s)
}

class Store {
  data = new Map<string, Entry>()
  ttl = new Map<string, number>()

  get<K extends Kind>(key: string, type: K): Extract<Entry, { type: K }> | undefined {
    const e = this.data.get(key)
    if (e && e.type !== type) throw new CodeError(`“${key}” holds a ${e.type}, but this command needs a ${type}.`)
    return e as Extract<Entry, { type: K }> | undefined
  }
  make<K extends Kind>(key: string, type: K, empty: () => Entry): Extract<Entry, { type: K }> {
    const e = this.get(key, type)
    if (e) return e
    const fresh = empty()
    this.data.set(key, fresh)
    return fresh as Extract<Entry, { type: K }>
  }
  /** Redis removes a collection as soon as its last element is gone. */
  tidy(key: string) {
    const e = this.data.get(key)
    if (e && e.type !== 'string' && (Array.isArray(e.v) ? e.v.length : e.v.size) === 0) this.del(key)
  }
  del(key: string) { this.ttl.delete(key); return this.data.delete(key) ? 1 : 0 }
  ranked(key: string) {
    const z = this.get(key, 'zset')
    return z ? [...z.v].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1)) : []
  }
}

const range = <T,>(a: T[], from: string, to: string) => {
  const s = int(from), e = int(to)
  return a.slice(s < 0 ? Math.max(0, a.length + s) : s, (e < 0 ? a.length + e : e) + 1)
}

/** [minimum arguments, what it does, implementation] */
type Cmd = [number, (r: Reply, a: string[]) => string, (s: Store, a: string[]) => Reply]
const set = (s: Store, k: string) => s.make(k, 'set', () => ({ type: 'set', v: new Set() }))
const list = (s: Store, k: string) => s.make(k, 'list', () => ({ type: 'list', v: [] }))
const hash = (s: Store, k: string) => s.make(k, 'hash', () => ({ type: 'hash', v: new Map() }))
const zset = (s: Store, k: string) => s.make(k, 'zset', () => ({ type: 'zset', v: new Map() }))
const needPairs = (a: string[]) => { if (a.length % 2) throw new CodeError('Values must come in pairs.') }

const incr = (s: Store, k: string, by: number): number => {
  const e = s.make(k, 'string', () => ({ type: 'string', v: '0' }))
  e.v = String(int(e.v) + by)
  return Number(e.v)
}
const withScores = (rows: [string, number][], a: string[]): Reply[] =>
  a.some((w) => w.toUpperCase() === 'WITHSCORES') ? rows.flatMap(([m, n]) => [m, String(n)]) : rows.map(([m]) => m)
const pop = (s: Store, k: string, left: boolean): Reply => {
  const l = s.get(k, 'list')
  const v = left ? l?.v.shift() : l?.v.pop()
  s.tidy(k)
  return v ?? null
}
const combine = (s: Store, a: string[], op: 'inter' | 'union' | 'diff') => {
  const [first, ...rest] = a.map((k) => s.get(k, 'set')?.v ?? new Set<string>())
  if (op === 'union') return [...new Set([...first, ...rest.flatMap((r) => [...r])])]
  return [...first].filter((v) => (op === 'inter' ? rest.every((r) => r.has(v)) : !rest.some((r) => r.has(v))))
}

const COMMANDS: Record<string, Cmd> = {
  SET: [2, (r, a) => r === null ? `“${a[0]}” already exists, so NX leaves it alone.` : `The value is stored under the key “${a[0]}”.${a.length > 3 ? ' It also gets an expiry time.' : ''}`, (s, a) => {
    const opts = a.slice(2).map((w) => w.toUpperCase())
    for (let i = 0; i < opts.length; i++) {
      if (opts[i] === 'EX' || opts[i] === 'PX') { int(a[2 + i + 1]); i++ } else if (!['NX', 'XX', 'KEEPTTL'].includes(opts[i])) throw new CodeError(`SET does not know the option “${a[2 + i]}”. Put quotes around a value with spaces.`)
    }
    if (opts.includes('NX') && s.data.has(a[0])) return null
    if (opts.includes('XX') && !s.data.has(a[0])) return null
    const ex = opts.indexOf('EX'), px = opts.indexOf('PX')
    if (!opts.includes('KEEPTTL')) s.ttl.delete(a[0])
    s.data.set(a[0], { type: 'string', v: a[1] })
    if (ex >= 0) s.ttl.set(a[0], int(a[2 + ex + 1]))
    if (px >= 0) s.ttl.set(a[0], Math.ceil(int(a[2 + px + 1]) / 1000))
    return 'OK'
  }],
  SETEX: [3, (_, a) => `The value is stored and will vanish after ${a[1]} seconds.`, (s, a) => { const t = int(a[1]); s.data.set(a[0], { type: 'string', v: a[2] }); s.ttl.set(a[0], t); return 'OK' }],
  GET: [1, (r, a) => r === null ? `There is nothing under “${a[0]}”, so the reply is nil.` : `Redis goes straight to “${a[0]}” and returns its value.`, (s, a) => s.get(a[0], 'string')?.v ?? null],
  MSET: [2, (_, a) => `${a.length / 2} keys are stored in one trip.`, (s, a) => { needPairs(a); for (let i = 0; i < a.length; i += 2) { s.ttl.delete(a[i]); s.data.set(a[i], { type: 'string', v: a[i + 1] }) } return 'OK' }],
  MGET: [1, () => 'Several keys are read in one trip.', (s, a) => a.map((k) => { const e = s.data.get(k); return e?.type === 'string' ? e.v : null })],
  APPEND: [2, () => 'The text is added to the end.', (s, a) => { const e = s.make(a[0], 'string', () => ({ type: 'string', v: '' })); e.v += a[1]; return e.v.length }],
  STRLEN: [1, () => 'The length of the text is returned.', (s, a) => s.get(a[0], 'string')?.v.length ?? 0],
  INCR: [1, (r) => `The number goes up by one and the new value, ${r}, is returned.`, (s, a) => incr(s, a[0], 1)],
  DECR: [1, (r) => `The number goes down by one and the new value, ${r}, is returned.`, (s, a) => incr(s, a[0], -1)],
  INCRBY: [2, (r, a) => `${a[1]} is added in a single step. The new value is ${r}.`, (s, a) => incr(s, a[0], int(a[1]))],
  DECRBY: [2, (r, a) => `${a[1]} is subtracted in a single step. The new value is ${r}.`, (s, a) => incr(s, a[0], -int(a[1]))],
  DEL: [1, (r) => `${plural(Number(r), 'key')} removed.`, (s, a) => a.reduce((n, k) => n + s.del(k), 0)],
  EXISTS: [1, (r) => (r ? 'The key exists.' : 'The key does not exist.'), (s, a) => a.filter((k) => s.data.has(k)).length],
  TYPE: [1, (r) => `The key holds: ${r}.`, (s, a) => s.data.get(a[0])?.type ?? 'none'],
  KEYS: [1, (r) => `Redis checks every key name. ${plural((r as Reply[]).length, 'key')} fit the pattern.`, (s, a) => {
    const re = new RegExp('^' + a[0].replace(/[.+^${}()|\\[\]]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$')
    return [...s.data.keys()].filter((k) => re.test(k)).sort()
  }],
  EXPIRE: [2, (r, a) => r ? `A countdown of ${a[1]} seconds starts. At zero, Redis deletes the key by itself.` : 'There is no such key, so nothing happens.', (s, a) => { const t = int(a[1]); if (!s.data.has(a[0])) return 0; if (t <= 0) s.del(a[0]); else s.ttl.set(a[0], t); return 1 }],
  TTL: [1, (r) => r === -2 ? 'The key does not exist, so the reply is -2.' : r === -1 ? 'The key has no expiry, so the reply is -1.' : `The key has ${r} seconds left. The clock is paused in this sandbox.`, (s, a) => !s.data.has(a[0]) ? -2 : s.ttl.get(a[0]) ?? -1],
  PERSIST: [1, () => 'The countdown is removed, so the key stays.', (s, a) => (s.ttl.delete(a[0]) ? 1 : 0)],

  LPUSH: [2, (r) => `Added at the left end. The list now has ${r}.`, (s, a) => { const l = list(s, a[0]); a.slice(1).forEach((v) => l.v.unshift(v)); return l.v.length }],
  RPUSH: [2, (r) => `Added at the right end. The list now has ${r}.`, (s, a) => list(s, a[0]).v.push(...a.slice(1))],
  LPOP: [1, (r) => r === null ? 'The list is empty.' : `“${r}” is taken off the left end and returned.`, (s, a) => pop(s, a[0], true)],
  RPOP: [1, (r) => r === null ? 'The list is empty.' : `“${r}” is taken off the right end and returned.`, (s, a) => pop(s, a[0], false)],
  LLEN: [1, () => 'The number of items is returned.', (s, a) => s.get(a[0], 'list')?.v.length ?? 0],
  LRANGE: [3, (_, a) => `Items from position ${a[1]} to ${a[2]} are read. Negative positions count from the end. The list does not change.`, (s, a) => range(s.get(a[0], 'list')?.v ?? [], a[1], a[2])],
  LTRIM: [3, (_, a) => `Only positions ${a[1]} to ${a[2]} are kept.`, (s, a) => { const l = s.get(a[0], 'list'); if (l) l.v = range(l.v, a[1], a[2]); s.tidy(a[0]); return 'OK' }],

  HSET: [3, (r, a) => `${plural((a.length - 1) / 2, 'field')} written to the hash; ${r} ${r === 1 ? 'is' : 'are'} new.`, (s, a) => { needPairs(a.slice(1)); const h = hash(s, a[0]); const n = h.v.size; for (let i = 1; i < a.length; i += 2) h.v.set(a[i], a[i + 1]); return h.v.size - n }],
  HGET: [2, (_, a) => `Only the field “${a[1]}” is read, not the whole hash.`, (s, a) => s.get(a[0], 'hash')?.v.get(a[1]) ?? null],
  HMGET: [2, () => 'Only the listed fields are read.', (s, a) => a.slice(1).map((f) => s.get(a[0], 'hash')?.v.get(f) ?? null)],
  HGETALL: [1, () => 'Every field and value is returned.', (s, a) => [...(s.get(a[0], 'hash')?.v ?? [])].flat()],
  HDEL: [2, (r) => `${plural(Number(r), 'field')} removed.`, (s, a) => { const h = s.get(a[0], 'hash'); const n = a.slice(1).filter((f) => h?.v.delete(f)).length; s.tidy(a[0]); return n }],
  HEXISTS: [2, (r) => (r ? 'The field exists.' : 'The field does not exist.'), (s, a) => (s.get(a[0], 'hash')?.v.has(a[1]) ? 1 : 0)],
  HINCRBY: [3, (r, a) => `The field “${a[1]}” changes by ${a[2]}, to ${r}. The other fields are untouched.`, (s, a) => { const by = int(a[2]); const h = hash(s, a[0]); const n = int(h.v.get(a[1]) ?? '0') + by; h.v.set(a[1], String(n)); return n }],
  HKEYS: [1, () => 'The field names are returned.', (s, a) => [...(s.get(a[0], 'hash')?.v.keys() ?? [])]],

  SADD: [2, (r, a) => `${r} of ${a.length - 1} added. A set ignores members it already has.`, (s, a) => { const e = set(s, a[0]); const n = e.v.size; a.slice(1).forEach((v) => e.v.add(v)); return e.v.size - n }],
  SREM: [2, (r) => `${plural(Number(r), 'member')} removed.`, (s, a) => { const e = s.get(a[0], 'set'); const n = a.slice(1).filter((v) => e?.v.delete(v)).length; s.tidy(a[0]); return n }],
  SMEMBERS: [1, () => 'Every member is returned, in no promised order.', (s, a) => [...(s.get(a[0], 'set')?.v ?? [])]],
  SISMEMBER: [2, (r, a) => `“${a[1]}” is ${r ? '' : 'not '}in the set. The check is instant, whatever the size.`, (s, a) => (s.get(a[0], 'set')?.v.has(a[1]) ? 1 : 0)],
  SCARD: [1, () => 'The number of members is returned.', (s, a) => s.get(a[0], 'set')?.v.size ?? 0],
  SINTER: [1, () => 'Only members found in every set are returned.', (s, a) => combine(s, a, 'inter')],
  SUNION: [1, () => 'Members of any of the sets are returned, each once.', (s, a) => combine(s, a, 'union')],
  SDIFF: [1, () => 'Members of the first set that are missing from the others are returned.', (s, a) => combine(s, a, 'diff')],

  ZADD: [3, (r) => `Members are placed by score. ${r} ${r === 1 ? 'is' : 'are'} new.`, (s, a) => { needPairs(a.slice(1)); const scores = a.slice(1).filter((_, i) => i % 2 === 0).map(num); const z = zset(s, a[0]); const n = z.v.size; scores.forEach((x, i) => z.v.set(a[2 + i * 2], x)); return z.v.size - n }],
  ZINCRBY: [3, (r, a) => `“${a[2]}” changes by ${a[1]}, to ${r}, and moves to its new place at once.`, (s, a) => { const by = num(a[1]); const z = zset(s, a[0]); const n = (z.v.get(a[2]) ?? 0) + by; z.v.set(a[2], n); return String(n) }],
  ZSCORE: [2, () => 'The score of that member is returned.', (s, a) => { const n = s.get(a[0], 'zset')?.v.get(a[1]); return n === undefined ? null : String(n) }],
  ZCARD: [1, () => 'The number of members is returned.', (s, a) => s.get(a[0], 'zset')?.v.size ?? 0],
  ZREM: [2, (r) => `${plural(Number(r), 'member')} removed.`, (s, a) => { const z = s.get(a[0], 'zset'); const n = a.slice(1).filter((v) => z?.v.delete(v)).length; s.tidy(a[0]); return n }],
  ZRANGE: [3, (_, a) => `Positions ${a[1]} to ${a[2]} are read, ${a.some((w) => w.toUpperCase() === 'REV') ? 'highest' : 'lowest'} score first.`, (s, a) => { const r = s.ranked(a[0]); if (a.some((w) => w.toUpperCase() === 'REV')) r.reverse(); return withScores(range(r, a[1], a[2]), a) }],
  ZREVRANGE: [3, (_, a) => `Positions ${a[1]} to ${a[2]} are read, highest score first.`, (s, a) => withScores(range(s.ranked(a[0]).reverse(), a[1], a[2]), a)],
  ZRANK: [2, () => 'The position is returned, counting from 0 at the lowest score.', (s, a) => { const i = s.ranked(a[0]).findIndex(([m]) => m === a[1]); return i < 0 ? null : i }],
  ZREVRANK: [2, () => 'The position is returned, counting from 0 at the highest score.', (s, a) => { const i = s.ranked(a[0]).reverse().findIndex(([m]) => m === a[1]); return i < 0 ? null : i }],
}

export function formatReply(r: Reply): string {
  if (r === null) return '(nil)'
  if (typeof r === 'number') return `(integer) ${r}`
  if (Array.isArray(r)) return r.length ? r.map((x, i) => `${i + 1}) ${formatReply(x)}`).join('\n') : '(empty)'
  return r === 'OK' ? r : `"${r}"`
}

function snapshot(s: Store): RedisKey[] {
  return [...s.data].map(([name, e]) => ({
    name, type: e.type, ttl: s.ttl.get(name),
    entries: e.type === 'string' ? [{ value: e.v }]
      : e.type === 'hash' ? [...e.v].map(([label, value]) => ({ label, value }))
      : e.type === 'zset' ? s.ranked(name).reverse().map(([label, v]) => ({ label, value: String(v) }))
      : [...e.v].map((value) => ({ value })),
  }))
}
const id = (e: { label?: string; value: string }) => `${e.label ?? ''}\u0000${e.value}`

function diff(before: RedisKey[], after: RedisKey[], touched: string[]): RedisKey[] {
  const old = new Map(before.map((k) => [k.name, k]))
  const out = after.map((k): RedisKey => {
    const was = old.get(k.name)
    if (!was) return { ...k, mark: 'new', entries: k.entries.map((e) => ({ ...e, fresh: true })) }
    const had = new Map<string, number>()
    was.entries.forEach((e) => had.set(id(e), (had.get(id(e)) ?? 0) + 1))
    const entries = k.entries.map((e) => {
      const n = had.get(id(e)) ?? 0
      had.set(id(e), n - 1)
      return { ...e, fresh: n < 1 }
    })
    const changed = was.ttl !== k.ttl || was.entries.length !== k.entries.length || entries.some((e) => e.fresh)
    return { ...k, entries, mark: changed ? 'changed' : touched.includes(k.name) ? 'keep' : undefined }
  })
  for (const k of before) if (!after.some((x) => x.name === k.name)) out.push({ ...k, mark: 'drop' })
  return out
}

export function runRedis(seed: string, code: string): Execution {
  const s = new Store()
  const steps: Step[] = []
  let last: Reply = null
  let error: string | undefined
  const exec = (line: Line, show: boolean) => {
    const name = line.words[0].toUpperCase()
    const args = line.words.slice(1)
    const cmd = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined
    if (!cmd) throw new CodeError(`This sandbox does not know the command “${line.words[0]}”.`)
    if (args.length < cmd[0]) throw new CodeError(`${name} needs at least ${plural(cmd[0], 'argument')}, but got ${args.length}.`)
    const before = snapshot(s)
    last = cmd[2](s, args)
    if (show) steps.push({ title: name, note: cmd[1](last, args), range: [line.start, line.end], view: { type: 'keys', keys: diff(before, snapshot(s), args), reply: formatReply(last) } })
  }
  try {
    for (const l of parse(seed)) exec(l, false)
    const lines = parse(code)
    if (!lines.length) error = 'There is no command to run yet.'
    for (const l of lines) exec(l, true)
  } catch (e) {
    error = e instanceof CodeError ? e.message : String(e)
  }
  const state = Object.fromEntries(snapshot(s).map((k) => [k.name, { type: k.type, ttl: k.ttl ?? null,
    entries: k.type === 'set' ? k.entries.map((e) => e.value).sort() : k.entries.map((e) => [e.label ?? null, e.value]) }]))
  return { steps, error, outcome: { result: last as Value, state: state as Value } }
}
