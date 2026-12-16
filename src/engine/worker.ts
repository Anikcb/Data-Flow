import initSqlJs from 'sql.js'
import wasm from 'sql.js/dist/sql-wasm.wasm?url'
import { handle, type RunRequest } from './run'

let sql: ReturnType<typeof initSqlJs> | undefined

self.onmessage = async (e: MessageEvent<RunRequest>) => {
  try {
    const SQL = e.data.track === 'sql' ? await (sql ??= initSqlJs({ locateFile: () => wasm })) : undefined
    self.postMessage({ started: true })
    self.postMessage({ reply: handle(SQL, e.data) })
  } catch (err) {
    self.postMessage({ failed: err instanceof Error ? err.message : String(err) })
  }
}
