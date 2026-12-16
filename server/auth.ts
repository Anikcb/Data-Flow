import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

const COST = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }
const derive = (password: string, salt: Buffer) => new Promise<Buffer>((ok, no) =>
  scrypt(password.normalize('NFKC'), salt, 32, COST, (e, key) => (e ? no(e) : ok(key))))

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  return `${salt.toString('base64')}.${(await derive(password, salt)).toString('base64')}`
}
/** Does the same amount of work for an unknown user, so timing does not reveal which names exist. */
export async function checkPassword(password: string, stored: string | undefined): Promise<boolean> {
  const [salt, key] = (stored ?? `${Buffer.alloc(16).toString('base64')}.${Buffer.alloc(32).toString('base64')}`).split('.').map((p) => Buffer.from(p, 'base64'))
  return timingSafeEqual(await derive(password, salt), key) && stored !== undefined
}

export const newToken = () => randomBytes(32).toString('base64url')
/** Only this hash is stored, so a leaked database cannot be used to sign in. */
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

/** Counts events per key and says when there were too many in the time window. */
export class Limiter {
  private hits = new Map<string, number[]>()
  constructor(private max: number, private window: number) {}
  private recent(key: string) {
    const since = Date.now() - this.window
    const list = (this.hits.get(key) ?? []).filter((t) => t > since)
    if (list.length) this.hits.set(key, list); else this.hits.delete(key)
    return list
  }
  full(key: string) { return this.recent(key).length >= this.max }
  add(key: string) {
    this.hits.set(key, [...this.recent(key), Date.now()])
    if (this.hits.size > 10_000) for (const k of [...this.hits.keys()]) this.recent(k)
  }
  clear(key: string) { this.hits.delete(key) }
}
