/** 擬似サーバー＋描き続けるボットN人。ボットは本物の StrokeStore / SnapshotPager で同期する */
import { SnapshotPager } from '../src/pen/snapshot'
import { StrokeStore } from '../src/pen/store'
import { PEN_COLORS } from '../src/pen/types'
const post = (o: unknown) => (self as any).postMessage(JSON.stringify(o))
let K = 'xpen:bench'
class Bot {
  store = new StrokeStore()
  pager = new SnapshotPager(this.store, (i, v) => setState(`${K}:page:${i}`, v, this))
  sentAt = 0
  sid = ''; pts: number[] = []; sent = 0; seq = 0; phase = 'pause'; until = 0
  a = Math.random() * 6.28; cx = 0; cy = 0; cz = 0; r = 0.3
  constructor(public id: string, public color: string) {}
  ev(name: string, payload: any) {
    post({ type: 'instance-event', data: { eventName: `${K}:${name}`, payload, senderId: this.id, timestamp: Date.now() } })
    for (const b of bots) if (b !== this) b.recv(name, payload)
  }
  recv(name: string, p: any) {
    if (name === 'seg') this.store.applySegment(p.sid, p.color, p.off, p.pts, p.hueOffset)
    else if (name === 'end') this.store.markFinished(p.sid, p.n)
    else if (name === 'undo') for (const sid of p.sids) this.store.remove(sid)
    else if (name === 'cut') this.store.cut(p.sid, p.cuts)
    else if (name === 'clear') this.pager.clear(p.e)
  }
  tick(now: number, dt: number) {
    if (this.phase === 'pause') {
      if (now < this.until) return
      this.phase = 'draw'; this.until = now + 1000
      this.sid = `${this.id}:0:${now.toString(36)}:${++this.seq}`; this.pts = []; this.sent = 0
      this.cx = (Math.random() - 0.5) * 5; this.cy = 0.6 + Math.random() * 1.8; this.cz = (Math.random() - 0.5) * 2; this.r = 0.06 + Math.random() * 0.2
      return
    }
    // 0.5m/s・10mm間隔 → 50点/秒
    const n = Math.round(50 * dt)
    for (let i = 0; i < n; i++) {
      this.a += 0.01 / this.r
      const m = (v: number) => Math.round(v * 1000) / 1000
      this.pts.push(m(this.cx + Math.cos(this.a) * this.r), m(this.cy + Math.sin(this.a) * this.r), m(this.cz + i * 0.0005))
      const c = this.pts.length / 3
      if (c - this.sent >= 2 && now - this.sentAt >= 100) { this.ev('seg', { sid: this.sid, color: this.color, off: this.sent, pts: this.pts.slice(this.sent * 3), hueOffset: 0 }); this.sent = c; this.sentAt = now }
    }
    if (now >= this.until) {
      const c = this.pts.length / 3
      if (c > this.sent) this.ev('seg', { sid: this.sid, color: this.color, off: this.sent, pts: this.pts.slice(this.sent * 3), hueOffset: 0 })
      this.ev('end', { sid: this.sid, n: c })
      this.store.applySegment(this.sid, this.color, 0, this.pts); this.store.markFinished(this.sid, c)
      this.phase = 'pause'; this.until = now + 400
    }
  }
}
const bots: Bot[] = []
function setState(key: string, v: any, from: Bot | null) {
  const m = /:page:(\d+)$/.exec(key)
  if (m) for (const b of bots) if (b !== from) b.pager.receive(Number(m[1]), v)
  if (from) post({ type: 'instance-state-update', data: { eventId: key, payload: v } })
}
self.onmessage = (e: MessageEvent) => {
  const m = JSON.parse(e.data)
  if (m.type === 'start') {
    K = `xpen:${m.item}`
    const pre: any[] = []
    for (let i = 0; i * 50 < m.prefill; i++) {
      const pts: number[] = []; const cx = (Math.random() - 0.5) * 5, cy = 0.6 + Math.random() * 1.8, cz = (Math.random() - 0.5) * 2, r = 0.06 + Math.random() * 0.2
      for (let j = 0; j < 50; j++) pts.push(...[cx + Math.cos(j * 0.01 / r) * r, cy + Math.sin(j * 0.01 / r) * r, cz].map((v) => Math.round(v * 1000) / 1000))
      pre.push({ sid: `pre:${i}`, color: PEN_COLORS[i % PEN_COLORS.length], pts, hueOffset: 0 })
    }
    for (let i = 0; i < m.bots; i++) { const b = new Bot(`bot${i}`, PEN_COLORS[i % PEN_COLORS.length]); b.until = performance.now() + i * 130; bots.push(b); b.pager.rank = i }
    // 盤面が既に埋まった部屋に入ったところから始める
    for (let p = 0; p * 10 < pre.length; p++) {
      const page = { e: 0, s: pre.slice(p * 10, p * 10 + 10), x: [] }
      for (const b of bots) b.pager.receive(p, page)
      post({ type: 'instance-state-update', data: { eventId: `${K}:page:${p}`, payload: page } })
    }
    setInterval(() => bots.forEach((b) => b.pager.tick()), 1000)
    bots.forEach((b, i) => {
      post({ type: 'movement', id: b.id, mv: { position: { x: Math.sin(i) * 2, y: 0, z: 1 }, direction: { x: 0, z: 0 }, horizontalSpeed: 0, verticalSpeed: 0, rotation: { yaw: i, pitch: 0 }, isGrounded: true, isJumping: false } })
      if (i < PEN_COLORS.length) post({ type: 'instance-state-update', data: { eventId: `${K}:holder:${i}`, payload: { id: b.id, hand: 'right' } } })
    })
    let last = performance.now()
    setInterval(() => { const now = performance.now(); const dt = Math.min(0.1, (now - last) / 1000); last = now; for (const b of bots) b.tick(now, dt) }, 40)
  } else if (m.type === 'instance-state-update') setState(m.data.eventId, m.data.payload, null)
  else if (m.type === 'instance-event') for (const b of bots) b.recv(m.data.eventName.slice(K.length + 1), m.data.payload)
  else if (m.type === 'dump') post({ type: 'dump', view: bots[0]?.store.all().filter((s) => s.finished).map((s) => `${s.sid}/${s.filled}`).sort() })
}
