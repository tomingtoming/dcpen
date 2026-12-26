import { describe, expect, test } from 'bun:test'
import { CatmullRomCurve3, Vector3 } from 'three'
import { Tessellation } from '../src/pen/tessellate'

/** 手書きらしい、曲率も間隔もばらつく点列 */
function scribble(n: number, seed = 1): number[] {
  const out: number[] = []
  let x = 0
  let y = 1
  let z = 0
  let a = seed
  for (let i = 0; i < n; i++) {
    a += Math.sin(i * 0.21 + seed) * 0.7
    const step = 0.01 + 0.006 * Math.abs(Math.sin(i * 1.7))
    x += Math.cos(a) * step
    y += Math.sin(a) * step
    z += Math.sin(i * 0.1) * 0.002
    out.push(x, y, z)
  }
  return out
}
const vertices = (t: Tessellation) => {
  const p = t.positions
  const out = [new Vector3(p[0], p[1], p[2])]
  for (let i = 0; i < t.count; i++) out.push(new Vector3(p[i * 6 + 3], p[i * 6 + 4], p[i * 6 + 5]))
  return out
}
const distance = (p: Vector3, line: Vector3[]) => {
  let best = Infinity
  for (let i = 0; i + 1 < line.length; i++) {
    const d = line[i + 1].clone().sub(line[i])
    const t = Math.min(1, Math.max(0, p.clone().sub(line[i]).dot(d) / (d.lengthSq() || 1)))
    best = Math.min(best, p.distanceTo(line[i].clone().addScaledVector(d, t)))
  }
  return best
}

describe('線の組み立て', () => {
  test('従来の曲線（three の CatmullRomCurve3・4分割）から0.5mm以上ずれない', () => {
    for (const seed of [1, 2, 3]) {
      const raw = scribble(150, seed)
      const v: Vector3[] = []
      for (let i = 0; i < raw.length; i += 3) v.push(new Vector3(raw[i], raw[i + 1], raw[i + 2]))
      const old = new CatmullRomCurve3(v, false, 'centripetal').getPoints((v.length - 1) * 4)
      const t = new Tessellation('#ffffff', 0)
      t.update(raw, 150)
      const now = vertices(t)
      expect(Math.max(...old.map((p) => distance(p, now)))).toBeLessThan(0.0005)
      expect(now.at(-1)!.distanceTo(v.at(-1)!)).toBeLessThan(1e-5)
      expect(t.count).toBeLessThan((v.length - 1) * 4)
    }
  })

  test('少しずつ伸ばしても、一度に組み立てても同じ形・同じ色になる', () => {
    for (const color of ['#e53935', 'rainbow']) {
      const raw = scribble(201)
      const once = new Tessellation(color, 7)
      once.update(raw, 201)
      const grown = new Tessellation(color, 7)
      const pts: number[] = []
      for (let i = 0; i < 201; i++) {
        pts.push(...raw.slice(i * 3, i * 3 + 3))
        if (i % 3 === 0 || i === 200) grown.update(pts, i + 1)
      }
      expect(grown.count).toBe(once.count)
      const n = once.count * 6
      expect([...grown.positions.subarray(0, n)]).toEqual([...once.positions.subarray(0, n)])
      expect([...grown.colors.subarray(0, n)]).toEqual([...once.colors.subarray(0, n)])
    }
  })

  test('未着の穴があっても線になり、埋まれば正しい形に戻る', () => {
    const raw = scribble(80)
    const holed = raw.slice()
    for (let i = 60; i < 90; i++) delete holed[i]
    const t = new Tessellation('#fff', 0)
    t.update(holed, 70)
    expect(t.count).toBeGreaterThan(0)
    expect([...t.positions.subarray(0, t.count * 6)].every(Number.isFinite)).toBe(true)
    t.update(raw, 80)
    const full = new Tessellation('#fff', 0)
    full.update(raw, 80)
    expect([...t.positions.subarray(0, t.count * 6)]).toEqual([...full.positions.subarray(0, full.count * 6)])
  })
})
