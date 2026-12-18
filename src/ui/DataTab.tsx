import { useEffect, useState } from 'react'
import type { Course } from '../content/types'
import { run } from '../engine/client'
import type { MongoSeed } from '../engine/mongo'
import type { RedisKey, Value } from '../engine/types'
import { Docs, GridView, Keys } from './Stage'

type SqlState = Record<string, { columns: string[]; rows: Value[][] }>
type RedisState = Record<string, { type: RedisKey['type']; entries: (string | [string | null, string])[] }>

/** The data every run starts from. */
export function DataTab({ course }: { course: Course }) {
  const [state, setState] = useState<Value>()
  const [pick, setPick] = useState(0)
  const { track, seed } = course
  useEffect(() => {
    let live = true
    // Running nothing returns the untouched starting data.
    if (track !== 'mongo') run({ track, seed, code: '' }).then((r) => live && setState(r.execution.outcome.state))
    return () => { live = false }
  }, [track, seed])

  const waiting = <p className="dataset" role="status">{track === 'postgres' ? 'Starting PostgreSQL. The first time takes a few seconds.' : 'Loading…'}</p>
  if (track === 'redis') {
    if (!state) return waiting
    return <Keys keys={Object.entries(state as unknown as RedisState).map(([name, k]) => ({
      name, type: k.type, entries: k.entries.map((e) => (typeof e === 'string' ? { value: e } : { label: e[0] ?? undefined, value: e[1] })),
    }))} />
  }
  const source = track === 'mongo' ? (seed as MongoSeed) : (state as unknown as SqlState | undefined)
  if (!source) return waiting
  const names = Object.keys(source)
  const name = names[pick]
  return (
    <div>
      <div className="picker" role="group" aria-label={track === 'mongo' ? 'Collections' : 'Tables'}>
        {names.map((n, i) => <button type="button" key={n} aria-pressed={i === pick} onClick={() => setPick(i)}>{n}</button>)}
      </div>
      {track === 'mongo'
        ? <Docs name={name} docs={(seed as MongoSeed)[name].map((doc, i) => ({ key: `${name}${i}`, doc }))} />
        : <GridView grid={{ name, columns: (source as SqlState)[name].columns, rows: (source as SqlState)[name].rows.map((cells, i) => ({ key: String(i), cells })) }} />}
    </div>
  )
}
