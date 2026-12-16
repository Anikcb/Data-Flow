import { useSyncExternalStore } from 'react'

/** `done` keeps the code that solved each lesson, so it can be added to an account later. */
interface Saved { done: Record<string, string | true>; code: Record<string, string>; last?: string }
export interface Account { id: number; name: string; role: 'learner' | 'teacher' }
export interface AccountReply { user: Account | null; done?: string[]; latest?: Record<string, string> }
interface Session { user: Account | null; /** False when the site runs without its server. */ available: boolean; latest: Record<string, string> }

const GUEST = 'greenbar'
const listeners = new Set<() => void>()
const tell = () => listeners.forEach((l) => l())
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }

function load(key: string): Saved {
  try {
    const s = JSON.parse(localStorage.getItem(key) ?? '{}')
    return { done: s.done ?? {}, code: s.code ?? {}, last: s.last }
  } catch { return { done: {}, code: {} } }
}

let session: Session = { user: null, available: false, latest: {} }
// Each account has its own drafts on this device, apart from those of a guest.
const key = () => (session.user ? `${GUEST}:${session.user.id}` : GUEST)
let state = load(GUEST)

export function save(change: (s: Saved) => Saved) {
  state = change(state)
  // Private windows can refuse storage. Progress then lasts until the page closes.
  try { localStorage.setItem(key(), JSON.stringify(state)) } catch { /* keep going */ }
  tell()
}
export const useSaved = () => useSyncExternalStore(subscribe, () => state)
export const savedNow = () => state
export const userNow = () => session.user
export const useSession = () => useSyncExternalStore(subscribe, () => session)
/** Solved lessons and their code, from before signing in. */
export const guestAnswers = () => {
  const guest = load(GUEST)
  return Object.entries(guest.done).map(([lesson, v]) => ({ lesson, code: typeof v === 'string' ? v : guest.code[lesson] ?? '' })).filter((a) => a.code)
}

/** Switches to the account the server reported. The server decides what is solved. */
export function enter(reply: AccountReply) {
  session = { user: reply.user, available: true, latest: reply.latest ?? {} }
  state = load(key())
  if (reply.user) return setDone(reply.done ?? [])
  tell()
}
export const setDone = (done: string[]) => save((s) => ({ ...s, done: Object.fromEntries(done.map((d) => [d, true as const])) }))
export function forgetDevice() {
  try { localStorage.removeItem(key()) } catch { /* nothing stored */ }
}

export class ApiError extends Error { constructor(public status: number, message: string) { super(message) } }
/** Sends JSON when there is a body; reads otherwise. */
export async function api<T>(path: string, body?: unknown): Promise<T> {
  let res: Response
  try {
    res = await fetch(`/api/${path}`, body === undefined ? { signal: AbortSignal.timeout(8000) } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  } catch { throw new ApiError(0, 'The server cannot be reached. Check your connection and try again.') }
  const data = await res.json().catch(() => undefined)
  if (!res.ok || !data) throw new ApiError(res.status, data?.error ?? 'The server cannot be reached. Try again in a moment.')
  return data
}
/** Asks who is signed in. Without a server the site still works, just without accounts. */
export const refresh = () => api<AccountReply>('me').then(enter, () => {})

const onHash = (l: () => void) => { window.addEventListener('hashchange', l); return () => window.removeEventListener('hashchange', l) }
export const useRoute = () => useSyncExternalStore(onHash, () => location.hash).replace(/^#\/?/, '').split('/')
