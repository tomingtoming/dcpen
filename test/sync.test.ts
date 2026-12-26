import { describe, expect, test } from 'bun:test'
import { PAGE_COUNT, SAVE_DELAY_MS, SnapshotPager } from '../src/pen/snapshot'
import type { SnapshotPage } from '../src/pen/snapshot'
import { StrokeStore, strokeTime } from '../src/pen/store'
import { MAX_TOTAL_POINTS } from '../src/pen/types'

/** 本番ホストと同じ配信規則（送った本人には返さない・状態は最後の値だけ残る）の部屋 */
class Room {
  now = 0
  clients: Client[] = []
  pages = new Map<number, string>()
  pageWrites = 0
  bytes = 0
  join(id: string): Client {
    const c = new Client(this, id)
    this.clients.push(c)
    this.clients.sort((a, b) => (a.id < b.id ? -1 : 1))
    this.clients.forEach((k, i) => (k.pager.rank = i))
    for (const [i, v] of this.pages) c.pager.receive(i, JSON.parse(v))
    return c
  }
  leave(c: Client) {
    this.clients = this.clients.filter((k) => k !== c)
    this.clients.forEach((k, i) => (k.pager.rank = i))
    for (const k of this.clients) k.store.finishAbandoned(c.id)
  }
  others(from: Client, f: (c: Client) => void) {
    for (const c of this.clients) if (c !== from && !c.deaf) f(c)
  }
  run(ms: number) {
    for (const end = this.now + ms; this.now < end; ) {
      this.now += 500
      for (const c of [...this.clients]) if (!c.asleep) c.pager.tick()
    }
  }
}
class Client {
  store = new StrokeStore()
  pager: SnapshotPager
  /** 書き手として働かない（古いタブなど） */
  asleep = false
  /** イベントを取りこぼしている */
  deaf = false
  private seq = 0
  constructor(
    private room: Room,
    readonly id: string,
  ) {
    this.pager = new SnapshotPager(
      this.store,
      (i, v: SnapshotPage) => {
        const raw = JSON.stringify(v)
        room.pages.set(i, raw)
        room.pageWrites++
        room.bytes += raw.length
        for (const c of room.clients) if (c !== this) c.pager.receive(i, JSON.parse(raw))
      },
      () => room.now,
    )
  }
  draw(n = 40, color = '#fff', upto = n): string {
    const sid = `${this.id}:0:${(1e12 + this.room.now).toString(36)}:${++this.seq}`
    for (let off = 0; off < upto; off += 5) {
      const pts = Array.from({ length: Math.min(5, upto - off) }, (_, i) => [(off + i) * 0.01, 1, 0]).flat()
      this.store.applySegment(sid, color, off, pts)
      this.room.others(this, (c) => c.store.applySegment(sid, color, off, pts))
    }
    if (upto === n) {
      this.store.markFinished(sid, n)
      this.room.others(this, (c) => c.store.markFinished(sid, n))
    }
    return sid
  }
  erase(sid: string) {
    this.store.remove(sid)
    this.room.others(this, (c) => c.store.remove(sid))
  }
  cut(sid: string, cuts: [number, number][]) {
    this.store.cut(sid, cuts)
    this.room.others(this, (c) => c.store.cut(sid, cuts))
  }
  clear() {
    const e = this.pager.epoch + 1
    this.pager.clear(e)
    this.room.others(this, (c) => c.pager.clear(e))
    this.pager.flush()
  }
  view(): string[] {
    return this.store.all().map((s) => `${s.sid}/${s.filled}`).sort()
  }
}
const trio = () => {
  const room = new Room()
  return { room, a: room.join('a'), b: room.join('b'), c: room.join('c') }
}

describe('同期', () => {
  test('後から入った人に、描かれた線が全部見える', () => {
    const { room, a, b, c } = trio()
    for (let i = 0; i < 30; i++) [a, b, c][i % 3].draw()
    room.run(SAVE_DELAY_MS + 1000)
    const d = room.join('d')
    expect(d.view()).toEqual(a.view())
    expect(d.view().length).toBe(30)
  })

  test('スナップショットを書くのは1人だけで、変わったページしか送らない', () => {
    const { room, a, b } = trio()
    for (let i = 0; i < 100; i++) a.draw()
    room.run(SAVE_DELAY_MS + 1000)
    room.pageWrites = room.bytes = 0
    b.draw()
    room.run(60_000)
    expect(room.pageWrites).toBe(1)
    expect(room.bytes).toBeLessThan(20_000)
  })

  test('書き手が動いていなければ、次の人が引き継ぐ', () => {
    const { room, a, b } = trio()
    a.asleep = true
    b.draw()
    room.run(SAVE_DELAY_MS + 1000)
    expect(room.pageWrites).toBe(0)
    room.run(SAVE_DELAY_MS + 1000)
    expect(room.join('d').view()).toEqual(b.view())
  })

  test('消した線は、古いスナップショットが後から届いても蘇らない', () => {
    const { room, a, b } = trio()
    const sid = a.draw()
    room.run(SAVE_DELAY_MS + 1000)
    const stale = [...room.pages].map(([i, v]) => [i, JSON.parse(v)] as const)
    b.erase(sid)
    for (const [i, v] of stale) a.pager.receive(i, v)
    expect(a.view()).toEqual([])
    room.run(SAVE_DELAY_MS + 1000)
    expect(room.join('d').view()).toEqual([])
  })

  test('全消しと行き違った古いスナップショットは無視され、消した後の線は残る', () => {
    const { room, a, b } = trio()
    for (let i = 0; i < 40; i++) b.draw()
    room.run(SAVE_DELAY_MS + 1000)
    const stale = [...room.pages].map(([i, v]) => [i, JSON.parse(v)] as const)
    b.clear()
    for (const [i, v] of stale) a.pager.receive(i, v)
    const kept = b.draw()
    room.run(20_000)
    const d = room.join('d')
    for (const k of [a, b, d]) expect(k.view()).toEqual([`${kept}/40`])
    // 後から入った人の線も、世代の食い違いで消されない
    d.draw()
    room.run(20_000)
    expect(room.join('e').view().length).toBe(2)
  })

  test('全消しより前の盤面は、見たことのない線でも取り込まない', () => {
    const { a } = trio()
    a.clear()
    a.pager.receive(3, { e: 0, s: [{ sid: 'x:0:aa:1', color: '#fff', pts: [0, 0, 0, 1, 0, 0], hueOffset: 0 }], x: [] })
    expect(a.view()).toEqual([])
  })

  test('全消しの通知を取りこぼした人も、次のスナップショットで追いつく', () => {
    const { room, a, b, c } = trio()
    a.draw()
    room.run(SAVE_DELAY_MS + 1000)
    c.deaf = true
    // 書き込みも届かなかったことにする
    const receive = c.pager.receive.bind(c.pager)
    c.pager.receive = () => {}
    b.clear()
    c.deaf = false
    c.pager.receive = receive
    expect(c.view().length).toBe(1)
    b.draw()
    room.run(SAVE_DELAY_MS + 1000)
    expect(c.view()).toEqual(a.view())
  })

  test('誰も保存していないうちの全消しも、後から入った人へ世代が伝わる', () => {
    const { room, a } = trio()
    a.clear()
    const d = room.join('d')
    expect(d.pager.epoch).toBe(a.pager.epoch)
  })

  test('全消しと描き終わりが行き違っても、全員の盤面が揃って落ち着く', () => {
    const { room, a, b, c } = trio()
    a.draw()
    b.deaf = true
    a.clear()
    b.draw() // b はまだ全消しを知らない
    b.deaf = false
    b.pager.clear(a.pager.epoch)
    room.run(60_000)
    expect(b.view()).toEqual(a.view())
    expect(c.view()).toEqual(a.view())
    expect(room.join('d').view()).toEqual(a.view())
    room.pageWrites = 0
    room.run(60_000)
    expect(room.pageWrites).toBe(0)
  })

  test('部分消しは全員の手元で同じ線に分かれる', () => {
    const { room, a, b, c } = trio()
    const sid = a.draw(40)
    b.cut(sid, [[10, 14], [30, 31]])
    expect(a.view()).toEqual([`${sid}~0-10/10`, `${sid}~14-30/16`, `${sid}~31-40/9`].sort())
    expect(b.view()).toEqual(a.view())
    expect(c.view()).toEqual(a.view())
    expect(a.store.get(`${sid}~14-30`)?.hueOffset).toBe(14)
    expect(strokeTime(`${sid}~14-30`)).toBe(strokeTime(sid))
    // 削った線をさらに端から削っても、残りは正しい位置の名前で残る
    c.cut(`${sid}~14-30`, [[0, 2]])
    c.cut(`${sid}~16-30`, [[13, 14]])
    expect(a.view()).toEqual([`${sid}~0-10/10`, `${sid}~16-29/13`, `${sid}~31-40/9`].sort())
    expect(a.store.get(`${sid}~16-29`)?.hueOffset).toBe(16)
    room.run(SAVE_DELAY_MS + 1000)
    expect(room.join('d').view()).toEqual(a.view())
  })

  test('途中から受け取った線は、スナップショットで揃った形に直る', () => {
    const { room, a } = trio()
    const sid = 'a:0:zz:1'
    a.store.applySegment(sid, '#fff', 0, [0, 1, 0, 0.01, 1, 0])
    const d = room.join('d')
    for (const k of [a, d]) k.store.applySegment(sid, '#fff', 2, [0.02, 1, 0, 0.03, 1, 0])
    for (const k of [a, d]) k.store.markFinished(sid, 4)
    expect(d.store.isComplete(sid)).toBe(false)
    room.run(SAVE_DELAY_MS + 1000)
    expect(d.store.isComplete(sid)).toBe(true)
    expect(d.store.get(sid)?.pts).toEqual(a.store.get(sid)!.pts)
  })

  test('描いている途中で抜けた人の線は確定して残る', () => {
    const { room, a, b, c } = trio()
    c.draw(40, '#fff', 20)
    room.leave(c)
    room.run(SAVE_DELAY_MS + 1000)
    expect(b.view().length).toBe(1)
    expect(room.join('d').view()).toEqual(a.view())
  })

  test('消去の通知を取りこぼした人も、次のスナップショットで追いつく', () => {
    const { room, a, b, c } = trio()
    const sid = a.draw()
    a.draw()
    room.run(SAVE_DELAY_MS + 1000)
    c.deaf = true
    b.erase(sid)
    c.deaf = false
    room.run(SAVE_DELAY_MS + 1000)
    expect(c.view()).toEqual(a.view())
  })

  test('予算を超えたら古い線から捨て、全員の盤面が揃ったまま落ち着く', () => {
    const { room, a, b, c } = trio()
    for (let i = 0; i < 320; i++) {
      room.now += 100
      ;[a, b, c][i % 3].draw(100)
      if (i % 10 === 0) for (const k of room.clients) k.pager.tick()
    }
    room.run(30_000)
    const d = room.join('d')
    for (const k of [b, c, d]) expect(k.view()).toEqual(a.view())
    expect(a.store.all().reduce((n, s) => n + s.filled, 0)).toBeLessThanOrEqual(MAX_TOTAL_POINTS)
    room.pageWrites = 0
    room.run(60_000)
    expect(room.pageWrites).toBe(0)
    expect(room.pages.size).toBeLessThanOrEqual(PAGE_COUNT)
  })

  test('壊れた入力で落ちない', () => {
    const s = new StrokeStore()
    s.applySegment(undefined as never, undefined as never, undefined as never, undefined as never)
    s.markFinished(undefined as never)
    s.merge([null, {}, { sid: 'x' }] as never)
    new SnapshotPager(s, () => {}).receive(0, { nope: 1 })
    expect(s.size).toBe(0)
  })
})
