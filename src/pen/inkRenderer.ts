import {
  Box3,
  DynamicDrawUsage,
  Group,
  InstancedInterleavedBuffer,
  InterleavedBufferAttribute,
  Mesh,
  Sphere,
  Vector3,
} from 'three'
import { LineMaterial, LineSegmentsGeometry } from 'three-stdlib'
import type { StrokeStore } from './store'
import { Tessellation } from './tessellate'

/**
 * 全ストロークの描画。Reactを通さず、線をまとめて少ない描画回数で出す。
 *
 * 線1本＝メッシュ1個だと、書き込むほど描画回数が増えて全員のフレームが落ちる。
 * 描き終わった線は大きな束（Batch）へ詰め、描いている途中の線だけ別の束で毎回詰め直す。
 */

/** 線の太さ（px） */
const LINE_WIDTH = 4
/** 1束に入れる線分の数 */
const BATCH_SEGMENTS = 2048
/** 1フレームで線の組み立てに使ってよい時間。入室直後に全部の線が届いても画を止めない */
const BUDGET_MS = 4

interface Slot {
  start: number
  count: number
}

/** 太線の束＝1回の描画。色は頂点色で持つので何色混ざっても1回で済む */
class Batch {
  readonly mesh: Mesh
  count = 0
  readonly slots = new Map<string, Slot>()
  private geometry = new LineSegmentsGeometry()
  private positions: InstancedInterleavedBuffer
  private colors: InstancedInterleavedBuffer
  private box = new Box3()

  constructor(
    material: LineMaterial,
    readonly capacity: number,
  ) {
    this.positions = new InstancedInterleavedBuffer(new Float32Array(capacity * 6), 6, 1)
    this.colors = new InstancedInterleavedBuffer(new Float32Array(capacity * 6), 6, 1)
    this.positions.setUsage(DynamicDrawUsage)
    this.colors.setUsage(DynamicDrawUsage)
    const g = this.geometry
    g.setAttribute('instanceStart', new InterleavedBufferAttribute(this.positions, 3, 0))
    g.setAttribute('instanceEnd', new InterleavedBufferAttribute(this.positions, 3, 3))
    g.setAttribute('instanceColorStart', new InterleavedBufferAttribute(this.colors, 3, 0))
    g.setAttribute('instanceColorEnd', new InterleavedBufferAttribute(this.colors, 3, 3))
    g.instanceCount = 0
    g.boundingSphere = new Sphere()
    this.mesh = new Mesh(g, material)
    this.mesh.matrixAutoUpdate = false
    // 線はポインタ操作の対象ではない。束ごと当たり判定に掛けると無駄に重い
    this.mesh.raycast = () => {}
  }

  get room(): number {
    return this.capacity - this.count
  }

  append(sid: string, t: Tessellation): void {
    const start = this.count
    this.positions.array.set(t.positions.subarray(0, t.count * 6), start * 6)
    this.colors.array.set(t.colors.subarray(0, t.count * 6), start * 6)
    this.slots.set(sid, { start, count: t.count })
    this.count += t.count
    this.commit(start, start)
  }

  /** 線を抜いて前へ詰める */
  remove(sids: Iterable<string>): void {
    let from = this.count
    for (const sid of sids) {
      const slot = this.slots.get(sid)
      if (!slot) continue
      from = Math.min(from, slot.start)
      this.slots.delete(sid)
    }
    let at = 0
    for (const slot of this.slots.values()) {
      if (slot.start !== at) {
        for (const b of [this.positions, this.colors]) {
          b.array.copyWithin(at * 6, slot.start * 6, (slot.start + slot.count) * 6)
        }
        slot.start = at
      }
      at += slot.count
    }
    this.count = at
    this.box.makeEmpty()
    this.commit(from, 0)
  }

  reset(): void {
    this.slots.clear()
    this.count = 0
    this.box.makeEmpty()
    this.geometry.instanceCount = 0
    this.mesh.visible = false
  }

  /** uploadFrom 番目以降の線分をGPUへ送り、boxFrom 番目以降で包含球を広げる */
  private commit(uploadFrom: number, boxFrom: number): void {
    const g = this.geometry
    g.instanceCount = this.count
    this.mesh.visible = this.count > 0
    if (this.count === 0) return
    if (this.count > uploadFrom) {
      for (const b of [this.positions, this.colors]) {
        b.addUpdateRange(uploadFrom * 6, (this.count - uploadFrom) * 6)
        b.needsUpdate = true
      }
    }
    const a = this.positions.array
    for (let i = boxFrom * 6; i < this.count * 6; i += 3) this.box.expandByPoint(_v.set(a[i], a[i + 1], a[i + 2]))
    this.box.getBoundingSphere(g.boundingSphere!)
    // 太さのぶん、視界の縁で早く消えないように
    g.boundingSphere!.radius += 0.05
  }

  dispose(): void {
    this.mesh.removeFromParent()
    this.geometry.dispose()
  }
}

const _v = new Vector3()

export class InkRenderer {
  readonly group = new Group()
  private material = new LineMaterial({ linewidth: LINE_WIDTH, vertexColors: true })
  private batches: Batch[] = []
  private batchOf = new Map<string, Batch>()
  /** 描いている途中の線 */
  private active = new Map<string, Tessellation>()
  private live: Batch | null = null

  constructor(private store: StrokeStore) {
    this.group.name = 'dcpen-ink'
    this.group.matrixAutoUpdate = false
  }

  /** 毎フレーム呼ぶ。変わった線が無ければ何もしない */
  sync(width: number, height: number): void {
    this.material.resolution.set(width, height)
    const { touched } = this.store
    if (touched.size === 0) return

    const deadline = performance.now() + BUDGET_MS
    const removals = new Map<Batch, string[]>()
    const placements: [string, Tessellation][] = []
    let liveChanged = false
    for (const sid of touched) {
      touched.delete(sid)
      const placed = this.batchOf.get(sid)
      if (placed) {
        const list = removals.get(placed)
        if (list) list.push(sid)
        else removals.set(placed, [sid])
        this.batchOf.delete(sid)
      }
      const s = this.store.get(sid)
      if (!s || s.finished) {
        if (this.active.delete(sid)) liveChanged = true
        if (s) {
          const t = new Tessellation(s.color, s.hueOffset)
          t.update(s.pts, s.filled)
          if (t.count > 0) placements.push([sid, t])
        }
      } else {
        let t = this.active.get(sid)
        if (!t) {
          t = new Tessellation(s.color, s.hueOffset)
          this.active.set(sid, t)
        }
        t.update(s.pts, s.filled)
        liveChanged = true
      }
      if (performance.now() > deadline) break
    }

    // 抜く→入れるの順。抜いた空きに入れ直せる
    for (const [batch, sids] of removals) batch.remove(sids)
    for (const [sid, t] of placements) this.place(sid, t)
    this.batches = this.batches.filter((b) => {
      if (b.count > 0) return true
      b.dispose()
      return false
    })
    if (liveChanged) this.packLive()
  }

  /** 描き終わった線を束へ入れる */
  private place(sid: string, t: Tessellation): void {
    let batch = this.batches.find((b) => b.room >= t.count)
    if (!batch) {
      batch = new Batch(this.material, Math.max(BATCH_SEGMENTS, t.count))
      this.batches.push(batch)
      this.group.add(batch.mesh)
    }
    batch.append(sid, t)
    this.batchOf.set(sid, batch)
  }

  private packLive(): void {
    let need = 0
    for (const t of this.active.values()) need += t.count
    if (!this.live || this.live.capacity < need) {
      this.live?.dispose()
      this.live = new Batch(this.material, Math.max(BATCH_SEGMENTS, need * 2))
      this.group.add(this.live.mesh)
    }
    this.live.reset()
    for (const [sid, t] of this.active) if (t.count > 0) this.live.append(sid, t)
  }

  /** 破棄。このあと sync を呼べば、store.touched に入っている線から組み立て直せる */
  dispose(): void {
    for (const b of this.batches) b.dispose()
    this.live?.dispose()
    this.live = null
    this.batches = []
    this.batchOf.clear()
    this.active.clear()
    this.material.dispose()
    this.group.removeFromParent()
  }
}
