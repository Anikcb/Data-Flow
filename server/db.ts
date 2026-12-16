import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export interface User { id: number; name: string; role: 'learner' | 'teacher'; password: string }
export interface Submission { id: number; lesson: string; code: string; pass: number; message: string; detail: string | null; at: number }

/** Names that differ only in case or Unicode form are the same account. */
export const nameKey = (name: string) => name.normalize('NFKC').toLowerCase()

export function openStore(file = join(process.env.DATA_DIR ?? 'data', 'greenbar.db')) {
  if (file !== ':memory:') mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(file)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
      password TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'learner', created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
    CREATE TABLE IF NOT EXISTS submissions (
      id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      lesson TEXT NOT NULL, code TEXT NOT NULL, pass INTEGER NOT NULL, message TEXT NOT NULL, detail TEXT, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS submissions_user ON submissions(user_id, lesson, id);
  `)
  const one = <T>(sql: string, ...a: (string | number | null)[]) => db.prepare(sql).get(...a) as T | undefined
  const all = <T>(sql: string, ...a: (string | number | null)[]) => db.prepare(sql).all(...a) as T[]
  const run = (sql: string, ...a: (string | number | null)[]) => db.prepare(sql).run(...a)

  return {
    close: () => db.close(),
    userByName: (name: string) => one<User>('SELECT * FROM users WHERE name_key = ?', nameKey(name)),
    /** Returns undefined when the name is taken. */
    addUser(name: string, password: string): User | undefined {
      const r = run('INSERT INTO users (name, name_key, password, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', name, nameKey(name), password, Date.now())
      return r.changes ? one<User>('SELECT * FROM users WHERE id = ?', Number(r.lastInsertRowid)) : undefined
    },
    setPassword: (id: number, password: string) => run('UPDATE users SET password = ? WHERE id = ?', password, id),
    setRole: (id: number, role: User['role']) => run('UPDATE users SET role = ? WHERE id = ?', role, id),
    exists: (id: number) => !!one('SELECT 1 FROM users WHERE id = ?', id),
    deleteUser: (id: number) => run('DELETE FROM users WHERE id = ?', id),

    addSession(hash: string, user: number, expires: number) {
      run('DELETE FROM sessions WHERE expires_at < ?', Date.now())
      run('INSERT INTO sessions VALUES (?, ?, ?)', hash, user, expires)
    },
    sessionUser: (hash: string) => one<User>('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?', hash, Date.now()),
    endSession: (hash: string) => run('DELETE FROM sessions WHERE token_hash = ?', hash),
    endSessions: (user: number) => run('DELETE FROM sessions WHERE user_id = ?', user),

    addSubmission: (user: number, lesson: string, code: string, v: { pass: boolean; message: string; detail?: string }) =>
      run('INSERT INTO submissions (user_id, lesson, code, pass, message, detail, at) VALUES (?, ?, ?, ?, ?, ?, ?)', user, lesson, code, v.pass ? 1 : 0, v.message, v.detail ?? null, Date.now()),
    solved: (user: number) => all<{ lesson: string }>('SELECT DISTINCT lesson FROM submissions WHERE user_id = ? AND pass = 1', user).map((r) => r.lesson),
    latest: (user: number) => all<{ lesson: string; code: string }>('SELECT lesson, code FROM submissions WHERE id IN (SELECT MAX(id) FROM submissions WHERE user_id = ? GROUP BY lesson)', user),
    submissions: (user: number, lesson?: string) =>
      all<Submission>(`SELECT id, lesson, code, pass, message, detail, at FROM submissions WHERE user_id = ? AND (? IS NULL OR lesson = ?) ORDER BY id DESC LIMIT 100`, user, lesson ?? null, lesson ?? null),
    learners: () => all<{ id: number; name: string; solved: number; submissions: number; last: number | null }>(`
      SELECT u.id, u.name, COUNT(DISTINCT CASE WHEN s.pass THEN s.lesson END) AS solved, COUNT(s.id) AS submissions, MAX(s.at) AS last
      FROM users u LEFT JOIN submissions s ON s.user_id = u.id WHERE u.role = 'learner' GROUP BY u.id ORDER BY last DESC, u.name_key`),
    isLearner: (id: number) => !!one("SELECT 1 FROM users WHERE id = ? AND role = 'learner'", id),
  }
}
export type Store = ReturnType<typeof openStore>
