import { Fragment, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { DocItem, Grid, Mark, RedisKey, Value, View } from '../engine/types'

/** Slides anything with data-flip from where it was to where it is now. */
function useFlip(stepKey: unknown) {
  const ref = useRef<HTMLDivElement>(null)
  const was = useRef(new Map<string, { x: number; y: number }>())
  const running = useRef<Animation[]>([])
  useLayoutEffect(() => {
    const box = ref.current
    if (!box) return
    running.current.forEach((a) => a.cancel())
    running.current = []
    const origin = box.getBoundingClientRect()
    const now = new Map<string, { x: number; y: number }>()
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches
    const items = [...box.querySelectorAll<HTMLElement>('[data-flip]')]
    for (const el of items) {
      const r = el.getBoundingClientRect()
      now.set(el.dataset.flip!, { x: r.left - origin.left, y: r.top - origin.top })
    }
    if (!still) for (const el of items) {
      const a = was.current.get(el.dataset.flip!)
      const b = now.get(el.dataset.flip!)!
      const frames = !a ? (was.current.size ? [{ opacity: 0 }, { opacity: 1 }] : undefined)
        : Math.abs(a.x - b.x) + Math.abs(a.y - b.y) > 1 ? [{ transform: `translate(${a.x - b.x}px, ${a.y - b.y}px)` }, { transform: 'none' }] : undefined
      if (frames) running.current.push(el.animate(frames, { duration: 520, easing: 'cubic-bezier(.3,.8,.3,1)' }))
    }
    was.current = now
  }, [stepKey])
  return ref
}

export function Stage({ view, stepKey }: { view: View; stepKey: unknown }) {
  const ref = useFlip(stepKey)
  return <div className="stage" ref={ref}>{draw(view, stepKey)}</div>
}

function draw(view: View, stepKey: unknown): ReactNode {
  switch (view.type) {
    case 'grid': return <GridView grid={view.grid} stepKey={stepKey} />
    case 'links': return <Links key={String(stepKey)} {...view} />
    case 'docs': return <Docs {...view} stepKey={stepKey} />
    case 'keys': return (
      <>
        <div className="reply"><span>Reply</span><pre>{view.reply}</pre></div>
        <Keys keys={view.keys} stepKey={stepKey} />
      </>
    )
    case 'value': return <div className="value"><span>{view.label}</span><output>{view.value}</output></div>
  }
}

export function text(v: Value): string {
  if (v === null || v === undefined) return 'NULL'
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100)
  return typeof v === 'object' ? JSON.stringify(v) : String(v)
}

const stagger = (i: number) => ({ '--i': Math.min(i, 14) }) as CSSProperties
const MARKS: Record<Mark, [string, string]> = { keep: ['✓', 'kept'], drop: ['✕', 'dropped'], new: ['+', 'new'], changed: ['~', 'changed'], idle: ['', 'not touched'] }
const Sign = ({ mark }: { mark?: Mark }) => mark ? <span className="sign" data-mark={mark}><span aria-hidden>{MARKS[mark][0]}</span><span className="sr">{MARKS[mark][1]}</span></span> : null

interface GridProps {
  grid: Grid
  stepKey?: unknown
  /** Rows to emphasise while the pointer is on a linked row. */
  lit?: Set<number>
  onPoint?: (row: number | undefined) => void
}
export function GridView({ grid, stepKey, lit, onPoint }: GridProps) {
  const signs = grid.rows.some((r) => r.mark && r.mark !== 'idle')
  const tags = grid.rows.some((r) => r.tag)
  const numeric = grid.columns.map((_, i) => grid.rows.length > 0 && grid.rows.every((r) => r.cells[i] == null || typeof r.cells[i] === 'number') && grid.rows.some((r) => r.cells[i] != null))
  const box = useRef<HTMLDivElement>(null)
  const firstHot = grid.hotColumns?.length ? Math.min(...grid.hotColumns) : -1
  useEffect(() => {
    // Bring the column being used into view when the table is wider than its space.
    const b = box.current
    const th = b?.querySelector<HTMLElement>('th[data-hot]')
    if (!b || !th) return
    if (th.offsetLeft + th.offsetWidth > b.scrollLeft + b.clientWidth) b.scrollLeft = th.offsetLeft + th.offsetWidth - b.clientWidth + 8
    else if (th.offsetLeft < b.scrollLeft) b.scrollLeft = th.offsetLeft - 40
  }, [firstHot, stepKey])
  return (
    <div className="grid-box">
      <div className="grid-name">{grid.name}</div>
      <div className="grid-scroll" ref={box}>
        <table>
          <thead>
            <tr>
              {signs && <th className="sign-cell"><span className="sr">Status</span></th>}
              {grid.columns.map((c, i) => <th key={i} data-hot={grid.hotColumns?.includes(i) || undefined} data-num={numeric[i] || undefined}>{c}</th>)}
              {tags && <th><span className="sr">Note</span></th>}
            </tr>
          </thead>
          <tbody>
            {grid.rows.map((r, i) => (
              // The verdict replays on every step, so its key includes the step; the row itself keeps its key and slides.
              <tr key={r.key} data-flip={r.key} data-mark={r.mark} data-group={r.group === undefined ? undefined : r.group % 6}
                data-first={(r.group !== undefined && i > 0 && grid.rows[i - 1].group !== r.group) || undefined}
                data-lit={lit ? lit.has(i) : undefined} style={stagger(i)}
                onPointerEnter={onPoint && (() => onPoint(i))} onPointerLeave={onPoint && (() => onPoint(undefined))}>
                {signs && <td className="sign-cell"><Sign key={String(stepKey)} mark={r.mark} /></td>}
                {r.cells.map((c, j) => (
                  <td key={j} data-hot={r.hot?.includes(j) || undefined} data-col={grid.hotColumns?.includes(j) || undefined} data-num={numeric[j] || undefined} data-null={c == null || undefined} data-long={(!onPoint && text(c).length > 60) || undefined}>{text(c)}</td>
                ))}
                {tags && <td className="tag">{r.tag}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!grid.rows.length && <p className="empty">No rows</p>}
      {!!grid.hidden && <p className="empty">and {grid.hidden} more rows, not drawn</p>}
    </div>
  )
}

// These match .grid-name, th and td heights in styles.css, so lines meet their rows.
const NAME = 28, HEAD = 30, ROW = 30, GAP = 84

function Links({ left, right, links }: Extract<View, { type: 'links' }>) {
  const [hover, setHover] = useState<{ side: 0 | 1; row: number }>()
  const active = hover && links.filter((l) => l[hover.side] === hover.row)
  const lit = (side: 0 | 1) => active && new Set([...active.map((l) => l[side]), ...(hover!.side === side ? [hover!.row] : [])])
  const y = (i: number) => NAME + HEAD + (i + 0.5) * ROW
  const height = y(Math.max(left.rows.length, right.rows.length))
  return (
    <>
      <div className="links">
        <GridView grid={left} lit={lit(0)} onPoint={(row) => setHover(row === undefined ? undefined : { side: 0, row })} />
        <svg width={GAP} height={height} viewBox={`0 0 ${GAP} ${height}`} role="img" aria-label={`${links.length} connections between the tables`}>
          {links.map(([a, b], i) => (
            <path key={i} pathLength={1} style={stagger(i)} data-lit={active ? active.includes(links[i]) : undefined}
              d={`M2 ${y(a)} C ${GAP * 0.5} ${y(a)}, ${GAP * 0.5} ${y(b)}, ${GAP - 2} ${y(b)}`} />
          ))}
        </svg>
        <GridView grid={right} lit={lit(1)} onPoint={(row) => setHover(row === undefined ? undefined : { side: 1, row })} />
      </div>
      <p className="tip">Point at or tap a row to follow its lines.</p>
    </>
  )
}

// ---------- Documents ----------

function Json({ value, depth = 1 }: { value: Value; depth?: number }): ReactNode {
  if (Array.isArray(value)) {
    if (!value.some((v) => v && typeof v === 'object')) return <>[{value.map((v, i) => <Fragment key={i}>{i > 0 && ', '}<Json value={v} /></Fragment>)}]</>
    return <>[{value.map((v, i) => <span key={i} className="line" style={{ paddingLeft: `${depth}em` }}><Json value={v} depth={depth + 1} /></span>)}]</>
  }
  if (value && typeof value === 'object') {
    return <>{'{ '}{Object.entries(value).map(([k, v], i) => <Fragment key={k}>{i > 0 && ', '}<span className="field">{k}</span>: <Json value={v} depth={depth + 1} /></Fragment>)}{' }'}</>
  }
  if (typeof value === 'string') return <span className="str">"{value}"</span>
  return <span className="num">{value === undefined ? 'undefined' : value === null ? 'null' : text(value)}</span>
}

export function Docs({ name, docs, hidden, stepKey }: { name: string; docs: DocItem[]; hidden?: number; stepKey?: unknown }) {
  return (
    <div>
      <div className="grid-name">{name}</div>
      <ul className="docs">
        {docs.map((d, i) => (
          <li key={d.key} data-flip={d.key} data-mark={d.mark} data-group={d.group === undefined ? undefined : d.group % 6} style={stagger(i)}>
            <Sign key={String(stepKey)} mark={d.mark} />
            {d.doc && typeof d.doc === 'object' && !Array.isArray(d.doc)
              ? Object.entries(d.doc).map(([k, v]) => <span key={k} className="line" data-hot={d.hot?.includes(k) || undefined}><span className="field">{k}</span>: <Json value={v} /></span>)
              : <Json value={d.doc} />}
          </li>
        ))}
      </ul>
      {!docs.length && <p className="empty">No documents</p>}
      {!!hidden && <p className="empty">and {hidden} more documents, not drawn</p>}
    </div>
  )
}

// ---------- Redis ----------

const KIND = { string: 'string', list: 'list', hash: 'hash', set: 'set', zset: 'sorted set' }

export function Keys({ keys, stepKey }: { keys: RedisKey[]; stepKey?: unknown }) {
  // Keys in use come first, so the change is always in view.
  const rank = (k: RedisKey) => (k.mark ? 0 : 1)
  return (
    <ul className="keys">
      {[...keys].sort((a, b) => rank(a) - rank(b)).map((k) => {
        const top = Math.max(1, ...k.entries.map((e) => Math.abs(Number(e.value)) || 0))
        return (
          <li key={k.name} data-flip={k.name} data-mark={k.mark} data-kind={k.type}>
            <div className="key-head">
              <Sign key={String(stepKey)} mark={k.mark} /><strong>{k.name}</strong><span>{KIND[k.type]}</span>
              {k.ttl !== undefined && <span className="ttl">expires in {k.ttl} s</span>}
            </div>
            <div className="entries">
              {k.entries.map((e, i) => (
                <div key={k.type === 'list' ? i : e.label ?? e.value} data-fresh={e.fresh || undefined}>
                  {e.label !== undefined && <span className="field">{e.label}</span>}
                  <span>{e.value}</span>
                  {k.type === 'zset' && <i style={{ width: `${(Math.abs(Number(e.value)) / top) * 100}%` }} />}
                </div>
              ))}
            </div>
          </li>
        )
      })}
    </ul>
  )
}
