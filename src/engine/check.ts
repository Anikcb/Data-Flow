import type { Check, Outcome, Value, Verdict } from './types'

/** Stable text for a value: key order does not matter and tiny rounding differences are ignored. */
export function canon(v: Value): string {
  if (typeof v === 'number') return String(Math.round(v * 1e6) / 1e6)
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${k}:${canon(v[k])}`).join(',')}}`
  return JSON.stringify(v) ?? 'undefined'
}

function compareResult(got: Outcome, want: Outcome, ordered: boolean): string | undefined {
  const g = got.result, w = want.result
  if (!Array.isArray(g) || !Array.isArray(w)) return canon(g) === canon(w) ? undefined : `The result should be ${short(w)}, but yours is ${short(g)}.`
  if (want.columns && got.columns && got.columns.length !== want.columns.length)
    return `The answer has ${want.columns.length} column${want.columns.length === 1 ? '' : 's'} (${want.columns.join(', ')}), but yours has ${got.columns.length}.`
  const gs = g.map(canon), ws = w.map(canon)
  const sorted = (a: string[]) => [...a].sort().join('\n')
  if (sorted(gs) !== sorted(ws)) {
    if (g.length !== w.length) return `Expected ${w.length} in the result, but yours has ${g.length}.`
    const bad = gs.findIndex((x) => !ws.includes(x))
    if (bad < 0) return 'Some entries repeat a different number of times than expected.'
    if (want.columns && sorted(g.map((r) => canon([...(r as Value[])].map(canon).sort()))) === sorted(w.map((r) => canon([...(r as Value[])].map(canon).sort()))))
      return `The values are right, but the columns should be in this order: ${want.columns.join(', ')}.`
    return `The number of results is right, but ${short(g[bad])} is not one of the expected ones.`
  }
  if (ordered && gs.join('\n') !== ws.join('\n')) return 'You found the right entries, but they are in the wrong order.'
  return undefined
}
const short = (v: Value) => { const s = JSON.stringify(v) ?? 'nothing'; return s.length > 90 ? `${s.slice(0, 90)}…` : s }

function compareState(got: Value, want: Value): string | undefined {
  const g = sortRows(got), w = sortRows(want)
  if (canon(g) === canon(w)) return undefined
  const a = (g ?? {}) as Record<string, Value>, b = (w ?? {}) as Record<string, Value>
  const inner = (o: Record<string, Value>) => ('data' in o && 'indexes' in o ? { ...(o.data as Record<string, Value>), '(indexes)': o.indexes } : o)
  const ga = inner(a) as Record<string, Value>, wb = inner(b) as Record<string, Value>
  for (const k of Object.keys(wb)) if (!(k in ga)) return `“${k}” should exist after your code runs, but it does not.`
  for (const k of Object.keys(ga)) if (!(k in wb)) return `“${k}” should not exist after your code runs.`
  const k = Object.keys(wb).find((x) => canon(ga[x]) !== canon(wb[x]))
  return k === '(indexes)' ? 'The index is missing, or it covers the wrong field.' : `“${k}” does not hold the expected data after your code runs. Compare it with the task.`
}
/** Table rows have no promised order, so compare them sorted. */
function sortRows(v: Value): Value {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v
  return Object.fromEntries(Object.entries(v).map(([k, x]) => {
    if (x && typeof x === 'object' && !Array.isArray(x) && Array.isArray(x.rows)) return [k, { ...x, rows: [...x.rows].sort((p, q) => (canon(p) < canon(q) ? -1 : 1)) }]
    return [k, x]
  }))
}

export function judge(code: string, check: Check, got: Outcome, want: Outcome): Verdict {
  const problems: string[] = []
  if (check.compare !== 'state') { const p = compareResult(got, want, !!check.ordered); if (p) problems.push(p) }
  if (!problems.length && check.compare !== 'result') { const p = compareState(got.state, want.state); if (p) problems.push(p) }
  if (problems.length) return { pass: false, message: 'Not quite yet', detail: problems[0] }
  const plain = code.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|\/\/[^\n]*|^\s*#[^\n]*/gm, '')
  const missing = check.uses?.find((u) => !new RegExp(u.pattern, 'i').test(plain))
  if (missing) return { pass: false, message: 'Right result, different route', detail: missing.message }
  return { pass: true, message: 'Correct' }
}
