import CodeMirror from '@uiw/react-codemirror'
import { EditorView } from '@codemirror/view'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { javascript } from '@codemirror/lang-javascript'
import { PostgreSQL, sql, SQLite } from '@codemirror/lang-sql'
import { tags as t } from '@lezer/highlight'
import type { Track } from '../engine/types'

const look = [
  EditorView.theme({
    '&': { backgroundColor: 'transparent', color: 'var(--ink)', fontSize: '14px' },
    '&.cm-focused': { outline: 'none' },
    '.cm-content': { fontFamily: 'var(--mono)', caretColor: 'var(--ink)', padding: '10px 0' },
    '.cm-gutters': { backgroundColor: 'transparent', color: 'var(--muted)', border: 'none', fontFamily: 'var(--mono)' },
    '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'var(--bar)' },
    '.cm-cursor': { borderLeftColor: 'var(--ink)' },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground': { backgroundColor: 'var(--select)' },
    '.cm-tooltip': { backgroundColor: 'var(--sheet)', border: '1px solid var(--line)', color: 'var(--ink)' },
    '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: 'var(--accent)', color: 'var(--on-accent)' },
  }),
  syntaxHighlighting(HighlightStyle.define([
    { tag: [t.keyword, t.operatorKeyword], color: 'var(--accent)', fontWeight: '600' },
    { tag: [t.string, t.special(t.string)], color: 'var(--keep)' },
    { tag: [t.number, t.bool, t.null], color: 'var(--number)' },
    { tag: t.comment, color: 'var(--muted)' },
  ])),
  EditorView.lineWrapping,
]
const languages = { sql: [sql({ dialect: SQLite, upperCaseKeywords: true })], postgres: [sql({ dialect: PostgreSQL, upperCaseKeywords: true })], mongo: [javascript()], redis: [] }
const hints = { sql: 'Write your SQL here', postgres: 'Write your SQL here', mongo: 'db.collection.find({ })', redis: 'One command per line' }
const extensions = { sql: [...look, ...languages.sql], postgres: [...look, ...languages.postgres], mongo: [...look, ...languages.mongo], redis: [...look, ...languages.redis] }

export function Editor({ track, value, onChange, onSubmit }: { track: Track; value: string; onChange: (v: string) => void; onSubmit: () => void }) {
  return (
    <div className="editor" onKeyDownCapture={(e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.stopPropagation(); onSubmit() }
    }}>
      <CodeMirror value={value} onChange={onChange} theme="none" extensions={extensions[track]} minHeight="132px" maxHeight="260px"
        placeholder={hints[track]} aria-label="Your answer" indentWithTab={false}
        basicSetup={{ foldGutter: false, syntaxHighlighting: false, highlightSelectionMatches: false }} />
    </div>
  )
}
