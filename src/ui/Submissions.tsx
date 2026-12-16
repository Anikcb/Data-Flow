import { courses } from '../content'
export interface Submission { id: number; lesson: string; code: string; pass: number; message: string; detail: string | null; at: number }

const format = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
export const when = (t: number) => format.format(t)
const titles = new Map<string, string>(courses.flatMap((c) => c.lessons.map((l) => [`${c.track}/${l.id}`, `${c.name}: ${l.title}`] as const)))

export function SubmissionList({ items, titled, onUse }: { items: Submission[]; titled?: boolean; onUse?: (code: string) => void }) {
  return (
    <ol className="submissions">
      {items.map((s) => (
        <li key={s.id}>
          <div className="submission-head">
            <strong data-pass={!!s.pass}>{s.message}</strong>
            {titled && <a href={`#/${s.lesson}`}>{titles.get(s.lesson) ?? s.lesson}</a>}
            <time dateTime={new Date(s.at).toISOString()}>{when(s.at)}</time>
          </div>
          {s.detail && <p>{s.detail}</p>}
          <pre><code>{s.code}</code></pre>
          {onUse && <button type="button" className="button" onClick={() => onUse(s.code)}>Put in the editor</button>}
        </li>
      ))}
    </ol>
  )
}
