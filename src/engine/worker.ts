import initSqlJs from 'sql.js'
import wasm from 'sql.js/dist/sql-wasm.wasm?url'
import { pgOptions } from './pg'
import { handle, type Engines, type RunRequest } from './run'

const engines: Engines = {}
/** Loads a database the first time it is needed. PostgreSQL is large, so nobody downloads it for another course. */
async function load(track: string) {
  if (track === 'sql') engines.SQL ??= await initSqlJs({ locateFile: () => wasm })
  if (track === 'postgres') engines.pg ??= await (await import('@electric-sql/pglite')).PGlite.create(pgOptions)
}

self.onmessage = async (e: MessageEvent<RunRequest>) => {
  try {
    await load(e.data.track)
    self.postMessage({ started: true })
    self.postMessage({ reply: await handle(engines, e.data) })
  } catch (err) {
    self.postMessage({ failed: err instanceof Error ? err.message : String(err) })
  }
}
