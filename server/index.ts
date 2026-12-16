import { createServer } from 'node:http'
import { join } from 'node:path'
import { createApp } from './app'
import { openStore } from './db'
import { createGrader } from './grade'

const store = openStore()
const port = Number(process.env.PORT ?? 3000)
// Only this computer can connect unless HOST says otherwise.
const host = process.env.HOST ?? '127.0.0.1'
const server = createServer(createApp({ store, grade: createGrader(), site: join(import.meta.dirname, '../dist'), secure: process.env.HTTPS === '1', proxied: process.env.BEHIND_PROXY === '1' }))
server.listen(port, host, () => console.log(`Greenbar is running at http://${host === '127.0.0.1' ? 'localhost' : host}:${port}`))

const stop = () => { server.close(() => { store.close(); process.exit(0) }); server.closeIdleConnections(); setTimeout(() => process.exit(0), 5000).unref() }
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
