import { courses } from '../src/content'

/** Finds a lesson by its full id, such as "sql/where". */
export function findLesson(id: unknown) {
  for (const course of courses) for (const lesson of course.lessons) if (`${course.track}/${lesson.id}` === id) return { course, lesson }
  return undefined
}
export const lessonCount = courses.reduce((n, c) => n + c.lessons.length, 0)
