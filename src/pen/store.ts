import { MAX_POINTS_PER_STROKE, MAX_TOTAL_POINTS } from './types'
import type { Stroke } from './types'

/** ストア内のストローク。同期用の Stroke に受信状況と当たり判定用の球を足したもの */
export interface InkStroke extends Stroke {
  /** 埋まっている点数（途中から受信した線は pts に穴が空く） */
  filled: number
  /** 描き終わりを受け取ったか */
  finished: boolean
  /** 送り手が申告した総点数（描き終わるまで0） */
  total: number
  /** 消しゴムの早期判定用の包含球。描き終わった線だけが持つ */
  bounds: { x: number; y: number; z: number; r: number } | null
}

/** 覚えておく「消した線」の数。超えたら古い順に忘れる */
const MAX_TOMBSTONES = 4000

/** sid（`<ユーザー>:<ペン>:<時刻36進>:<連番>`、部分消し後は末尾に`~開始-終了`）から描いた時刻を取る */
export function strokeTime(sid: string): number {
  const m = /:([0-9a-z]+):\d+(?:~|$)/.exec(sid)
  return m ? parseInt(m[1], 36) : 0
}

/**
 * インスタンス内の全ストロークを保持するストア。
 * イベントは重複・行き違いが起こり得る前提で、off（点単位オフセット）による冪等な書き込みと、
 * 「消した線は二度と蘇らない」（墓標）を保証する。
 */
export class StrokeStore {
  private strokes = new Map<string, InkStroke>()
  /** 描き終わった線（古い順） */
  private order = new Set<string>()
  private gone = new Set<string>()
  private points = 0

  /** 前回の描画以降に変わった線。描画側が消化して空にする */
  readonly touched = new Set<string>()
  /** 線が揃って描き終わった（スナップショットに載せてよい） */
  onComplete: ((sid: string) => void) | null = null
  /** 線が消えた（clear() では呼ばれない） */
  onRemove: ((sid: string) => void) | null = null

  get size(): number {
    return this.strokes.size
  }

  get(sid: string): InkStroke | undefined {
    return this.strokes.get(sid)
  }

  all(): InkStroke[] {
    return [...this.strokes.values()]
  }

  /** 描き終わった線（消しゴムの対象） */
  finished(): InkStroke[] {
    const out: InkStroke[] = []
    for (const sid of this.order) {
      const s = this.strokes.get(sid)
      if (s) out.push(s)
    }
    return out
  }

  isGone(sid: string): boolean {
    return this.gone.has(sid)
  }

  isComplete(sid: string): boolean {
    const s = this.strokes.get(sid)
    return s !== undefined && s.finished && s.filled >= s.total
  }

  /** 増分書き込み（重複到着に冪等）。hueOffsetは新規ストローク作成時のみ効く */
  applySegment(sid: string, color: string, off: number, pts: number[], hueOffset = 0): void {
    if (typeof sid !== 'string' || typeof color !== 'string' || !Array.isArray(pts)) return
    if (!(off >= 0) || off + pts.length / 3 > MAX_POINTS_PER_STROKE + 1) return
    if (this.gone.has(sid) || this.isComplete(sid)) return
    let s = this.strokes.get(sid)
    if (!s) {
      s = { sid, color, pts: [], hueOffset, filled: 0, finished: false, total: 0, bounds: null }
      this.strokes.set(sid, s)
    }
    const base = off * 3
    for (let i = 0; i + 2 < pts.length; i += 3) {
      if (s.pts[base + i] === undefined) {
        s.filled++
        this.points++
      }
      s.pts[base + i] = pts[i]
      s.pts[base + i + 1] = pts[i + 1]
      s.pts[base + i + 2] = pts[i + 2]
    }
    this.touched.add(sid)
    // 描き終わりの通知が先に着いていた場合、ここで揃う
    if (this.isComplete(sid)) this.settle(s)
  }

  markFinished(sid: string, total?: number): void {
    const s = this.strokes.get(sid)
    if (!s || s.finished) return
    s.finished = true
    s.total = total ?? s.filled
    this.order.add(sid)
    this.touched.add(sid)
    if (this.isComplete(sid)) this.settle(s)
    this.trim()
  }

  private settle(s: InkStroke): void {
    s.bounds = boundsOf(s.pts)
    this.onComplete?.(s.sid)
  }

  /** 去った人が描きかけのまま残した線を、今ある分で確定する */
  finishAbandoned(userId: string): void {
    for (const s of this.all()) {
      if (!s.finished && s.sid.startsWith(`${userId}:`)) this.markFinished(s.sid)
    }
  }

  /** 完成形ストロークの一括投入（スナップショット受信時）。欠けたまま持っている線は差し替える */
  merge(strokes: Stroke[]): void {
    let changed = false
    for (const s of strokes) {
      if (typeof s?.sid !== 'string' || !Array.isArray(s.pts)) continue
      if (this.gone.has(s.sid) || this.isComplete(s.sid)) continue
      const old = this.strokes.get(s.sid)
      if (old) this.points -= old.filled
      const n = Math.floor(s.pts.length / 3)
      const entry: InkStroke = {
        sid: s.sid,
        color: s.color,
        pts: s.pts.slice(0, n * 3),
        hueOffset: s.hueOffset ?? 0,
        filled: n,
        finished: true,
        total: n,
        bounds: null,
      }
      this.points += n
      this.strokes.set(s.sid, entry)
      this.order.add(s.sid)
      this.touched.add(s.sid)
      this.settle(entry)
      changed = true
    }
    if (!changed) return
    // 受信順は描いた順と限らない。予算超過で捨てる順が人によって割れないよう時刻で並べる
    this.order = new Set([...this.order].sort((a, b) => strokeTime(a) - strokeTime(b)))
    this.trim()
  }

  remove(sid: string): boolean {
    this.bury(sid)
    const s = this.strokes.get(sid)
    if (!s) return false
    this.strokes.delete(sid)
    this.order.delete(sid)
    this.points -= s.filled
    this.touched.add(sid)
    this.onRemove?.(sid)
    return true
  }

  /**
   * 部分消し: cuts の範囲を削り、残った区間を新しい線にする。
   * 新しい線のsidは「最初の線のどこからどこまでか」だけで決まる＝全員の手元で同じ結果になり、
   * 何度削っても長くならない
   */
  cut(sid: string, cuts: [number, number][]): void {
    const s = this.strokes.get(sid)
    if (!s || !this.isComplete(sid)) return
    const runs: [number, number][] = []
    let from = 0
    for (const [a, b] of [...cuts].sort((p, q) => p[0] - q[0])) {
      if (a - from >= 2) runs.push([from, a])
      from = Math.max(from, b)
    }
    if (s.total - from >= 2) runs.push([from, s.total])
    this.remove(sid)
    const [root, range] = sid.split('~')
    const base = range ? parseInt(range, 10) : 0
    for (const [a, b] of runs) {
      const child = `${root}~${base + a}-${base + b}`
      this.applySegment(child, s.color, 0, s.pts.slice(a * 3, b * 3), s.hueOffset + a)
      this.markFinished(child)
    }
  }

  /** 全部捨てる。bury=false なら「消した線」として覚えず、もう一度届けば受け入れる */
  clear(bury = true): void {
    for (const sid of this.strokes.keys()) {
      if (bury) this.bury(sid)
      this.touched.add(sid)
    }
    this.strokes.clear()
    this.order.clear()
    this.points = 0
  }

  private bury(sid: string): void {
    this.gone.add(sid)
    if (this.gone.size > MAX_TOMBSTONES) {
      for (const old of this.gone) {
        this.gone.delete(old)
        break
      }
    }
  }

  /** 合計点数が予算を超えたら古い完成ストロークから捨てる */
  private trim(): void {
    while (this.points > MAX_TOTAL_POINTS && this.order.size > 0) {
      const [oldest] = this.order
      this.remove(oldest)
    }
  }
}

function boundsOf(pts: number[]): InkStroke['bounds'] {
  const lo = [Infinity, Infinity, Infinity]
  const hi = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < pts.length; i++) {
    const v = pts[i]
    const k = i % 3
    if (v === undefined) continue
    if (v < lo[k]) lo[k] = v
    if (v > hi[k]) hi[k] = v
  }
  const r = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2
  return { x: (lo[0] + hi[0]) / 2, y: (lo[1] + hi[1]) / 2, z: (lo[2] + hi[2]) / 2, r }
}
