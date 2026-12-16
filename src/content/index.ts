import type { Track } from '../engine/types'
import type { Course } from './types'
import { sql } from './sql'
import { mongo } from './mongo'
import { redis } from './redis'

export const courses: Course[] = [sql, mongo, redis]
export const courseOf = (t: string | undefined): Course | undefined => courses.find((c) => c.track === (t as Track))
export const editorLanguage: Record<Track, string> = { sql: 'SQL', mongo: 'MongoDB', redis: 'Redis' }
