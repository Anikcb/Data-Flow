import { useEffect, useState } from 'react'
import type { Execution } from '../engine/types'
import { Stage } from './Stage'

const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches
/** Long enough to read the note before the next step. */
const pace = (note: string) => Math.max(2600, 1400 + note.length * 32)

/** Plays the steps of one run. Give it a new `key` to start again. */
export function Player({ code, execution, autoplay }: { code: string; execution: Execution; autoplay?: boolean }) {
  const { steps, error } = execution
  const [at, setAt] = useState(0)
  const [playing, setPlaying] = useState(() => !!autoplay && !reduced() && steps.length > 1)
  const last = steps.length - 1
  const step = steps[at]

  useEffect(() => {
    if (!playing) return
    if (at >= last) { setPlaying(false); return }
    const t = setTimeout(() => setAt(at + 1), pace(step.note))
    return () => clearTimeout(t)
  }, [playing, at, last, step])

  if (!step) return error ? <p className="problem" role="alert">{error}</p> : null
  const go = (n: number) => { setPlaying(false); setAt(Math.min(last, Math.max(0, n))) }
  const [from, to] = step.range ?? [0, 0]
  return (
    <section className="player" aria-label="How the code ran" onKeyDown={(e) => {
      if (e.key === 'ArrowRight') go(at + 1)
      else if (e.key === 'ArrowLeft') go(at - 1)
      else return
      e.preventDefault()
    }}>
      <pre className="source"><code>{code.slice(0, from)}{to > from && <mark>{code.slice(from, to)}</mark>}{code.slice(to)}</code></pre>
      <ol className="rail">
        {steps.map((s, i) => (
          <li key={i}>
            <button type="button" onClick={() => go(i)} aria-current={i === at ? 'step' : undefined} data-past={i < at || undefined}>{s.title}</button>
          </li>
        ))}
      </ol>
      <div className="controls">
        <button type="button" onClick={() => go(at - 1)} disabled={at === 0}>Back</button>
        <button type="button" className="play" onClick={() => {
          if (playing) return setPlaying(false)
          if (at === last) setAt(0)
          setPlaying(true)
        }} disabled={last === 0}>{playing ? 'Pause' : at === last && last > 0 ? 'Replay' : 'Play'}</button>
        <button type="button" onClick={() => go(at + 1)} disabled={at === last}>Next</button>
        <span>Step {at + 1} of {steps.length}</span>
      </div>
      <p className="note" aria-live={playing ? 'off' : 'polite'}>{step.note}</p>
      <Stage view={step.view} stepKey={at} />
      {error && at === last && <p className="problem" role="alert">It stopped here. {error}</p>}
    </section>
  )
}
