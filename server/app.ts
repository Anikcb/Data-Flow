import { createReadStream, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { checkPassword, hashPassword, hashToken, Limiter, newToken } from './auth'
import type { Store, User } from './db'
import type { Grade } from './grade'
import { findLesson, lessonCount } from './lessons'

const SESSION_DAYS = 30
const MAX_CODE = 10_000
const MAX_BODY = 512 * 1024
const MINUTE = 60_000

class Refused extends Error { constructor(public status: number, message: string) { super(message) } }

export interface Options { store: Store; grade: Grade; /** Folder with the built site. */ site?: string; /** Send cookies over HTTPS only. */ secure?: boolean; /** The server sits behind a proxy that adds X-Forwarded-For. */ proxied?: boolean }

export function createApp({ store, grade, site, secure, proxied }: Options) {
  // Only the last address was added by our own proxy; a visitor can make up the rest.
  const address = (req: IncomingMessage) => (proxied && String(req.headers['x-forwarded-for'] ?? '').split(',').pop()!.trim()) || req.socket.remoteAddress || ''
  const COOKIE = secure ? '__Host-session' : 'session'
  const wrongGuesses = new Limiter(10, 15 * MINUTE)
  // Generous, because a whole classroom can share one address.
  const wrongFrom = new Limiter(100, 15 * MINUTE)
  const signups = new Limiter(200, 60 * MINUTE)
  const grading = new Map<number, number>()

  const tokenOf = (req: IncomingMessage) =>
    req.headers.cookie?.split(';').map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1)
  const userOf = (req: IncomingMessage) => { const t = tokenOf(req); return t ? store.sessionUser(hashToken(t)) : undefined }
  const need = (req: IncomingMessage): User => {
    const u = userOf(req)
    if (!u) throw new Refused(401, 'Please sign in again.')
    return u
  }
  const cookie = (value: string, age: number) => `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? '; Secure' : ''}`
  const signIn = (res: ServerResponse, user: User) => {
    const token = newToken()
    const age = SESSION_DAYS * 24 * 3600
    store.addSession(hashToken(token), user.id, Date.now() + age * 1000)
    res.setHeader('Set-Cookie', cookie(token, age))
    return account(user)
  }
  const account = (u: User) => ({
    user: { id: u.id, name: u.name, role: u.role },
    done: store.solved(u.id),
    latest: Object.fromEntries(store.latest(u.id).map((s) => [s.lesson, s.code])),
  })

  /** Confirms a password, and slows down anyone guessing. */
  const confirm = async (req: IncomingMessage, name: string, password: unknown, user = store.userByName(name)) => {
    const ip = address(req)
    const key = `${ip} ${user?.id ?? name.toLowerCase()}`
    if (wrongGuesses.full(key) || wrongFrom.full(ip)) throw new Refused(429, 'Too many wrong passwords. Wait 15 minutes and try again.')
    // Counted before the slow check, so many guesses at once cannot slip through.
    wrongGuesses.add(key)
    if (!(await checkPassword(text(password, 200), user?.password))) { wrongFrom.add(ip); return undefined }
    wrongGuesses.clear(key)
    return user
  }

  const submit = async (user: User, lesson: unknown, code: unknown) => {
    const found = findLesson(lesson)
    if (!found) throw new Refused(400, 'There is no such lesson.')
    const answer = text(code, MAX_CODE, `Answers can be up to ${MAX_CODE} characters long.`)
    const verdict = await grade(lesson as string, answer)
    if (!store.exists(user.id)) throw new Refused(401, 'Please sign in again.')
    store.addSubmission(user.id, lesson as string, answer, verdict)
    return verdict
  }
  /** At most two grading requests at once per person. */
  const taking = async <T>(user: User, work: () => Promise<T>) => {
    const n = grading.get(user.id) ?? 0
    if (n >= 2) throw new Refused(429, 'Your last answers are still being checked. Try again in a moment.')
    grading.set(user.id, n + 1)
    try { return await work() } finally {
      const left = grading.get(user.id)! - 1
      if (left) grading.set(user.id, left); else grading.delete(user.id)
    }
  }

  type Route = (req: IncomingMessage, res: ServerResponse, body: Record<string, unknown>, url: URL) => unknown
  const routes: Record<string, Route> = {
    'GET /api/me': (req) => { const u = userOf(req); return u ? account(u) : { user: null } },
    'POST /api/signup': async (req, res, b) => {
      const name = text(b.name, 100).normalize('NFKC').trim()
      if (!/^[\p{L}\p{N}][\p{L}\p{M}\p{N}._-]{2,23}$/u.test(name)) throw new Refused(400, 'Choose a name of 3 to 24 letters or digits. Dots, dashes and underscores are fine after the first character.')
      const password = newPassword(b.password, name)
      const ip = address(req)
      if (signups.full(ip)) throw new Refused(429, 'Too many new accounts from this network. Try again later.')
      signups.add(ip)
      const user = store.addUser(name, await hashPassword(password))
      if (!user) throw new Refused(409, 'That name is taken. Choose another one.')
      return signIn(res, user)
    },
    'POST /api/login': async (req, res, b) => {
      const user = await confirm(req, text(b.name, 100).trim(), b.password)
      if (!user) throw new Refused(401, 'The name or the password is wrong.')
      return signIn(res, user)
    },
    'POST /api/logout': (req, res) => {
      const t = tokenOf(req)
      if (t) store.endSession(hashToken(t))
      res.setHeader('Set-Cookie', cookie('', 0))
      return {}
    },
    'POST /api/password': async (req, res, b) => {
      const user = need(req)
      const next = newPassword(b.next, user.name)
      if (!(await confirm(req, user.name, b.password, user))) throw new Refused(403, 'Your current password is wrong.')
      store.setPassword(user.id, await hashPassword(next))
      store.endSessions(user.id)
      return signIn(res, user)
    },
    'POST /api/delete-account': async (req, res, b) => {
      const user = need(req)
      if (!(await confirm(req, user.name, b.password, user))) throw new Refused(403, 'Your password is wrong.')
      store.deleteUser(user.id)
      res.setHeader('Set-Cookie', cookie('', 0))
      return {}
    },
    'GET /api/submissions': (req, _res, _b, url) => ({ submissions: store.submissions(need(req).id, url.searchParams.get('lesson') ?? undefined) }),
    'POST /api/submissions': async (req, _res, b) => {
      const user = need(req)
      // Another tab may have signed in as someone else since this page loaded.
      if (b.as !== user.id) throw new Refused(401, 'You signed in with a different account. Reload the page.')
      const verdict = await taking(user, () => submit(user, b.lesson, b.code))
      return { verdict, done: store.solved(user.id) }
    },
    'POST /api/import': async (req, _res, b) => {
      const user = need(req)
      if (!Array.isArray(b.answers) || b.answers.length > lessonCount) throw new Refused(400, 'These answers could not be read.')
      const answers = b.answers as { lesson?: unknown; code?: unknown }[]
      await taking(user, async () => {
        for (const a of answers) if (!store.solved(user.id).includes(a?.lesson as string)) await submit(user, a?.lesson, a?.code)
      })
      return account(user)
    },
    'GET /api/class': (req, _res, _b, url) => {
      if (need(req).role !== 'teacher') throw new Refused(403, 'Only teachers can see this page.')
      const id = url.searchParams.get('learner')
      if (id === null) return { learners: store.learners(), lessons: lessonCount }
      if (!store.isLearner(Number(id))) throw new Refused(404, 'There is no such learner.')
      return { submissions: store.submissions(Number(id)) }
    },
  }

  return async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'same-origin')
    if (!url.pathname.startsWith('/api/')) return sendFile(req, res, url.pathname, site)
    const reply = (status: number, data: unknown) => {
      if (res.destroyed) return
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(data))
    }
    try {
      const key = `${req.method} ${url.pathname}`
      const route = Object.hasOwn(routes, key) ? routes[key] : undefined
      if (!route) throw new Refused(404, 'Not found.')
      let body = {}
      if (req.method === 'POST') {
        // Other websites cannot send JSON here without the browser asking first, and the browser says where a request came from.
        const from = req.headers['sec-fetch-site']
        if ((from && from !== 'same-origin') || !/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw new Refused(403, 'This request came from another site.')
        body = await readJson(req)
      }
      reply(200, await route(req, res, body, url))
    } catch (e) {
      // Part of the request was never read, so this connection cannot carry another one.
      if (!req.complete) res.setHeader('Connection', 'close')
      if (e instanceof Refused) return reply(e.status, { error: e.message })
      console.error(e)
      reply(500, { error: 'Something went wrong on the server. Try again.' })
    }
  }
}

function text(v: unknown, max: number, tooLong = 'That is too long.'): string {
  if (typeof v !== 'string') throw new Refused(400, 'Something is missing from the form.')
  if (v.length > max) throw new Refused(400, tooLong)
  return v
}
function newPassword(v: unknown, name: string): string {
  const p = text(v, 200, 'Passwords can be up to 200 characters long.')
  if (p.length < 8) throw new Refused(400, 'Use at least 8 characters for the password.')
  if (p.toLowerCase() === name.toLowerCase()) throw new Refused(400, 'The password cannot be the same as the name.')
  return p
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const c of req) {
    size += (c as Buffer).length
    if (size > MAX_BODY) throw new Refused(413, 'That is too large.')
    chunks.push(c as Buffer)
  }
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (v && typeof v === 'object' && !Array.isArray(v)) return v
  } catch { /* reported below */ }
  throw new Refused(400, 'The request could not be read.')
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.woff': 'font/woff', '.svg': 'image/svg+xml',
}
// Styles need 'unsafe-inline' because the code editor adds its own; SQLite needs 'wasm-unsafe-eval'.
const POLICY = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"

/** Compressed copies of the built files, made once each. Their names change with their content, so they never go stale. */
const packed = new Map<string, Promise<Buffer>>()
function pack(file: string) {
  let p = packed.get(file)
  if (!p) {
    p = readFile(file).then((b) => promisify(gzip)(b))
    packed.set(file, p)
    p.catch(() => packed.delete(file))
  }
  return p
}

async function sendFile(req: IncomingMessage, res: ServerResponse, path: string, site?: string) {
  const missing = () => { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found') }
  if (!site || (req.method !== 'GET' && req.method !== 'HEAD')) return missing()
  let file: string
  try { file = resolve(join(site, decodeURIComponent(path === '/' ? '/index.html' : path))) } catch { return missing() }
  if (!file.startsWith(resolve(site) + sep) || file.includes('\0')) return missing()
  const info = statSync(file, { throwIfNoEntry: false })
  if (!info?.isFile()) return missing()
  const built = path.startsWith('/assets/')
  const zip = built && !/\.woff2?$/.test(file) && /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? '')) ? await pack(file).catch(() => undefined) : undefined
  res.writeHead(200, {
    'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Content-Length': zip?.length ?? info.size, 'Content-Security-Policy': POLICY,
    ...(built && { Vary: 'Accept-Encoding' }), ...(zip && { 'Content-Encoding': 'gzip' }),
    'Cache-Control': built ? 'public, max-age=31536000, immutable' : 'no-cache',
  })
  if (req.method === 'HEAD') return void res.end()
  if (zip) return void res.end(zip)
  createReadStream(file).on('error', () => res.destroy()).pipe(res)
}
