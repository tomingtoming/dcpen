import {
  BoxGeometry,
  BufferGeometry,
  CanvasTexture,
  Color,
  ConeGeometry,
  CylinderGeometry,
  Euler,
  Float32BufferAttribute,
  LinearFilter,
  LinearMipmapLinearFilter,
  Matrix4,
  MeshBasicMaterial,
  MeshStandardMaterial,
  SRGBColorSpace,
  Vector3,
} from 'three'
import { RAINBOW } from './types'

/**
 * ラックの造形をまとめて1枚のメッシュにする。
 *
 * 部品ごとにメッシュを分けると、誰も描いていないラック1台だけで描画が200回近くになり、
 * 居合わせた全員が毎フレーム払う（VRは両目で倍）。質感の違いは頂点属性 surf で持たせ、
 * 材質1つ・描画1回で出す。
 */

export interface Part {
  geometry: BufferGeometry
  matrix: Matrix4
  color: string
  /** 自発光の強さ（色は color と同じ） */
  glow?: number
  roughness?: number
  metalness?: number
}

export function mergeParts(parts: Part[]): BufferGeometry {
  const pos: number[] = []
  const nor: number[] = []
  const col: number[] = []
  const surf: number[] = []
  const index: number[] = []
  const v = new Vector3()
  const c = new Color()
  for (const { geometry, matrix, color, glow = 0, roughness = 1, metalness = 0 } of parts) {
    const base = pos.length / 3
    const p = geometry.getAttribute('position')
    const n = geometry.getAttribute('normal')
    c.set(color)
    for (let i = 0; i < p.count; i++) {
      v.fromBufferAttribute(p, i).applyMatrix4(matrix)
      pos.push(v.x, v.y, v.z)
      // 部品の行列は回転と平行移動だけなので、法線にもそのまま掛けられる
      v.fromBufferAttribute(n, i).transformDirection(matrix)
      nor.push(v.x, v.y, v.z)
      col.push(c.r, c.g, c.b)
      surf.push(glow, roughness, metalness)
    }
    const ix = geometry.getIndex()
    if (ix) for (let i = 0; i < ix.count; i++) index.push(base + ix.getX(i))
  }
  const out = new BufferGeometry()
  out.setAttribute('position', new Float32BufferAttribute(pos, 3))
  out.setAttribute('normal', new Float32BufferAttribute(nor, 3))
  out.setAttribute('color', new Float32BufferAttribute(col, 3))
  out.setAttribute('surf', new Float32BufferAttribute(surf, 3))
  out.setIndex(index)
  return out
}

/** mergeParts の形状専用の材質（全ラックで共有） */
export const rackMaterial = /* @__PURE__ */ (() => {
  const m = new MeshStandardMaterial({ vertexColors: true })
  m.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec3 surf;\nvarying vec3 vSurf;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvSurf = surf;')
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vSurf;')
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = vSurf.y;')
      .replace('#include <metalnessmap_fragment>', 'float metalnessFactor = vSurf.z;')
      .replace('#include <emissivemap_fragment>', 'totalEmissiveRadiance = vColor.rgb * vSurf.x;')
  }
  m.customProgramCacheKey = () => 'dcpen-rack'
  return m
})()

/** 当たり判定だけの材質。material.visible=false は描画されず、レイキャストには当たる */
export const hitMaterial = /* @__PURE__ */ new MeshBasicMaterial({ visible: false })

const at = (x: number, y: number, z: number, rx = 0) =>
  new Matrix4().makeRotationFromEuler(new Euler(rx, 0, 0)).setPosition(x, y, z)

const LEAD = /* @__PURE__ */ new ConeGeometry(0.0045, 0.015, 8)
const WOOD = /* @__PURE__ */ new ConeGeometry(0.013, 0.034, 6)
const SHAFT = /* @__PURE__ */ new CylinderGeometry(0.012, 0.012, 0.288, 6)
const STRIPE = /* @__PURE__ */ new CylinderGeometry(0.012, 0.012, 0.048, 6)
const ERASER = /* @__PURE__ */ new CylinderGeometry(0.05, 0.05, 0.07, 6)

/** 虹ペンの軸の縞 */
const RAINBOW_STRIPES = ['#e53935', '#fb8c00', '#fdd835', '#43a047', '#1e88e5', '#8e24aa']

/** 暗いワールドでも見つけられるように、軸と消しゴムをわずかに光らせる */
const BODY_GLOW = 0.3

/** 鉛筆の造形（QvPenの見た目準拠）。原点がペン先、+Z方向へ軸が伸びる */
export function pencilParts(color: string): Part[] {
  const lead = color === RAINBOW ? '#ffffff' : color
  const parts: Part[] = [
    { geometry: LEAD, matrix: at(0, 0, 0.007, -Math.PI / 2), color: lead, glow: 1.8 },
    { geometry: WOOD, matrix: at(0, 0, 0.031, -Math.PI / 2), color: '#d8bb90', glow: BODY_GLOW, roughness: 0.85 },
  ]
  if (color === RAINBOW) {
    RAINBOW_STRIPES.forEach((c, i) =>
      parts.push({
        geometry: STRIPE,
        matrix: at(0, 0, 0.072 + 0.048 * i, Math.PI / 2),
        color: c,
        glow: BODY_GLOW,
        roughness: 0.6,
      }),
    )
  } else {
    parts.push({ geometry: SHAFT, matrix: at(0, 0, 0.192, Math.PI / 2), color, glow: BODY_GLOW, roughness: 0.6 })
  }
  return parts
}

/** 消しゴムの造形（六角の塊・原点中心） */
export function eraserParts(color: string): Part[] {
  return [
    { geometry: ERASER, matrix: at(0, 0, 0, Math.PI / 2), color, glow: BODY_GLOW, roughness: 0.5, metalness: 0.1 },
  ]
}

export function boxPart(
  size: [number, number, number],
  position: [number, number, number],
  color: string,
  glow: number,
): Part {
  return { geometry: new BoxGeometry(...size), matrix: at(...position), color, glow }
}

/** 部品一式を動かす */
export function placeParts(parts: Part[], matrix: Matrix4): Part[] {
  return parts.map((p) => ({ ...p, matrix: matrix.clone().multiply(p.matrix) }))
}

/** 手に持つ・空中に浮かぶときの1本ぶんの形状（同じ色なら使い回す） */
const toolCache = new Map<string, BufferGeometry>()
export function toolGeometry(kind: 'pen' | 'eraser', color: string): BufferGeometry {
  const key = `${kind}|${color}`
  let g = toolCache.get(key)
  if (!g) {
    g = mergeParts(kind === 'pen' ? pencilParts(color) : eraserParts(color))
    toolCache.set(key, g)
  }
  return g
}

export interface Label {
  text: string
  /** 文字の中心 */
  position: [number, number, number]
  /** 文字の大きさ（メートル） */
  fontSize: number
}

const LABEL_FONT_PX = 72
const LABEL_ROW_PX = 104
const LABEL_FONT = `800 ${LABEL_FONT_PX}px Roboto, "Noto Sans", "Helvetica Neue", Arial, sans-serif`

/** ラベル全部を、文字の種類ごとに1回だけ描いた画像と1枚のメッシュにする */
export function buildLabels(labels: Label[]): { geometry: BufferGeometry; material: MeshBasicMaterial } {
  const texts = [...new Set(labels.map((l) => l.text))]
  const canvas = document.createElement('canvas')
  canvas.width = 512
  canvas.height = 1024
  const ctx = canvas.getContext('2d')
  const widths = new Map<string, number>()
  if (ctx) {
    ctx.font = LABEL_FONT
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.lineJoin = 'round'
    ctx.fillStyle = ctx.strokeStyle = '#ffffff'
    // 小さく映ると細い線から痩せて暗くなるので、少し太らせておく
    ctx.lineWidth = LABEL_FONT_PX * 0.04
    texts.forEach((t, i) => {
      const y = LABEL_ROW_PX * (i + 0.5)
      ctx.strokeText(t, canvas.width / 2, y)
      ctx.fillText(t, canvas.width / 2, y)
      widths.set(t, Math.min(canvas.width, ctx.measureText(t).width + LABEL_FONT_PX * 0.4))
    })
  }
  const map = new CanvasTexture(canvas)
  map.colorSpace = SRGBColorSpace
  map.minFilter = LinearMipmapLinearFilter
  map.magFilter = LinearFilter
  map.anisotropy = 4

  const pos: number[] = []
  const uv: number[] = []
  const index: number[] = []
  for (const { text, position, fontSize } of labels) {
    const w = widths.get(text) ?? canvas.width
    const row = texts.indexOf(text)
    const hw = ((w / LABEL_FONT_PX) * fontSize) / 2
    const hh = ((LABEL_ROW_PX / LABEL_FONT_PX) * fontSize) / 2
    const u0 = 0.5 - w / canvas.width / 2
    const u1 = 0.5 + w / canvas.width / 2
    const v1 = 1 - (row * LABEL_ROW_PX) / canvas.height
    const v0 = 1 - ((row + 1) * LABEL_ROW_PX) / canvas.height
    const b = pos.length / 3
    const [x, y, z] = position
    pos.push(x - hw, y - hh, z, x + hw, y - hh, z, x + hw, y + hh, z, x - hw, y + hh, z)
    uv.push(u0, v0, u1, v0, u1, v1, u0, v1)
    index.push(b, b + 1, b + 2, b, b + 2, b + 3)
  }
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new Float32BufferAttribute(pos, 3))
  geometry.setAttribute('uv', new Float32BufferAttribute(uv, 2))
  geometry.setIndex(index)
  return { geometry, material: new MeshBasicMaterial({ map, transparent: true, depthWrite: false }) }
}
