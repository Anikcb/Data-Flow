import { useEffect, useState } from 'react'
import { api } from './store'
import { SubmissionList, when, type Submission } from './Submissions'

interface Learner { id: number; name: string; solved: number; submissions: number; last: number | null }

export function ClassPage({ learner }: { learner?: string }) {
  const [data, setData] = useState<{ learners: Learner[]; lessons: number }>()
  const [items, setItems] = useState<Submission[]>()
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    setItems(undefined)
    setError('')
    const fail = (e: Error) => live && setError(e.message)
    api<{ learners: Learner[]; lessons: number }>('class').then((d) => live && setData(d), fail)
    if (learner) api<{ submissions: Submission[] }>(`class?learner=${encodeURIComponent(learner)}`).then((d) => live && setItems(d.submissions), fail)
    return () => { live = false }
  }, [learner])

  if (error) return <main className="page"><h1>Learners</h1><p className="problem" role="alert">{error}</p></main>
  if (!data) return <main className="page"><h1>Learners</h1></main>
  if (learner) {
    const who = data.learners.find((l) => String(l.id) === learner)
    return (
      <main className="page">
        <p><a href="#/class">All learners</a></p>
        <h1>{who?.name}</h1>
        <p>{who?.solved} of {data.lessons} lessons solved</p>
        {items && (items.length ? <><SubmissionList items={items} titled />{items.length === 100 && <p className="empty">Only the latest 100 are shown.</p>}</> : <p>Nothing submitted yet.</p>)}
      </main>
    )
  }
  return (
    <main className="page">
      <h1>Learners</h1>
      {!data.learners.length ? <p>Nobody has signed up yet.</p> : (
        <div className="grid-scroll learners">
          <table>
            <thead><tr><th>Name</th><th data-num>Solved</th><th data-num>Submissions</th><th>Last submission</th></tr></thead>
            <tbody>{data.learners.map((l) => (
              <tr key={l.id}><td><a href={`#/class/${l.id}`}>{l.name}</a></td><td data-num>{l.solved} of {data.lessons}</td><td data-num>{l.submissions}</td><td>{l.last ? when(l.last) : 'None yet'}</td></tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </main>
  )
}
