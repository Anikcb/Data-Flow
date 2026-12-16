// Runs the site with live reload, and the account server beside it. Usage: npm run dev -- --port 5173
import { spawn } from 'node:child_process'
import { build, createServer } from 'vite'

const at = process.argv.indexOf('--port')
const port = at > 0 ? Number(process.argv[at + 1]) : 5173
const apiPort = port + 1
let api

const stopApi = () => new Promise((done) => {
  if (!api || api.exitCode !== null) return done()
  api.once('exit', done)
  api.kill()
})
async function startApi() {
  await stopApi()
  api = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist-server/index.js'], { stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, PORT: String(apiPort) } })
}

const watcher = await build({ configFile: 'vite.server.config.ts', logLevel: 'error', build: { watch: {} } })
let ready
const first = new Promise((r) => { ready = r })
watcher.on('event', async (e) => {
  if (e.code === 'ERROR') console.error(e.error)
  if (e.code === 'END') { await startApi(); ready() }
})
await first
const site = await createServer({ server: { port, strictPort: true, proxy: { '/api': `http://127.0.0.1:${apiPort}` } } })
await site.listen()
site.printUrls()

const stop = async () => { await Promise.all([stopApi(), watcher.close(), site.close()]); process.exit(0) }
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
