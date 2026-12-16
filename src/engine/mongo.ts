import { parseExpressionAt, type Node } from 'acorn'
import { Aggregator, Query, find as mfind, update as mupdate } from 'mingo'
import type { DocItem, Execution, Mark, Step, Value } from './types'

type Doc = Record<string, Value>
export type MongoSeed = Record<string, Doc[]>
type Any = any // eslint-disable-line @typescript-eslint/no-explicit-any

class CodeError extends Error {}
const MAX_DOCS = 40
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`
const clone = <T,>(v: T): T => structuredClone(v)
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

// ---------- Reading the code. Nothing is eval'd: only data literals and db.* calls are understood. ----------

interface Call { name: string; args: Any[]; argNodes: Any[]; start: number; end: number }
interface Command { collection: string; calls: Call[]; start: number; end: number }

function literal(n: Any): Any {
  switch (n.type) {
    case 'Literal': return n.regex ? new RegExp(n.regex.pattern, n.regex.flags) : n.value
    case 'TemplateLiteral': if (!n.expressions.length) return n.quasis[0].value.cooked; break
    case 'ArrayExpression': return n.elements.map((e: Any) => literal(e))
    case 'ObjectExpression': {
      const o: Any = {}
      for (const p of n.properties) {
        if (p.type !== 'Property' || p.computed || p.shorthand) throw new CodeError('Write each field as name: value.')
        const key = p.key.type === 'Identifier' ? p.key.name : String(p.key.value)
        Object.defineProperty(o, key, { value: literal(p.value), enumerable: true, writable: true, configurable: true })
      }
      return o
    }
    case 'UnaryExpression': {
      const v = literal(n.argument)
      if (n.operator === '-') return -v
      if (n.operator === '+') return +v
      if (n.operator === '!') return !v
      break
    }
    case 'Identifier': if (n.name === 'undefined') return undefined
      throw new CodeError(`“${n.name}” is not defined. Put quotes around text values.`)
    case 'CallExpression': case 'NewExpression': {
      const name = n.callee.name
      const args = n.arguments.map(literal)
      // Dates are kept as ISO text, which sorts and compares in the right order.
      if (name === 'ObjectId') return args[0]
      if (name === 'Date' || name === 'ISODate') return args.length ? new Date(args[0]).toISOString() : '2026-01-01T00:00:00.000Z'
      if (['NumberInt', 'NumberLong', 'NumberDecimal'].includes(name)) return Number(args[0])
    }
  }
  throw new CodeError('Only plain values, objects and arrays can be used here.')
}

function parse(code: string): Command[] {
  const out: Command[] = []
  let pos = 0
  for (;;) {
    const skip = /^(?:\s|;|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/.exec(code.slice(pos))![0].length
    pos += skip
    if (pos >= code.length) return out
    let node: Any
    try {
      node = parseExpressionAt(code, pos, { ecmaVersion: 2022 }) as Node
    } catch (e) {
      const at = (e as { loc?: { line: number; column: number } }).loc
      throw new CodeError(`The code could not be read${at ? ` at line ${at.line}, column ${at.column + 1}` : ''}. Look for a missing bracket, comma or quote.`)
    }
    const calls: Call[] = []
    let n = node
    while (n.type === 'CallExpression') {
      if (n.callee.type !== 'MemberExpression') throw new CodeError('Start with db, then the collection, then a command: db.dishes.find()')
      calls.unshift({ name: n.callee.property.name, args: n.arguments.map(literal), argNodes: n.arguments, start: n.callee.property.start, end: n.end })
      n = n.callee.object
    }
    if (calls[0]?.name === 'getCollection' && n.name === 'db') calls.shift()
    else if (n.type !== 'MemberExpression' || n.object.name !== 'db' || !calls.length)
      throw new CodeError('Start with db, then the collection, then a command: db.dishes.find()')
    const collection = n.type === 'MemberExpression' ? n.property.name ?? n.property.value : ''
    out.push({ collection, calls, start: node.start, end: node.end })
    pos = node.end
  }
}

// ---------- Running it ----------

interface Item { key: string; doc: Doc }

class Runner {
  steps: Step[] = []
  result: Value = null
  db: MongoSeed
  indexes: Record<string, string[][]> = {}
  private nextId = 1
  constructor(seed: MongoSeed) { this.db = clone(seed) }

  step(title: string, note: string, range: [number, number], view: Step['view']) { this.steps.push({ title, note, range, view }) }
  docs(name: string, items: (Item & Omit<DocItem, 'doc' | 'key'>)[]): Step['view'] {
    return { type: 'docs', name, docs: items.slice(0, MAX_DOCS), hidden: Math.max(0, items.length - MAX_DOCS) }
  }
  items(name: string): Item[] { return (this.db[name] ?? []).map((doc, i) => ({ key: this.key(doc, i), doc })) }
  key(doc: Doc, i: number) { return doc._id === undefined ? `n${i}` : `d${JSON.stringify(doc._id)}` }
  /** Predictable ids, so the same insert always gives the same document. */
  newId() { return (0x65f1c0de0000 + this.nextId++).toString(16).padStart(24, '0') }

  run(cmd: Command) {
    const [first, ...rest] = cmd.calls
    const name = cmd.collection
    const creates = /^(insert|create)/.test(first.name)
    if (!this.db[name]) {
      if (!creates) throw new CodeError(`There is no collection called “${name}”. The Data tab lists the ones you can use.`)
      this.db[name] = []
    }
    const range: [number, number] = [first.start, first.end]
    const a = first.args
    switch (first.name) {
      case 'find': case 'findOne': return this.find(name, first, rest)
      case 'aggregate': {
        if (!Array.isArray(a[0])) throw new CodeError('aggregate() needs an array of stages: aggregate([ { $match: … } ])')
        return this.aggregate(name, first)
      }
      case 'countDocuments': {
        const items = this.filter(name, a[0] ?? {}, range)
        this.result = items.length
        return this.step('Count', 'The matching documents are counted.', range, { type: 'value', label: 'count', value: String(items.length) })
      }
      case 'distinct': {
        const items = this.filter(name, a[1] ?? {}, range)
        const vals = new Aggregator([{ $unwind: `$${a[0]}` }, { $group: { _id: `$${a[0]}` } }, { $sort: { _id: 1 } }]).run(items.map((i) => i.doc)) as Doc[]
        this.result = vals.map((v) => v._id)
        return this.step('Distinct', `Each different ${a[0]} is listed once.`, range, { type: 'value', label: String(a[0]), value: JSON.stringify(this.result) })
      }
      case 'insertOne': case 'insertMany': return this.insert(name, first)
      case 'updateOne': case 'updateMany': case 'replaceOne': return this.update(name, first)
      case 'deleteOne': case 'deleteMany': {
        if (!a[0]) throw new CodeError(`${first.name}() needs a filter. Use {} to match everything.`)
        const all = this.items(name)
        let hits = all.filter((i) => this.test(a[0], i.doc))
        if (first.name === 'deleteOne') hits = hits.slice(0, 1)
        const gone = new Set(hits.map((h) => h.key))
        this.step('Filter', `The filter picks ${plural(hits.length, 'document')} to delete.`, range, this.docs(name, all.map((i) => ({ ...i, hot: fields(a[0]), mark: gone.has(i.key) ? 'drop' as const : undefined }))))
        this.db[name] = all.filter((i) => !gone.has(i.key)).map((i) => i.doc)
        this.result = { deletedCount: hits.length }
        return this.step('Delete', `${plural(hits.length, 'document')} removed. ${this.db[name].length} left.`, range, this.docs(name, this.items(name)))
      }
      case 'createIndex': {
        if (!a[0] || typeof a[0] !== 'object') throw new CodeError('createIndex() needs the fields to index: createIndex({ city: 1 })')
        const keys = Object.keys(a[0])
        ;(this.indexes[name] ??= []).push(keys)
        this.result = Object.entries(a[0]).map(([k, v]) => `${k}_${v}`).join('_')
        return this.step('Create index', `The index is a sorted list of ${keys.join(' and ')} values. Each entry points back to its document.`, range, this.indexView(name, keys))
      }
    }
    throw new CodeError(`This sandbox does not know “${first.name}”. Try find, aggregate, insertOne, insertMany, updateOne, updateMany, deleteOne, deleteMany, countDocuments or createIndex.`)
  }

  test(filter: Doc, doc: Doc) { return new Query(filter as Any).test(doc) }

  filter(name: string, filter: Doc, range: [number, number]): Item[] {
    const all = this.items(name)
    const keys = Object.keys(filter)
    const hits = all.filter((i) => this.test(filter, i.doc))
    const index = (this.indexes[name] ?? []).find((ix) => keys.includes(ix[0]))
    if (index) {
      // Only a leading run of the index's fields can narrow the search. Other conditions are checked afterwards.
      const gap = index.findIndex((k) => !keys.includes(k))
      const own = gap < 0 ? index : index.slice(0, gap)
      const part = Object.fromEntries(own.map((k) => [k, filter[k]]))
      const found = all.filter((i) => this.test(part, i.doc))
      const hit = new Set(hits.map((h) => h.key))
      this.step('Index search', `The database looks up ${own.join(' and ')} in the sorted index and follows ${plural(found.length, 'pointer')}. It never opens the other documents.`, range,
        this.indexView(name, index, new Set(found.map((h) => h.key))))
      if (keys.length > own.length) this.step('Filter', `The rest of the filter is checked on the ${plural(found.length, 'document')} found. ${hits.length} ${hits.length === 1 ? 'matches' : 'match'}.`, range,
        this.docs(name, found.map((i) => ({ ...i, hot: fields(filter), mark: (hit.has(i.key) ? 'keep' : 'drop') as Mark }))))
    } else this.step('Collection', `Start with every document in “${name}”: ${all.length}.`, range, this.docs(name, all))
    if (keys.length && !index) {
      const hit = new Set(hits.map((h) => h.key))
      this.step('Filter', `Each document is checked against the filter. ${hits.length} of ${all.length} ${hits.length === 1 ? 'matches' : 'match'}.`, range,
        this.docs(name, all.map((i) => ({ ...i, hot: fields(filter), mark: (hit.has(i.key) ? 'keep' : 'drop') as Mark }))))
    }
    return hits
  }

  find(name: string, call: Call, rest: Call[]) {
    const [filter = {}, projection] = call.args
    const allowed = ['sort', 'limit', 'skip', 'projection', 'project', 'toArray', 'pretty', 'count']
    for (const c of rest) if (!allowed.includes(c.name)) throw new CodeError(`“${c.name}” cannot follow find(). Try sort, skip or limit.`)
    const f = call.argNodes[0]
    let items = this.filter(name, filter, f ? [f.start, f.end] : [call.start, call.end])
    const get = (n: string) => rest.filter((c) => c.name === n).pop()
    // MongoDB always sorts, then skips, then limits, whatever order they are written in.
    const sort = get('sort')
    if (sort) {
      items = this.keyed(items, { $sort: sort.args[0] })
      this.step('sort()', `Documents move into order by ${sortText(sort.args[0])}.`, [sort.start, sort.end], this.docs(name, items.map((i) => ({ ...i, hot: Object.keys(sort.args[0]) }))))
    }
    const skip = get('skip')
    if (skip) items = this.cut(name, items, skip.args[0], Infinity, 'skip()', [skip.start, skip.end])
    const limit = get('limit')
    if (limit) items = this.cut(name, items, 0, limit.args[0], 'limit()', [limit.start, limit.end])
    if (call.name === 'findOne' && items.length > 1) items = this.cut(name, items, 0, 1, 'findOne()', [call.start, call.end])
    const pCall = get('projection') ?? get('project')
    const proj = projection ?? pCall?.args[0]
    if (proj) {
      items = items.map((i) => ({ key: i.key, doc: mfind([i.doc], {}, proj).all()[0] as Doc }))
      const p = call.argNodes[1]
      this.step('Projection', 'Each document is trimmed to the fields you asked for.', p ? [p.start, p.end] : [pCall!.start, pCall!.end], this.docs('result', items))
    }
    if (get('count')) {
      this.result = items.length
      return this.step('count()', 'The matching documents are counted.', [call.start, call.end], { type: 'value', label: 'count', value: String(items.length) })
    }
    this.result = call.name === 'findOne' ? items[0]?.doc ?? null : items.map((i) => i.doc)
    this.finish(items, name)
  }

  finish(items: Item[], name: string) {
    const last = this.steps[this.steps.length - 1]
    const v = last.view
    if (v.type === 'docs' && !v.docs.some((d) => d.mark === 'drop')) {
      last.note += ` That is the final result: ${plural(items.length, 'document')}.`
      return
    }
    this.step('Result', items.length ? `${plural(items.length, 'document')} returned.` : 'The query runs, but nothing is left to return.', last.range!, this.docs(name, items))
  }

  cut(name: string, items: Item[], from: number, to: number, title: string, range: [number, number]): Item[] {
    const kept = items.slice(from, to === Infinity ? undefined : from + to)
    this.step(title, from ? `The first ${plural(Math.min(from, items.length), 'document')} ${from === 1 ? 'is' : 'are'} skipped.` : `The first ${kept.length} ${kept.length === 1 ? 'is' : 'are'} kept and the rest are dropped.`, range,
      this.docs(name, items.map((i) => ({ ...i, mark: (kept.includes(i) ? 'keep' : 'drop') as Mark }))))
    return kept
  }

  agg(docs: Doc[], stage: Doc): Doc[] {
    return new Aggregator([stage as Any], { collectionResolver: (n: string) => {
      if (!this.db[n]) throw new CodeError(`There is no collection called “${n}” to look in.`)
      return clone(this.db[n])
    } } as Any).run(clone(docs) as Any) as Doc[]
  }
  /** Runs a stage that keeps documents recognisable, so they can be followed on screen. */
  keyed(items: Item[], stage: Doc): Item[] {
    const seen = new Map<string, number>()
    return this.agg(items.map((i) => ({ ...i.doc, __k: i.key })), stage).map((d) => {
      const { __k, ...doc } = d
      const n = seen.get(String(__k)) ?? 0
      seen.set(String(__k), n + 1)
      return { key: n ? `${__k}#${n}` : String(__k), doc }
    })
  }

  aggregate(name: string, call: Call) {
    let items = this.items(name)
    const stages = call.args[0] as Doc[]
    this.step('Collection', `Start with every document in “${name}”: ${items.length}.`, [call.start, call.end], this.docs(name, items))
    stages.forEach((stage, n) => {
      const node = call.argNodes[0].elements[n]
      const range: [number, number] = [node.start, node.end]
      const ops = Object.keys(stage)
      if (ops.length !== 1 || !ops[0].startsWith('$')) throw new CodeError(`Stage ${n + 1} must hold exactly one operator, like { $match: … }.`)
      const op = ops[0]
      const arg = stage[op] as Any
      switch (op) {
        case '$match': {
          const hit = new Set(items.filter((i) => this.test(arg, i.doc)).map((i) => i.key))
          this.step(op, `Each document is checked. ${hit.size} of ${items.length} move on to the next stage.`, range,
            this.docs('pipeline', items.map((i) => ({ ...i, hot: fields(arg), mark: (hit.has(i.key) ? 'keep' : 'drop') as Mark }))))
          items = items.filter((i) => hit.has(i.key))
          return
        }
        case '$limit': items = this.cut('pipeline', items, 0, arg, op, range); return
        case '$skip': items = this.cut('pipeline', items, arg, Infinity, op, range); return
        case '$sort':
          items = this.keyed(items, stage)
          this.step(op, `Documents move into order by ${sortText(arg)}.`, range, this.docs('pipeline', items.map((i) => ({ ...i, hot: Object.keys(arg) }))))
          return
        case '$unwind': {
          const path = String(typeof arg === 'string' ? arg : arg.path).replace(/^\$/, '')
          const was = items.length
          items = this.keyed(items, stage)
          this.step(op, `Each document is copied once per entry in its ${path} array. ${was} became ${items.length}.`, range, this.docs('pipeline', items.map((i) => ({ ...i, hot: [path.split('.')[0]] }))))
          return
        }
        case '$addFields': case '$set': case '$lookup': case '$unset': {
          items = this.keyed(items, stage)
          const hot = op === '$lookup' ? [arg.as] : op === '$unset' ? [] : Object.keys(arg).map((k) => k.split('.')[0])
          const note = op === '$lookup' ? `For each document, rows in “${arg.from}” whose ${arg.foreignField} equals its ${arg.localField} are added as the array “${arg.as}”.`
            : op === '$unset' ? 'The listed fields are removed.' : `${hot.join(', ')} ${hot.length === 1 ? 'is' : 'are'} worked out and added to every document.`
          this.step(op, note.replace('rows in', 'documents in'), range, this.docs('pipeline', items.map((i) => ({ ...i, hot }))))
          return
        }
        case '$project':
          items = items.map((i) => ({ key: i.key, doc: this.agg([i.doc], stage)[0] }))
          this.step(op, 'Each document is reshaped to the listed fields.', range, this.docs('pipeline', items))
          return
        case '$group': {
          if (!arg || !('_id' in arg)) throw new CodeError('$group needs an _id that says what to group by.')
          const groups = this.agg(items.map((i) => ({ ...i.doc, __k: i.key })), { $group: { _id: arg._id, keys: { $push: '$__k' } } })
          const of = new Map<string, number>()
          groups.forEach((g, gi) => (g.keys as string[]).forEach((k) => of.set(k, gi)))
          const by = [...items].sort((x, y) => (of.get(x.key) ?? 0) - (of.get(y.key) ?? 0))
          this.step(`${op}: sort into groups`, arg._id === null ? 'The _id is null, so everything goes into one group.' : `Documents with the same _id value go into the same group. That makes ${plural(groups.length, 'group')}.`, range,
            this.docs('pipeline', by.map((i) => ({ ...i, group: of.get(i.key), hot: refs(arg) }))))
          items = this.agg(items.map((i) => i.doc), stage).map((doc) => ({ key: `g${JSON.stringify(doc._id)}`, doc }))
          this.step(`${op}: combine`, `Each group becomes one document with its totals.`, range, this.docs('pipeline', items.map((i, gi) => ({ ...i, group: gi }))))
          return
        }
        default: {
          let out: Doc[]
          try { out = this.agg(items.map((i) => i.doc), stage) } catch (e) {
            if (e instanceof CodeError) throw e
            throw new CodeError(`This sandbox could not run the ${op} stage. Check its spelling.`)
          }
          items = out.map((doc, i) => ({ key: `s${n}-${i}`, doc }))
          this.step(op, `This stage passes on ${plural(items.length, 'document')}.`, range, this.docs('pipeline', items))
        }
      }
    })
    this.result = items.map((i) => i.doc)
    this.finish(items, 'result')
  }

  insert(name: string, call: Call) {
    const arg = call.args[0]
    const many = call.name === 'insertMany'
    if (many !== Array.isArray(arg) || !arg) throw new CodeError(many ? 'insertMany() needs an array of documents: [ {…}, {…} ]' : 'insertOne() needs a single document: { … }')
    const range: [number, number] = [call.start, call.end]
    this.step('Before', `“${name}” has ${plural(this.db[name].length, 'document')}.`, range, this.docs(name, this.items(name)))
    const fresh = new Set<string>()
    const ids: Value[] = []
    for (const d of (many ? arg : [arg]) as Doc[]) {
      const doc: Doc = { _id: d._id ?? this.newId(), ...d }
      if (this.db[name].some((x) => same(x._id, doc._id))) throw new CodeError(`Duplicate key: a document with _id ${JSON.stringify(doc._id)} already exists.`)
      this.db[name].push(doc)
      fresh.add(this.key(doc, 0))
      ids.push(doc._id)
    }
    this.result = { insertedIds: ids }
    this.step('Insert', `${plural(ids.length, 'document')} added.${(many ? arg : [arg]).some((d: Doc) => d._id === undefined) ? ' MongoDB made an _id for you, because none was given.' : ''}`, range,
      this.docs(name, this.items(name).map((i) => ({ ...i, mark: fresh.has(i.key) ? 'new' as const : undefined }))))
  }

  update(name: string, call: Call) {
    const [filter, change, options] = call.args
    const replace = call.name === 'replaceOne'
    if (!filter || !change) throw new CodeError(`${call.name}() needs two parts: a filter and a change.`)
    if (!replace && !Array.isArray(change) && !Object.keys(change).every((k) => k.startsWith('$')))
      throw new CodeError('The change must use an update operator, like { $set: { price: 10 } }.')
    const [fn, cn] = call.argNodes
    const all = this.items(name)
    let hits = all.filter((i) => this.test(filter, i.doc))
    const total = hits.length
    if (call.name !== 'updateMany') hits = hits.slice(0, 1)
    const hit = new Set(hits.map((h) => h.key))
    this.step('Filter', `The filter matches ${plural(total, 'document')}.${total > 1 && hits.length === 1 ? ` ${call.name} only changes the first one.` : ''}`, [fn.start, fn.end],
      this.docs(name, all.map((i) => ({ ...i, hot: fields(filter), mark: (hit.has(i.key) ? 'keep' : 'idle') as Mark }))))
    const touched = new Map<string, string[]>()
    this.db[name] = all.map((i) => {
      if (!hit.has(i.key)) return i.doc
      const next = this.applyChange(i.doc, change, replace)
      touched.set(i.key, Object.keys(next).filter((k) => !same(next[k], i.doc[k])))
      return next
    })
    let upserted = false
    if (!hits.length && options?.upsert) {
      const base: Doc = { _id: this.newId() }
      for (const [k, v] of Object.entries(filter as Doc)) if (!k.startsWith('$') && (v === null || typeof v !== 'object')) base[k] = v
      const doc = this.applyChange(base, change, replace)
      this.db[name].push(doc)
      touched.set(this.key(doc, 0), Object.keys(doc))
      upserted = true
    }
    const changed = all.filter((i, n) => !same(i.doc, this.db[name][n])).length
    this.result = { matchedCount: hits.length, modifiedCount: changed }
    this.step(replace ? 'Replace' : 'Update', upserted ? 'Nothing matched, so upsert created a new document.' : `${plural(changed, 'document')} changed. Highlighted fields have new values.`, [cn.start, cn.end],
      this.docs(name, this.items(name).map((i) => ({ ...i, hot: touched.get(i.key), mark: touched.has(i.key) ? (upserted ? 'new' : 'changed') as Mark : undefined }))))
  }
  applyChange(doc: Doc, change: Any, replace: boolean): Doc {
    if (replace) return { _id: doc._id, ...change }
    if (Array.isArray(change)) return change.reduce((d: Doc, s: Doc) => this.agg([d], s)[0], doc)
    const next = clone(doc)
    const { $setOnInsert, ...rest } = change
    try { mupdate(next as Any, rest) } catch (e) {
      throw new CodeError(`The update could not be applied: ${e instanceof Error ? e.message : e}`)
    }
    return next
  }

  indexView(name: string, keys: string[], hits?: Set<string>): Step['view'] {
    const items = this.items(name)
    const at = (d: Doc, path: string): Value => path.split('.').reduce<Any>((v, k) => v?.[k], d)
    const sorted = this.keyed(items, { $sort: Object.fromEntries(keys.map((k) => [k, 1])) })
    const ok = (k: string) => !hits || hits.has(k)
    const mark = (k: string): Mark | undefined => (ok(k) ? (hits ? 'keep' : undefined) : 'idle')
    const cols = [...new Set(items.flatMap((i) => Object.keys(i.doc)))].filter((c) => items.some((i) => typeof i.doc[c] !== 'object')).slice(0, 5)
    const pos = new Map(items.map((i, n) => [i.key, n]))
    return {
      type: 'links',
      left: { name: 'index (sorted)', columns: keys, rows: sorted.map((i) => ({ key: `i${i.key}`, cells: keys.map((k) => at(i.doc, k)), mark: mark(i.key) })) },
      right: { name, columns: cols, hotColumns: keys.map((k) => cols.indexOf(k)).filter((i) => i >= 0), rows: items.map((i) => ({ key: i.key, cells: cols.map((c) => i.doc[c]), mark: mark(i.key) })) },
      links: sorted.map((i, n): [number, number] => [n, pos.get(i.key)!]).filter(([n]) => ok(sorted[n].key)),
    }
  }
}

/** Top-level field names used by a filter. */
function fields(filter: Doc): string[] {
  return Object.entries(filter ?? {}).flatMap(([k, v]) =>
    k.startsWith('$') ? (Array.isArray(v) ? v.flatMap((x) => fields(x as Doc)) : k === '$expr' ? refs(v) : []) : [k.split('.')[0]])
}
/** Fields used as "$field" inside an expression. */
function refs(v: Any): string[] {
  if (typeof v === 'string') return v.startsWith('$') ? [v.slice(1).split('.')[0]] : []
  return v && typeof v === 'object' ? Object.values(v).flatMap(refs) : []
}
const sortText = (s: Doc) => Object.entries(s).map(([k, v]) => `${k}, ${v === -1 ? 'high to low' : 'low to high'}`).join(', then ')

export function runMongo(seed: MongoSeed, code: string): Execution {
  const r = new Runner(seed)
  let error: string | undefined
  try {
    const commands = parse(code)
    if (!commands.length) error = 'There is no command to run yet.'
    for (const c of commands) r.run(c)
  } catch (e) {
    error = e instanceof CodeError ? e.message : `MongoDB said: ${e instanceof Error ? e.message : e}`
  }
  return { steps: r.steps, error, outcome: { result: r.result, state: { data: r.db, indexes: r.indexes } as Value } }
}
