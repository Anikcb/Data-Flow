import { useEffect } from 'react'
import { courseOf, courses } from '../content'
import { AccountPage } from './AccountPage'
import { ClassPage } from './ClassPage'
import { Home } from './Home'
import { LessonPage } from './LessonPage'
import { useRoute, useSaved, useSession } from './store'

export function App() {
  const [track, id] = useRoute()
  const saved = useSaved()
  const { user, available } = useSession()
  const course = courseOf(track)
  const lesson = course?.lessons.find((l) => l.id === id)
  useEffect(() => {
    window.scrollTo(0, 0)
    document.title = lesson ? `${lesson.title} · ${course!.name} · Greenbar` : track === 'account' ? 'Your account · Greenbar' : track === 'class' ? 'Learners · Greenbar' : 'Greenbar: learn databases by watching them run'
  }, [lesson, course, track, id])
  const total = courses.reduce((n, c) => n + c.lessons.length, 0)
  const done = courses.reduce((n, c) => n + c.lessons.filter((l) => saved.done[`${c.track}/${l.id}`]).length, 0)
  return (
    <div className="app" data-track={lesson ? course!.track : undefined}>
      <header className="top">
        <a className="brand" href="#/"><span className="brand-mark" aria-hidden /><span className="brand-name">Greenbar</span></a>
        <nav aria-label="Courses">
          {courses.map((c) => (
            <a key={c.track} data-track={c.track} aria-current={lesson && c === course ? 'true' : undefined}
              href={`#/${c.track}/${(c.lessons.find((l) => !saved.done[`${c.track}/${l.id}`]) ?? c.lessons[0]).id}`}>{c.name}</a>
          ))}
        </nav>
        <div className="who">
          <span className="progress">{done} of {total} solved</span>
          {user?.role === 'teacher' && <a href="#/class">Learners</a>}
          {available && <a className="account-link" href="#/account">{user ? user.name : 'Sign in'}</a>}
        </div>
      </header>
      {lesson ? <LessonPage key={`${user?.id} ${track}/${id}`} course={course!} lesson={lesson} />
        : track === 'account' ? <AccountPage /> : track === 'class' ? <ClassPage key={user?.id} learner={id} /> : <Home />}
    </div>
  )
}
