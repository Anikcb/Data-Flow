import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import initSqlJs from 'sql.js'
import { createApp } from '../server/app'
import { openStore, type Store } from '../server/db'
import type { Grade } from '../server/grade'
import { findLesson } from '../server/lessons'
import { handle } from '../src/engine/run'

let server: Server, base: string, store: Store
beforeAll(async () => {
  const SQL = await initSqlJs()
  const grade: Grade = async (id, code) => {
    const { course, lesson } = findLesson(id)!
    return (await handle({ SQL }, { track: course.track, seed: course.seed, code, grade: { solution: lesson.solution, check: lesson.check } })).verdict!
  }
  store = openStore(':memory:')
  server = createServer(createApp({ store, grade, site: 'src' })).listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => { server.close(); store.close() })

const PASS = 'test password 1'
function browser() {
  let cookie = ''
  const call = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', cookie, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })
    const set = r.headers.get('set-cookie')
    if (set) cookie = set.split(';')[0]
    return { status: r.status, data: await r.json().catch(() => undefined), set }
  }
  return { call, get cookie() { return cookie }, set cookie(v) { cookie = v } }
}
const join = async (name: string) => { const b = browser(); const r = await b.call('/api/signup', { name, password: PASS }); return { ...b, call: b.call, id: r.data.user.id as number, reply: r } }
const right = { lesson: 'sql/select', code: 'SELECT title, stock FROM books' }

describe('accounts', () => {
  it('signs up, out and in', async () => {
    const b = browser()
    const up = await b.call('/api/signup', { name: 'Asha', password: PASS })
    expect(up.data).toMatchObject({ user: { name: 'Asha', role: 'learner' }, done: [] })
    expect(up.set).toMatch(/HttpOnly; SameSite=Lax/)
    const old = b.cookie
    expect((await b.call('/api/me')).data.user.name).toBe('Asha')
    await b.call('/api/logout', {})
    b.cookie = old
    expect((await b.call('/api/me')).data.user).toBeNull()
    expect((await b.call('/api/login', { name: 'ASHA', password: PASS })).data.user.name).toBe('Asha')
  })
  it('refuses bad sign-ups', async () => {
    const b = browser()
    await b.call('/api/signup', { name: 'taken', password: PASS })
    expect((await b.call('/api/signup', { name: 'Taken', password: PASS })).status).toBe(409)
    for (const bad of [{ name: 'ab', password: PASS }, { name: '<b>x</b>', password: PASS }, { name: 'fine', password: 'short' }, { name: 'longenough', password: 'LongEnough' }, { name: 'fine' }, { name: {}, password: [] }])
      expect((await b.call('/api/signup', bad)).status).toBe(400)
  })
  it('cannot sign up as a teacher', async () => {
    const r = await browser().call('/api/signup', { name: 'sneaky', password: PASS, role: 'teacher' })
    expect(r.data.user.role).toBe('learner')
  })
  it('gives the same answer for a wrong name and a wrong password, and stops guessing', async () => {
    await join('victim')
    const b = browser()
    const wrong = await b.call('/api/login', { name: 'victim', password: 'nope' })
    const unknown = await b.call('/api/login', { name: 'nobody-here', password: 'nope' })
    expect([wrong.status, wrong.data]).toEqual([unknown.status, unknown.data])
    const rest = await Promise.all(Array.from({ length: 12 }, () => b.call('/api/login', { name: 'victim', password: 'nope' })))
    expect(rest.filter((r) => r.status === 429).length).toBe(3)
    expect((await b.call('/api/login', { name: 'victim', password: PASS })).status).toBe(429)
  })
  it('changes the password and signs other devices out', async () => {
    const a = await join('mover')
    const other = browser()
    await other.call('/api/login', { name: 'mover', password: PASS })
    expect((await a.call('/api/password', { password: 'wrong', next: 'another one 2' })).status).toBe(403)
    expect((await a.call('/api/password', { password: PASS, next: 'another one 2' })).status).toBe(200)
    expect((await other.call('/api/me')).data.user).toBeNull()
    expect((await a.call('/api/me')).data.user.name).toBe('mover')
    expect((await other.call('/api/login', { name: 'mover', password: 'another one 2' })).status).toBe(200)
  })
  it('deletes the account with all of its answers', async () => {
    const a = await join('leaver')
    await a.call('/api/submissions', { as: a.id, ...right })
    expect((await a.call('/api/delete-account', { password: 'wrong' })).status).toBe(403)
    expect((await a.call('/api/delete-account', { password: PASS })).status).toBe(200)
    expect((await a.call('/api/me')).data.user).toBeNull()
    expect(store.submissions(a.id)).toEqual([])
  })
})

describe('submissions', () => {
  it('grades on the server, whatever the browser claims', async () => {
    const a = await join('solver')
    const r = await a.call('/api/submissions', { as: a.id, lesson: 'sql/select', code: 'SELECT 1', pass: true, verdict: { pass: true } })
    expect(r.data).toMatchObject({ verdict: { pass: false }, done: [] })
    expect((await a.call('/api/submissions', { as: a.id, ...right })).data).toMatchObject({ verdict: { pass: true }, done: ['sql/select'] })
    const me = (await a.call('/api/me')).data
    expect(me).toMatchObject({ done: ['sql/select'], latest: { 'sql/select': right.code } })
    expect((await a.call('/api/submissions?lesson=sql/select')).data.submissions).toHaveLength(2)
    expect((await a.call('/api/submissions?lesson=sql/where')).data.submissions).toHaveLength(0)
  })
  it('refuses guests, other accounts, unknown lessons and huge answers', async () => {
    const a = await join('checker')
    expect((await browser().call('/api/submissions', { as: a.id, ...right })).status).toBe(401)
    expect((await a.call('/api/submissions', { as: a.id + 1, ...right })).status).toBe(401)
    expect((await a.call('/api/submissions', { as: a.id, lesson: '__proto__', code: 'x' })).status).toBe(400)
    expect((await a.call('/api/submissions', { as: a.id, ...right, code: 'x'.repeat(10_001) })).status).toBe(400)
  })
  it('re-grades answers brought from a browser', async () => {
    const a = await join('importer')
    const r = await a.call('/api/import', { answers: [right, { lesson: 'sql/where', code: 'SELECT 1' }] })
    expect(r.data.done).toEqual(['sql/select'])
  })
})

describe('teacher view', () => {
  it('is only for teachers', async () => {
    const a = await join('pupil')
    await a.call('/api/submissions', { as: a.id, ...right })
    const t = await join('headteacher')
    expect((await t.call('/api/class')).status).toBe(403)
    expect((await t.call(`/api/class?learner=${a.id}`)).status).toBe(403)
    expect((await browser().call('/api/class')).status).toBe(401)
    store.setRole(t.id, 'teacher')
    const list = (await t.call('/api/class')).data
    expect(list.learners.find((l: any) => l.name === 'pupil')).toMatchObject({ solved: 1, submissions: 1 })
    expect(list.learners.some((l: any) => l.name === 'headteacher')).toBe(false)
    expect(JSON.stringify(list)).not.toContain('password')
    expect((await t.call(`/api/class?learner=${a.id}`)).data.submissions[0].code).toBe(right.code)
  })
})

describe('requests', () => {
  it('refuses posts from other websites', async () => {
    const b = browser()
    expect((await b.call('/api/logout', {}, { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    expect((await b.call('/api/logout', {}, { 'Content-Type': 'text/plain' })).status).toBe(403)
  })
  it('refuses broken or oversized bodies', async () => {
    const post = (body: string) => fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })
    expect((await post('{')).status).toBe(400)
    expect((await post('[]')).status).toBe(400)
    expect((await post(JSON.stringify({ name: 'x'.repeat(600_000) }))).status).toBe(413)
  })
  it('serves files only from the site folder', async () => {
    const css = await fetch(`${base}/styles.css`)
    expect(css.status).toBe(200)
    // Read it all: an unread body keeps the connection busy, and the next request would wait for it.
    expect((await css.text()).length).toBe(Number(css.headers.get('content-length')))
    for (const p of ['/%2e%2e/package.json', '/..%2fpackage.json', '/%2e%2e%2fsrc-other', '/%00', '/%', '/ui']) {
      const r = await fetch(base + p)
      expect([r.status, await r.text()], p).toEqual([404, 'Not found'])
    }
  })
})
