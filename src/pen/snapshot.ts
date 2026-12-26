import type { StrokeStore } from './store'
import type { Stroke } from './types'

/**
 * 後から入った人のためのスナップショット。
 *
 * useInstanceState は差分でなく毎回フル値を全員へ送る。全ストロークを1つの値に入れると、
 * 1本描くたびに盤面全体（最大で数百KB）が人数分流れるので、
 * ①盤面を小さなページに分け、変わったページだけ書く
 * ②書くのは参加者のうち1人（順位0）だけ。書かれないままなら順位1、2…が時間差で引き継ぐ
 */

export const PAGE_COUNT = 48
/** 1ページに詰める点数の目安（約10KB） */
export const PAGE_POINTS = 500
/** 順位0の人が書くまでの待ち時間。順位が1つ下がるごとに同じだけ延びる */
export const SAVE_DELAY_MS = 3000
/** ページに残す「消した線」の数（消去の通知を取りこぼした人のため） */
const MAX_GONE_PER_PAGE = 40

export interface SnapshotPage {
  /** 世代番号（全消しのたびに増える） */
  e: number
  /** このページの線 */
  s: Stroke[]
  /** このページから最近消した線 */
  x: string[]
}

interface PageState {
  sids: Set<string>
  gone: string[]
  dirtySince: number | null
}

export class SnapshotPager {
  epoch = 0
  /** 参加者の中での順位（0が書き手） */
  rank = 0

  private pages: PageState[] = Array.from({ length: PAGE_COUNT }, () => ({
    sids: new Set<string>(),
    gone: [],
    dirtySince: null,
  }))
  private pageOf = new Map<string, number>()
  /** まだどのページにも載っていない線 → 載せたくなった時刻 */
  private pending = new Map<string, number>()

  constructor(
    private store: StrokeStore,
    private write: (page: number, value: SnapshotPage) => void,
    private now: () => number = () => performance.now(),
  ) {
    store.onComplete = (sid) => {
      if (!this.pageOf.has(sid)) this.pending.set(sid, this.now())
    }
    store.onRemove = (sid) => {
      this.pending.delete(sid)
      const p = this.pageOf.get(sid)
      if (p === undefined) return
      this.pageOf.delete(sid)
      const page = this.pages[p]
      page.sids.delete(sid)
      page.gone = [...page.gone, sid].slice(-MAX_GONE_PER_PAGE)
      page.dirtySince ??= this.now()
    }
  }

  /** ほかの人（または入室時のサーバー）から届いたページを取り込む */
  receive(index: number, value: unknown): void {
    const page = this.pages[index]
    const v = value as Partial<SnapshotPage> | null
    if (!page || !v || typeof v.e !== 'number' || !Array.isArray(v.s)) return
    if (v.e < this.epoch) {
      // 全消しと行き違った古いページ。空で上書きし直す
      if (v.s.length > 0) page.dirtySince ??= this.now()
      return
    }
    // 全消しの通知を取りこぼしていた。手元には全消し後の線も混ざっているので、墓標は立てずに
    // 捨てて、これから届くページから組み直す
    if (v.e > this.epoch) this.reset(v.e, false)

    const gone = Array.isArray(v.x) ? [...v.x] : []
    for (const sid of gone) this.store.remove(sid)
    const strokes = v.s.filter((s) => typeof s?.sid === 'string')
    const incoming = new Set<string>()
    let stale = false
    for (const { sid } of strokes) {
      if (this.store.isGone(sid)) {
        // 自分は消したのに載っている。消した印を付けて書き直し、全員を「消えた」側へ揃える
        stale = true
        gone.push(sid)
        continue
      }
      incoming.add(sid)
      const before = this.pageOf.get(sid)
      if (before !== undefined && before !== index) {
        this.pages[before].sids.delete(sid)
        this.pages[before].dirtySince ??= this.now()
      }
      this.pageOf.set(sid, index)
    }
    // 自分は載っていると思っていたのに無い線は、消えたのではなく書き手が知らないだけ。載せ直す
    for (const sid of page.sids) {
      if (incoming.has(sid) || this.pageOf.get(sid) !== index) continue
      this.pageOf.delete(sid)
      if (this.store.isComplete(sid)) this.pending.set(sid, this.now())
    }
    page.sids = incoming
    page.gone = [...new Set([...page.gone, ...gone])].slice(-MAX_GONE_PER_PAGE)
    page.dirtySince = stale ? this.now() : null
    for (const sid of incoming) this.pending.delete(sid)
    this.store.merge(strokes)
  }

  /** 全消し。自分が押したときも通知を受けたときも同じ */
  clear(epoch: number): void {
    if (epoch <= this.epoch) return
    this.reset(epoch, true)
    // 空でも必ず1ページは書く＝後から入る人が世代番号を知れるように
    this.pages[0].dirtySince ??= this.now()
  }

  private reset(epoch: number, bury: boolean): void {
    this.epoch = epoch
    this.store.clear(bury)
    this.pending.clear()
    this.pageOf.clear()
    for (const page of this.pages) {
      if (page.sids.size > 0) page.dirtySince ??= this.now()
      page.sids.clear()
      page.gone = []
    }
  }

  /** 定期的に呼ぶ。自分の番が来るまで誰も書いていなければ書く */
  tick(): void {
    let oldest = Infinity
    for (const t of this.pending.values()) oldest = Math.min(oldest, t)
    for (const page of this.pages) if (page.dirtySince !== null) oldest = Math.min(oldest, page.dirtySince)
    if (this.now() - oldest >= SAVE_DELAY_MS * (this.rank + 1)) this.flush()
  }

  /** 変わったページだけを書き出す */
  flush(): void {
    for (const sid of this.pending.keys()) {
      const s = this.store.get(sid)
      if (!s) continue
      const p = this.pickPage(s.filled)
      this.pages[p].sids.add(sid)
      this.pages[p].dirtySince ??= this.now()
      this.pageOf.set(sid, p)
    }
    this.pending.clear()
    this.pages.forEach((page, i) => {
      if (page.dirtySince === null) return
      page.dirtySince = null
      const s: Stroke[] = []
      for (const sid of page.sids) {
        const k = this.store.get(sid)
        if (k) s.push({ sid: k.sid, color: k.color, pts: k.pts, hueOffset: k.hueOffset })
      }
      this.write(i, { e: this.epoch, s, x: page.gone })
    })
  }

  private pickPage(points: number): number {
    let best = 0
    let least = Infinity
    for (let i = 0; i < PAGE_COUNT; i++) {
      let n = 0
      for (const sid of this.pages[i].sids) n += this.store.get(sid)?.filled ?? 0
      if (n + points <= PAGE_POINTS) return i
      if (n < least) {
        least = n
        best = i
      }
    }
    return best
  }
}
