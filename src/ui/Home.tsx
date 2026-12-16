import { useEffect, useState } from 'react'
import { courses } from '../content'
import { run } from '../engine/client'
import type { Execution } from '../engine/types'
import { Player } from './Player'
import { useSaved } from './store'

const DEMO = `SELECT genre, SUM(stock) AS copies
FROM books
WHERE price < 25
GROUP BY genre
ORDER BY copies DESC;`

export function Home() {
  const saved = useSaved()
  const [demo, setDemo] = useState<Execution>()
  useEffect(() => {
    let live = true
    run({ track: 'sql', seed: courses[0].seed, code: DEMO }).then((r) => live && setDemo(r.execution))
    return () => { live = false }
  }, [])
  const all = courses.flatMap((c) => c.lessons.map((l) => ({ c, l, id: `${c.track}/${l.id}` })))
  const next = all.find((x) => x.id === saved.last) ?? all[0]
  return (
    <main className="home">
      <section className="hero">
        <div className="hero-text">
          <h1>Learn databases by watching them run</h1>
          <p>Read a short lesson, write the query, and submit it. Then step through what the database did with every row.</p>
          <a className="button primary" href={`#/${next.id}`}>{saved.last ? `Continue: ${next.l.title}` : 'Start the first lesson'}</a>
        </div>
        <div className="hero-demo" data-track="sql">
          {demo && <Player code={DEMO} execution={demo} autoplay />}
        </div>
      </section>
      <div className="courses">
        {courses.map((c) => {
          const solved = c.lessons.filter((l) => saved.done[`${c.track}/${l.id}`]).length
          return (
            <section key={c.track} className="course" data-track={c.track}>
              <header>
                <h2>{c.name}</h2>
                <span>{solved} of {c.lessons.length}</span>
              </header>
              <p>{c.blurb}</p>
              {(['beginner', 'intermediate'] as const).map((level) => (
                <div key={level}>
                  <h3>{level === 'beginner' ? 'Beginner' : 'Intermediate'}</h3>
                  <ol className="lesson-list">
                    {c.lessons.filter((l) => l.level === level).map((l) => {
                      const ok = saved.done[`${c.track}/${l.id}`]
                      return (
                        <li key={l.id}>
                          <a href={`#/${c.track}/${l.id}`}>
                            <span className="tick" data-done={ok || undefined}>{ok ? '✓' : ''}</span>
                            <span><strong>{l.title}</strong><small>{l.summary}</small></span>
                            {ok && <span className="sr">Solved</span>}
                          </a>
                        </li>
                      )
                    })}
                  </ol>
                </div>
              ))}
            </section>
          )
        })}
      </div>
    </main>
  )
}
