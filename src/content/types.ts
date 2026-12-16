import type { Check, Track } from '../engine/types'
import type { MongoSeed } from '../engine/mongo'

/** Text uses `code` and **bold**. A { code } block gets a "Watch it run" button. */
export type Block = string | { h: string } | { code: string } | { list: string[] }

export interface Lesson {
  id: string
  title: string
  level: 'beginner' | 'intermediate'
  summary: string
  body: Block[]
  task: string
  starter: string
  solution: string
  hints: string[]
  check: Check
}
export interface Course {
  track: Track
  name: string
  blurb: string
  dataset: string
  seed: string | MongoSeed
  lessons: Lesson[]
}
