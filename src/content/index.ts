import type { Track } from '../engine/types'
import type { Course } from './types'
import { sql } from './sql'
import { postgres } from './postgres'
import { mongo } from './mongo'
import { redis } from './redis'

export const courses: Course[] = [sql, postgres, mongo, redis]
export const courseOf = (t: string | undefined): Course | undefined => courses.find((c) => c.track === (t as Track))
export const editorLanguage: Record<Track, string> = { sql: 'SQL', postgres: 'PostgreSQL', mongo: 'MongoDB', redis: 'Redis' }
