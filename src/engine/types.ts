export type Track = 'sql' | 'postgres' | 'mongo' | 'redis'
export type Value = string | number | boolean | null | undefined | Value[] | { [k: string]: Value }

/** How an item looks at this step. `keep`/`drop` animate as a verdict, one row after another. */
export type Mark = 'keep' | 'drop' | 'new' | 'changed' | 'idle'

export interface GridRow {
  key: string
  cells: Value[]
  mark?: Mark
  /** Index of the group this row belongs to, for colour banding. */
  group?: number
  /** Cell indexes to highlight in this row. */
  hot?: number[]
  /** Short text shown at the end of the row, e.g. "duplicate". */
  tag?: string
}
export interface Grid {
  name: string
  columns: string[]
  rows: GridRow[]
  /** Column indexes used by the current clause. */
  hotColumns?: number[]
  /** Rows left out of the picture because there are too many to draw. */
  hidden?: number
}
export interface DocItem {
  key: string
  doc: Value
  mark?: Mark
  group?: number
  /** Top-level fields to highlight. */
  hot?: string[]
  tag?: string
}
export interface RedisKey {
  name: string
  type: 'string' | 'list' | 'hash' | 'set' | 'zset'
  /** string: one entry. list/set: value only. hash/zset: label + value. */
  entries: { label?: string; value: string; fresh?: boolean }[]
  ttl?: number
  mark?: Mark
}

export type View =
  | { type: 'grid'; grid: Grid }
  | { type: 'links'; left: Grid; right: Grid; links: [number, number][] }
  | { type: 'docs'; name: string; docs: DocItem[]; hidden?: number }
  | { type: 'keys'; keys: RedisKey[]; reply: string }
  | { type: 'value'; label: string; value: string }

export interface Step {
  title: string
  note: string
  /** The part of the submitted code this step runs. */
  range?: [number, number]
  view: View
}

/** Plain data used to compare a submission with the reference solution. */
export interface Outcome {
  /** Rows, documents or a reply from the last statement that returns something. */
  result: Value
  columns?: string[]
  /** Everything stored after the code ran. */
  state: Value
}
export interface Execution {
  steps: Step[]
  outcome: Outcome
  error?: string
}

export interface Check {
  compare: 'result' | 'state' | 'both'
  /** The order of the rows matters. */
  ordered?: boolean
  /** Concepts the answer has to use, with the message shown when it is missing. */
  uses?: { pattern: string; message: string }[]
  /** Run after the submission, to prove that structure such as a new table works. */
  probe?: string
}
export interface Verdict {
  pass: boolean
  message: string
  detail?: string
}
export interface RunReply {
  execution: Execution
  verdict?: Verdict
}
