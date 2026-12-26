/**
 * ペンのストローク＝色付き折れ線1本。
 * pts は [x0, y0, z0, x1, y1, z1, ...] のフラット配列（ワールド座標・メートル）
 */
export interface Stroke {
  sid: string
  color: string
  pts: number[]
  /**
   * 虹ペンの色相位相オフセット（元の点単位）。部分消しで線が分割されても、
   * 残り区間が「切られる前の続き」の色から始まるようにするための基準点。
   */
  hueOffset: number
}

/** 描画中ストロークの増分同期イベント。off は点単位（floatではない）の書き込み開始位置 */
export interface SegEvent {
  sid: string
  color: string
  off: number
  pts: number[]
  /** 新規ストローク作成時のみ意味を持つ。省略時は0 */
  hueOffset?: number
}

/** 描き終わり。n は総点数（途中から受け取った人が「欠けている」と気づくため） */
export interface EndEvent {
  sid: string
  n: number
}

/** 線の削除（Undo・消しゴム・色別Clear） */
export interface RemoveEvent {
  sids: string[]
}

/**
 * 部分消し。消した点の範囲 [開始, 終了) だけを送り、分割は各自が同じ規則で行う
 * （残った線を丸ごと送り直すと、消しゴムで掃く間ずっと数百KB/秒が全員へ流れる）
 */
export interface CutEvent {
  sid: string
  cuts: [number, number][]
}

/** 全消し。e は世代番号（行き違いの古いスナップショットが線を蘇らせないため） */
export interface ClearEvent {
  e: number
}

/**
 * これ以上手が動いたら点を打つ（メートル）。
 * 本家QvPenはTrailRenderer minVertexDistance=2µm＝実質毎フレーム打点の力技で滑らかさを
 * 出している（プレハブ実測）。こちらは10mm間隔＋描画側Catmull-Rom補間で
 * 同等の見た目を少ない同期帯域で得る方針。
 */
export const MIN_SEGMENT = 0.01
/** 1ストロークの最大点数 */
export const MAX_POINTS_PER_STROKE = 2000
/** インスタンス全体で保持する合計点数の予算（超えたら古いストロークから捨てる） */
export const MAX_TOTAL_POINTS = 20000
/** 描いている途中の線を送る間隔（ミリ秒）。1人あたり毎秒10通が上限になる */
export const SEG_INTERVAL_MS = 100
/** デスクトップモードの描画距離（カメラ前方・メートル） */
export const DESKTOP_DRAW_DISTANCE = 1.2

/** 虹ペンの色識別子（線を虹色グラデーションで描く） */
export const RAINBOW = 'rainbow'

/** QvPen準拠の15本（14色＋虹） */
export const PEN_COLORS: readonly string[] = [
  '#111111',
  '#e53935',
  '#fb8c00',
  '#fdd835',
  '#9ccc65',
  '#43a047',
  '#26a69a',
  '#26c6da',
  '#42a5f5',
  '#1f4fd8',
  '#8e24aa',
  '#d500f9',
  '#f06292',
  '#ffffff',
  RAINBOW,
]

/** 座標をmm精度に丸める（同期ペイロード削減） */
export function roundMm(v: number): number {
  return Math.round(v * 1000) / 1000
}
