import { useState, type FormEvent, type ReactNode } from 'react'
import { api, enter, forgetDevice, guestAnswers, useSession, type AccountReply } from './store'

/** A form that sends its fields and shows what went wrong. */
function Form({ label, children, danger, send }: { label: string; children: ReactNode; danger?: boolean; send: (f: Record<string, string>) => Promise<unknown> }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const form = e.currentTarget
    setBusy(true)
    setError('')
    try { await send(Object.fromEntries(new FormData(form)) as Record<string, string>); form.reset() } catch (err) { setError((err as Error).message) }
    setBusy(false)
  }
  return (
    <form onSubmit={submit}>
      {children}
      {error && <p className="problem" role="alert">{error}</p>}
      <button className={danger ? 'button danger' : 'button primary'} disabled={busy}>{busy ? 'One moment…' : label}</button>
    </form>
  )
}
const Password = ({ name, label, fresh, hint }: { name: string; label: string; fresh?: boolean; hint?: string }) => (
  <label>{label}<input type="password" name={name} required maxLength={200} minLength={fresh ? 8 : undefined} autoComplete={fresh ? 'new-password' : 'current-password'} />{hint && <small>{hint}</small>}</label>
)

export function AccountPage() {
  const { user, available } = useSession()
  if (!available) return <main className="page"><h1>Accounts are not available</h1><p>The account server cannot be reached. Lessons still work, and your progress is kept in this browser.</p></main>
  return user ? <Settings key={user.id} /> : <SignIn />
}

function SignIn() {
  const [creating, setCreating] = useState(true)
  const answers = guestAnswers()
  return (
    <main className="page narrow">
      <h1>{creating ? 'Create an account' : 'Sign in'}</h1>
      <p>{creating ? 'Your progress and answers will be saved, so you can carry on from any device.' : 'Welcome back. Your progress is waiting.'}</p>
      <Form key={String(creating)} label={creating ? 'Create account' : 'Sign in'} send={async (f) => {
        let reply = await api<AccountReply>(creating ? 'signup' : 'login', { name: f.name, password: f.password })
        // The account works even if copying the old answers fails.
        if (f.keep) reply = await api<AccountReply>('import', { answers }).catch(() => reply)
        enter(reply)
        location.hash = '/'
      }}>
        <label>Name<input name="name" required minLength={creating ? 3 : undefined} maxLength={24} autoComplete="username" autoCapitalize="none" spellCheck={false} />
          {creating && <small>You sign in with this. It does not have to be your real name.</small>}</label>
        <Password name="password" label="Password" fresh={creating} hint={creating ? 'At least 8 characters. There is no email reset, so store it somewhere safe.' : undefined} />
        {answers.length > 0 && <label className="check"><input type="checkbox" name="keep" value="1" defaultChecked={creating} />Add the {answers.length === 1 ? 'lesson' : `${answers.length} lessons`} solved in this browser to my account</label>}
        {creating && <p className="small">Teachers on this site can see your name and the answers you submit.</p>}
      </Form>
      <p>{creating ? 'Already have an account?' : 'New here?'} <button type="button" className="link" onClick={() => setCreating(!creating)}>{creating ? 'Sign in' : 'Create an account'}</button></p>
    </main>
  )
}

function Settings() {
  const { user } = useSession()
  const [note, setNote] = useState('')
  const leave = () => { enter({ user: null }); location.hash = '/' }
  return (
    <main className="page narrow">
      <h1>{user!.name}</h1>
      <p>{user!.role === 'teacher' ? <>You are a teacher here. <a href="#/class">See your learners</a></> : 'Your progress and answers are saved to this account.'}</p>
      <Form label="Sign out" send={async () => { await api('logout', {}); leave() }}>{null}</Form>
      <h2>Change your password</h2>
      <Form label="Change password" send={async (f) => {
        setNote('')
        enter(await api<AccountReply>('password', { password: f.password, next: f.next }))
        setNote('Your password is changed. Other devices are signed out.')
      }}>
        <input type="text" name="username" value={user!.name} autoComplete="username" readOnly hidden />
        <Password name="password" label="Current password" />
        <Password name="next" label="New password" fresh hint="At least 8 characters." />
      </Form>
      <p role="status">{note}</p>
      <h2>Delete your account</h2>
      <p>This removes your account, progress and every saved answer. It cannot be undone.</p>
      <Form label="Delete my account" danger send={async (f) => { await api('delete-account', { password: f.password }); forgetDevice(); leave() }}>
        <Password name="password" label="Password" />
      </Form>
    </main>
  )
}
