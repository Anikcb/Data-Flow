import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import { editorLanguage } from '../content'
import type { Block, Course, Lesson } from '../content/types'
import { run } from '../engine/client'
import type { RunReply, Verdict } from '../engine/types'
import { DataTab } from './DataTab'
import { Editor } from './Editor'
import { Player } from './Player'
import { api, ApiError, save, savedNow, setDone, userNow, useSaved, useSession } from './store'
import { SubmissionList, type Submission } from './Submissions'

/** Renders `code` and **bold** in lesson text. */
function rich(s: string): ReactNode {
  return s.split(/(`[^`]+`|\*\*[^*]+\*\*)/).map((p, i) =>
    p.startsWith('`') ? <code key={i}>{p.slice(1, -1)}</code> : p.startsWith('**') ? <strong key={i}>{p.slice(2, -2)}</strong> : <Fragment key={i}>{p}</Fragment>)
}

/** Whether the last answer reached the learner's account. */
type Stored = { state: 'saving' | 'saved' } | { state: 'failed'; why: string; code: string; signedOut: boolean }
interface Shown { id: number; code: string; reply: RunReply; from: 'answer' | 'example' }

export function LessonPage({ course, lesson }: { course: Course; lesson: Lesson }) {
  const id = `${course.track}/${lesson.id}`
  const saved = useSaved()
  const session = useSession()
  const { user } = session
  const [stored, setStored] = useState<Stored>()
  const [code, setCode] = useState(() => savedNow().code[id] ?? session.latest[id] ?? lesson.starter)
  const [shown, setShown] = useState<Shown>()
  const [busy, setBusy] = useState(false)
  const [tab, setTab] = useState<'run' | 'data' | 'past'>('data')
  const [hints, setHints] = useState(0)
  const results = useRef<HTMLDivElement>(null)
  const turn = useRef(0)
  const saving = useRef(0)
  const at = course.lessons.indexOf(lesson)
  const prev = course.lessons[at - 1]
  const next = course.lessons[at + 1]

  useEffect(() => { save((s) => ({ ...s, last: id })) }, [id])
  useEffect(() => () => { turn.current = -1 }, [])
  useEffect(() => {
    const el = results.current
    if (!shown || !el) return
    const behavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
    const pane = el.parentElement!
    // Side by side, only the practice pane should move, so the lesson stays where it was.
    if (getComputedStyle(pane).overflowY === 'auto') pane.scrollTo({ top: el.offsetTop - 12, behavior })
    else el.scrollIntoView({ block: 'start', behavior })
  }, [shown])

  const edit = (v: string) => {
    setCode(v)
    save((s) => ({ ...s, code: { ...s.code, [id]: v } }))
  }
  const start = async (text: string, from: Shown['from'], grade: boolean) => {
    const mine = ++turn.current
    setBusy(true)
    const reply = await run({ track: course.track, seed: course.seed, code: text, grade: grade ? { solution: lesson.solution, check: lesson.check } : undefined })
    if (turn.current !== mine) return
    setBusy(false)
    // With nothing to play, the data is the more useful thing to look at.
    setTab(reply.execution.steps.length || !reply.verdict ? 'run' : 'data')
    setShown({ id: mine, code: text, reply, from })
    if (reply.verdict?.pass) save((s) => ({ ...s, done: { ...s.done, [id]: text } }))
  }
  /** The answer is graded here at once; the server grades it again for the account. */
  const store = async (text: string) => {
    if (!user) return
    const mine = ++saving.current
    setStored({ state: 'saving' })
    let next: Stored
    try {
      const r = await api<{ verdict: Verdict; done: string[] }>('submissions', { as: user.id, lesson: id, code: text })
      if (userNow()?.id === user.id) setDone(r.done)
      next = { state: 'saved' }
    } catch (e) { next = { state: 'failed', why: (e as Error).message, code: text, signedOut: (e as ApiError).status === 401 } }
    if (saving.current === mine) setStored(next)
  }
  const submit = () => {
    if (busy) return
    start(code, 'answer', true)
    store(code)
  }

  const verdict = shown?.reply.verdict
  return (
    <main className="lesson">
      <article>
        <div className="where">
          <a href="#/">All courses</a>
          <label><span className="sr">Go to lesson</span>
            <select value={lesson.id} onChange={(e) => { location.hash = `/${course.track}/${e.target.value}` }}>
              {(['beginner', 'intermediate'] as const).map((level) => (
                <optgroup key={level} label={level === 'beginner' ? 'Beginner' : 'Intermediate'}>
                  {course.lessons.map((l, i) => l.level === level && <option key={l.id} value={l.id}>{i + 1}. {l.title}{saved.done[`${course.track}/${l.id}`] ? ' ✓' : ''}</option>)}
                </optgroup>
              ))}
            </select>
          </label>
        </div>
        <h1>{lesson.title}</h1>
        <p className="summary">{lesson.summary}</p>
        {lesson.body.map((b, i) => <BlockView key={i} block={b} busy={busy} onRun={(c) => start(c, 'example', false)} />)}
        <nav className="pager" aria-label="Lessons">
          {prev ? <a href={`#/${course.track}/${prev.id}`}><small>Previous</small>{prev.title}</a> : <span />}
          {next && <a href={`#/${course.track}/${next.id}`}><small>Next</small>{next.title}</a>}
        </nav>
      </article>

      <section className="work" aria-label="Practice">
        <div className="task">
          <h2>Your task</h2>
          <p>{rich(lesson.task)}</p>
        </div>
        <Editor track={course.track} value={code} onChange={edit} onSubmit={submit} />
        <div className="actions">
          <button type="button" className="button primary" onClick={submit} disabled={busy}>Submit answer</button>
          <button type="button" className="button" onClick={() => start(code, 'answer', false)} disabled={busy}>Run only</button>
          <span className="spacer" />
          {hints < lesson.hints.length
            ? <button type="button" className="button quiet" onClick={() => setHints(hints + 1)}>{hints ? 'Another hint' : 'Hint'}</button>
            : <button type="button" className="button quiet" onClick={() => edit(lesson.solution.replace(/; (?=\S)/g, ';\n'))}>Use the solution</button>}
          <button type="button" className="button quiet" onClick={() => edit(lesson.starter)}>Reset</button>
        </div>
        {hints > 0 && <ol className="hints">{lesson.hints.slice(0, hints).map((h) => <li key={h}>{rich(h)}</li>)}</ol>}

        <div className="results" ref={results}>
          {verdict && (
            <div className="verdict" data-pass={verdict.pass} role="status">
              <div><strong>{verdict.message}</strong>{verdict.detail && <p>{verdict.detail}</p>}{verdict.pass && <p>Step through it below to see why it works.</p>}</div>
              {verdict.pass && next && <a className="button" href={`#/${course.track}/${next.id}`}>Next lesson</a>}
            </div>
          )}
          {verdict && session.available && (
            <p className="stored" role="status">
              {!user ? <><a href="#/account">Create an account or sign in</a> to save your answers and progress.</>
                : stored?.state === 'saving' ? 'Saving to your account…'
                : stored?.state === 'saved' ? 'Saved to your account.'
                : stored?.state === 'failed' && <>Not saved. {stored.why} {stored.signedOut
                  ? <button type="button" className="link" onClick={() => location.reload()}>Reload</button>
                  : <button type="button" className="link" onClick={() => store(stored.code)}>Try again</button>}</>}
            </p>
          )}
          <div className="tabs" role="group" aria-label="Results">
            <button type="button" aria-pressed={tab === 'run'} disabled={!shown || (!shown.reply.execution.steps.length && !!verdict)} onClick={() => setTab('run')}>{shown?.from === 'example' ? 'How the example ran' : 'How it ran'}</button>
            <button type="button" aria-pressed={tab === 'data'} onClick={() => setTab('data')}>Data</button>
            {user && <button type="button" aria-pressed={tab === 'past'} onClick={() => setTab('past')}>Submissions</button>}
          </div>
          {tab === 'past' && user ? <Past lesson={id} version={stored?.state} onUse={edit} /> : tab === 'run' && shown
            ? <Player key={shown.id} code={shown.code} execution={shown.reply.execution} autoplay />
            : <><p className="dataset">{course.dataset} Every run starts from this data, so you cannot break anything.</p><DataTab course={course} /></>}
        </div>
      </section>
      <p className="sr" role="status">{busy ? `Running your ${editorLanguage[course.track]}` : ''}</p>
    </main>
  )
}

/** Earlier answers to this lesson, newest first. */
function Past({ lesson, version, onUse }: { lesson: string; version?: string; onUse: (code: string) => void }) {
  const [items, setItems] = useState<Submission[]>()
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    api<{ submissions: Submission[] }>(`submissions?lesson=${encodeURIComponent(lesson)}`).then((r) => { if (live) { setItems(r.submissions); setError('') } }, (e) => live && setError(e.message))
    return () => { live = false }
  }, [lesson, version])
  if (error) return <p className="problem" role="alert">{error}</p>
  if (!items) return null
  return items.length ? <SubmissionList items={items} onUse={onUse} /> : <p className="dataset">Answers you submit for this lesson are kept here.</p>
}

function BlockView({ block, busy, onRun }: { block: Block; busy: boolean; onRun: (code: string) => void }) {
  if (typeof block === 'string') return <p>{rich(block)}</p>
  if ('h' in block) return <h2>{block.h}</h2>
  if ('list' in block) return <ul>{block.list.map((x) => <li key={x}>{rich(x)}</li>)}</ul>
  return (
    <figure className="example">
      <pre><code>{block.code}</code></pre>
      <button type="button" className="button" disabled={busy} onClick={() => onRun(block.code)}>Watch it run</button>
    </figure>
  )
}
