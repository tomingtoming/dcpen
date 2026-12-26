import { Color } from 'three'
import { RAINBOW } from './types'

/**
 * 点列を滑らかな線分列へ変換する（描画専用。同期・保存・消しゴム判定は元の点列のまま）。
 *
 * three の CatmullRomCurve3('centripetal') と同じ式で1区間を4分割したあと、
 * 直線とみなせる所の頂点を間引く。10mm間隔の手書き線はほとんどがほぼ直線なので、
 * 見た目を変えずに頂点が大きく減る。
 */

const DIV = 4
/** 間引いてよいずれ（メートル）。線の太さの数分の一なので見えない */
const TOLERANCE = 0.0004
/** この点数ごとに必ず頂点を置いて確定する＝描いている途中の線は末尾だけ計算し直せばよい */
const BLOCK = 32
/** 1本の線分が飛ばしてよい分割点の上限。虹は色の変わり目が粗くならないよう短くする */
const MAX_RUN = 40
const MAX_RUN_RAINBOW = 8
/** 虹の色相の進み（元の1点＝10mmあたり。約1.33周/m） */
const HUE_PER_POINT = 0.02 * (0.01 / 0.015)

const _c = new Color()
const _sample = new Float32Array((BLOCK * DIV + 1) * 3)

/** 線分1本＝始点xyz・終点xyz。色も同じ並び */
export class Tessellation {
  positions = new Float32Array(6 * 64)
  colors = new Float32Array(6 * 64)
  /** 線分の数 */
  count = 0
  private sealedPoint = 0
  private sealedCount = 0
  private rgb: [number, number, number] | null

  constructor(
    color: string,
    private hueOffset: number,
  ) {
    if (color === RAINBOW) this.rgb = null
    else {
      _c.set(color)
      this.rgb = [_c.r, _c.g, _c.b]
    }
  }

  update(raw: number[], filled: number): void {
    const pts = raw.length === filled * 3 ? raw : compact(raw)
    const n = Math.floor(pts.length / 3)
    // 穴あきの線は後から途中が埋まり得るので、確定させずに毎回全部やり直す
    if (pts !== raw) {
      this.sealedPoint = 0
      this.sealedCount = 0
    }
    this.count = this.sealedCount
    for (let b = this.sealedPoint; b < n - 1; b += BLOCK) {
      const end = Math.min(b + BLOCK, n - 1)
      this.block(pts, n, b, end)
      // 次の点まで揃っている区間は、これ以上点が増えても形が変わらない
      if (pts === raw && end === b + BLOCK && end < n - 1) {
        this.sealedPoint = end
        this.sealedCount = this.count
      }
    }
  }

  private block(pts: number[], n: number, from: number, to: number): void {
    const m = (to - from) * DIV
    for (let i = from; i < to; i++) sampleSpan(pts, n, i, (i - from) * DIV)
    for (let k = 0; k < 3; k++) _sample[m * 3 + k] = pts[to * 3 + k]

    const maxRun = this.rgb ? MAX_RUN : MAX_RUN_RAINBOW
    let a = 0
    while (a < m) {
      let b = a + 1
      while (b < m && b + 1 - a <= maxRun && isStraight(a, b + 1)) b++
      this.push(a, b, from)
      a = b
    }
  }

  private push(a: number, b: number, from: number): void {
    const o = this.count * 6
    if (o + 6 > this.positions.length) {
      this.positions = grow(this.positions)
      this.colors = grow(this.colors)
    }
    for (let k = 0; k < 3; k++) {
      this.positions[o + k] = _sample[a * 3 + k]
      this.positions[o + 3 + k] = _sample[b * 3 + k]
    }
    this.paint(o, from + a / DIV)
    this.paint(o + 3, from + b / DIV)
    this.count++
  }

  private paint(o: number, point: number): void {
    if (this.rgb) {
      this.colors.set(this.rgb, o)
      return
    }
    _c.setHSL(((point + this.hueOffset) * HUE_PER_POINT) % 1, 1, 0.6)
    this.colors[o] = _c.r
    this.colors[o + 1] = _c.g
    this.colors[o + 2] = _c.b
  }
}

function grow(a: Float32Array<ArrayBuffer>): Float32Array<ArrayBuffer> {
  const b = new Float32Array(a.length * 2)
  b.set(a)
  return b
}

/** 未着の穴を詰める */
function compact(raw: number[]): number[] {
  const out: number[] = []
  for (let i = 0; i + 2 < raw.length; i += 3) {
    if (raw[i] === undefined) continue
    out.push(raw[i], raw[i + 1], raw[i + 2])
  }
  return out
}

/** 標本 a..b の間がすべて直線 a-b から TOLERANCE 以内か */
function isStraight(a: number, b: number): boolean {
  const s = _sample
  const ax = s[a * 3]
  const ay = s[a * 3 + 1]
  const az = s[a * 3 + 2]
  const dx = s[b * 3] - ax
  const dy = s[b * 3 + 1] - ay
  const dz = s[b * 3 + 2] - az
  const len2 = dx * dx + dy * dy + dz * dz
  for (let i = a + 1; i < b; i++) {
    const px = s[i * 3] - ax
    const py = s[i * 3 + 1] - ay
    const pz = s[i * 3 + 2] - az
    const t = len2 > 0 ? Math.min(1, Math.max(0, (px * dx + py * dy + pz * dz) / len2)) : 0
    const ex = px - dx * t
    const ey = py - dy * t
    const ez = pz - dz * t
    if (ex * ex + ey * ey + ez * ez > TOLERANCE * TOLERANCE) return false
  }
  return true
}

/** 区間 i→i+1 を DIV 分割して _sample の at 番目から書く（終点は書かない） */
function sampleSpan(p: number[], n: number, i: number, at: number): void {
  const i1 = i * 3
  const i2 = i1 + 3
  const x1 = p[i1]
  const y1 = p[i1 + 1]
  const z1 = p[i1 + 2]
  const x2 = p[i2]
  const y2 = p[i2 + 1]
  const z2 = p[i2 + 2]
  // 端は隣の区間を折り返して延長する（CatmullRomCurve3 と同じ扱い）
  const h = i > 0
  const x0 = h ? p[i1 - 3] : 2 * x1 - x2
  const y0 = h ? p[i1 - 2] : 2 * y1 - y2
  const z0 = h ? p[i1 - 1] : 2 * z1 - z2
  const t = i + 2 < n
  const x3 = t ? p[i2 + 3] : 2 * x2 - x1
  const y3 = t ? p[i2 + 4] : 2 * y2 - y1
  const z3 = t ? p[i2 + 5] : 2 * z2 - z1

  let d0 = dist4(x0 - x1, y0 - y1, z0 - z1)
  let d1 = dist4(x1 - x2, y1 - y2, z1 - z2)
  let d2 = dist4(x2 - x3, y2 - y3, z2 - z3)
  if (d1 < 1e-4) d1 = 1
  if (d0 < 1e-4) d0 = d1
  if (d2 < 1e-4) d2 = d1

  spanAxis(x0, x1, x2, x3, d0, d1, d2, at * 3)
  spanAxis(y0, y1, y2, y3, d0, d1, d2, at * 3 + 1)
  spanAxis(z0, z1, z2, z3, d0, d1, d2, at * 3 + 2)
}

/** 距離の平方根（距離²の1/4乗） */
function dist4(x: number, y: number, z: number): number {
  return Math.sqrt(Math.sqrt(x * x + y * y + z * z))
}

function spanAxis(
  p0: number,
  p1: number,
  p2: number,
  p3: number,
  d0: number,
  d1: number,
  d2: number,
  o: number,
): void {
  const t1 = ((p1 - p0) / d0 - (p2 - p0) / (d0 + d1) + (p2 - p1) / d1) * d1
  const t2 = ((p2 - p1) / d1 - (p3 - p1) / (d1 + d2) + (p3 - p2) / d2) * d1
  const c2 = -3 * p1 + 3 * p2 - 2 * t1 - t2
  const c3 = 2 * p1 - 2 * p2 + t1 + t2
  for (let j = 0; j < DIV; j++) {
    const t = j / DIV
    _sample[o + j * 3] = p1 + t * (t1 + t * (c2 + t * c3))
  }
}
