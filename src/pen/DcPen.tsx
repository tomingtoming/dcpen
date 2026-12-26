import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MutableRefObject } from 'react'
import { createPortal, useFrame, useThree } from '@react-three/fiber'
import { Euler, Group, Matrix4, Mesh, Quaternion, Raycaster, Vector2, Vector3 } from 'three'
import type { Camera, Object3D } from 'three'
import {
  Interactable,
  LAYERS,
  useInstanceEvent,
  useInstanceState,
  useUsers,
  useXRift,
} from '@xrift/world-components'
import { XRGrabProvider, useGrabbable } from 'xrift-grab'
import type { Hand } from 'xrift-grab'
import { InkRenderer } from './inkRenderer'
import { desktopHandApprox, handToWorld, handWorldQuaternion } from './math'
import {
  boxPart,
  buildLabels,
  eraserParts,
  hitMaterial,
  mergeParts,
  pencilParts,
  placeParts,
  rackMaterial,
  toolGeometry,
} from './rackModel'
import type { Label, Part } from './rackModel'
import { PAGE_COUNT, SnapshotPager } from './snapshot'
import type { SnapshotPage } from './snapshot'
import { StrokeStore } from './store'
import type { InkStroke } from './store'
import {
  DESKTOP_DRAW_DISTANCE,
  MAX_POINTS_PER_STROKE,
  MIN_SEGMENT,
  PEN_COLORS,
  RAINBOW,
  SEG_INTERVAL_MS,
  roundMm,
} from './types'
import type { ClearEvent, CutEvent, EndEvent, RemoveEvent, SegEvent, Stroke } from './types'

/**
 * ペンラック — QvPen準拠の空間らくがきペン（アイテム版）。
 * Spinward/toming工房の「航海日誌」(ワールド埋め込み版v18)からの移植。
 * アイテム版の差分＝①同期キーは設置ごとの `syncId`（`xpen:<itemId>`）で名前空間分離
 * ②設置は任意の位置・向きなので、ラック定位置のワールド姿勢は不可視アンカーの実測で取る。
 *
 * 本家QvPen(BOOTH 1555789 / github.com/ureishi/QvPen)の実装を読んで仕様を合わせている:
 * - 鉛筆型の色ペン14本＋虹ペンが空中のラックに並ぶ。各ペンの上=Respawn・下=その色のClear
 * - VR: **左右どちらの手でも**グリップ(握る)で掴む。**片手1本＝両手で2本同時持ち可**。
 *   掴んだ瞬間の相対姿勢のまま手にくっつく（縦持ち・横持ち自由＝VRC Pickup相当）。
 *   グリップを離すとその場の空中に浮いて留まる
 * - 持ち手のトリガーで描く。**トリガー2回(0.2秒以内)で消しゴムモード**＝ペン先が球になり、
 *   触れた部分だけ削る**部分消し**（線は残り部分に分割される。本家に無い独自拡張）
 * - 消しゴム3個: 掴んでトリガーを押しながら線に当てると**その線1本を消す**
 *   （本家ソース実測: 消しゴムはink IDごと消す＝線1本単位。こちらが本家準拠）
 * - 左パネル: Undo(自分の線) / Clear All / All Reset(ぜんぶ片づける)。ボタンはラベル常時表示
 * - デスクトップ: クリックで持つ/戻す・左長押しで描く（キーボードは本体が独占するため使えない）
 * 線はインスタンスが生きている限り残る（ラック自体は「置いた人」の退出で消える＝アイテムの宿命）。
 */

const COLOR_NAMES = [
  '黒',
  '赤',
  'オレンジ',
  '黄',
  '黄緑',
  '緑',
  'エメラルド',
  'シアン',
  '水色',
  '青',
  '紫',
  'マゼンタ',
  'ピンク',
  '白',
  '虹',
]

/** 消しゴム（QvPenは3個） */
const ERASER_COLORS = ['#8e4a5b', '#3f8f6a', '#3f6ba0']

/** グリップで掴める距離（手からペンまで・メートル） */
const GRAB_RADIUS = 0.45
/** 消しゴム(オブジェクト)の有効半径＝線1本単位で消す（QvPenのSphereCollider相当） */
const ERASE_RADIUS = 0.07
/** ペン先消しゴムモードの半径＝**部分消し**（触れた点だけ削って線を分割する） */
const PARTIAL_ERASE_RADIUS = 0.04
/** トリガー/クリックのダブルクリック判定（QvPen: clickTimeInterval = 0.2s） */
const DOUBLE_CLICK_MS = 200
/** dev環境の自動テスト用フック。本番では渡されない */
export interface DcPenDebugApi {
  undo: () => void
  clear: () => void
  strokeCount: () => number
  strokeColors: () => string[]
  /** 完成形ストロークの直接投入（サムネイル撮影・自動テストの舞台設営用） */
  inject: (strokes: Stroke[]) => void
}

export interface DcPenProps {
  /** 設置位置 */
  position?: [number, number, number]
  /** Y回転（ラック正面は+Z） */
  rotationY?: number
  /** 同期キーの名前空間。1ワールド/1インスタンスに複数置くときは変えること */
  syncId?: string
  debugApi?: (api: DcPenDebugApi) => void
}

/** user-left イベントのペイロード形が非公開なので防御的に取り出す */
function extractUserId(d: unknown): string | null {
  if (typeof d === 'string') return d
  if (d && typeof d === 'object') {
    const o = d as Record<string, unknown>
    for (const k of ['id', 'socketId', 'userId']) {
      const v = o[k]
      if (typeof v === 'string') return v
    }
  }
  return null
}

/** 持ち主情報。手も同期し、リモート表示でどちらの手に付けるかを決める */
interface HolderInfo {
  id: string
  hand: Hand
}

/** 旧形式(文字列)や欠損に耐える正規化 */
function normHolder(v: unknown): HolderInfo | null {
  if (!v) return null
  if (typeof v === 'string') return { id: v, hand: 'right' }
  const o = v as { id?: unknown; hand?: unknown }
  if (typeof o.id === 'string') return { id: o.id, hand: o.hand === 'left' ? 'left' : 'right' }
  return null
}

/**
 * カスタムイベントの送受信。本番ホストは送った値を `{ payload, senderId, timestamp }` に包んで届け、
 * 送った本人には返さない（だから送る側は必ず自分の手元にも適用する）。
 * 包まずに届ける古い開発環境でも動くように、包みがあるときだけ開ける
 */
function usePenEvent<T>(name: string, onReceive: (data: T) => void): (data: T) => void {
  return useInstanceEvent<T>(name, (event: unknown) => {
    const e = event as { payload?: T; senderId?: unknown } | null
    if (!e || typeof e !== 'object') return
    onReceive('payload' in e && 'senderId' in e ? (e.payload as T) : (e as T))
  })
}

/** スナップショット1ページ分の購読。描画を持たないので、届いても他は再描画されない */
const PageSync = memo(
  ({
    syncId,
    index,
    pager,
    writers,
  }: {
    syncId: string
    index: number
    pager: SnapshotPager
    writers: MutableRefObject<((v: SnapshotPage) => void)[]>
  }) => {
    const [value, setValue] = useInstanceState<SnapshotPage | null>(`${syncId}:page:${index}`, null)
    const written = useRef<SnapshotPage | null>(null)
    useEffect(() => {
      writers.current[index] = (v) => {
        written.current = v
        setValue(v)
      }
    }, [index, setValue, writers])
    useEffect(() => {
      if (value !== null && value !== written.current) pager.receive(index, value)
    }, [value, index, pager])
    return null
  },
)

interface ActiveStroke {
  sid: string
  color: string
  count: number
  sent: number
  sentAt: number
  hueOffset: number
}

/** 空中に置かれたペンの姿勢（instance stateで同期） */
interface PenPose {
  p: [number, number, number]
  q: [number, number, number, number]
}

/** ラック全体で共有する描画入力の状態（手ごと。子スロットは持ち手の分だけ読む） */
type DrawInput = Record<
  Hand,
  {
    down: boolean
    seq: number
    /** この押下で描いた・消した（＝離したときのクリックを、何かを押す操作として扱わない） */
    used: boolean
  }
>

/** 消しゴムモードは手ごとに独立（両手持ち時に片方だけ消しゴムにできる） */
type EraserModes = Record<Hand, boolean>

// ---- 使い回しの一時オブジェクト ----
const _tipQ = new Quaternion()
const _dir = new Vector3()
const _camPos = new Vector3()
const _penPos = new Vector3()
const _viewOffset = new Vector3()
const _lookM = new Matrix4()
/** ラックに吊られた鉛筆の姿勢（ペン先下向き） */
const HANG_Q = new Quaternion().setFromEuler(new Euler(-Math.PI / 2, 0, 0))

const PEN_COUNT = PEN_COLORS.length
const SLOT_COUNT = PEN_COUNT + ERASER_COLORS.length

// ---- レイアウト（QvPenのラック風・机なし空中固定） ----
const penX = (i: number) => (i - (PEN_COUNT - 1) / 2) * 0.17
const eraserX = (i: number) => penX(PEN_COUNT - 1) + 0.32 + i * 0.13
const PANEL_X = penX(0) - 0.35

interface SlotDef {
  kind: 'pen' | 'eraser'
  color: string
  colorName: string
  /** ラックローカルの定位置（ペンはペン先の位置） */
  offset: [number, number, number]
}
const SLOTS: readonly SlotDef[] = [
  ...PEN_COLORS.map(
    (color, i): SlotDef => ({ kind: 'pen', color, colorName: COLOR_NAMES[i] ?? color, offset: [penX(i), 1.05, 0] }),
  ),
  ...ERASER_COLORS.map(
    (color, i): SlotDef => ({ kind: 'eraser', color, colorName: '消しゴム', offset: [eraserX(i), 1.15, 0] }),
  ),
]

type Vec3 = [number, number, number]
interface ButtonDef {
  key: string
  label: string
  fontSize: number
  position: Vec3
  size: Vec3
  color: string
  interactionText: string
  action: { type: 'undo' | 'clearAll' | 'resetAll' } | { type: 'respawn' | 'clearColor'; pen: number }
}
const PANEL_SIZE: Vec3 = [0.12, 0.08, 0.03]
const PEN_BUTTON_SIZE: Vec3 = [0.09, 0.07, 0.02]
/** ペンごとのRespawn（上）とClear（下）＋左パネル＝QvPenのラックUI */
const BUTTONS: readonly ButtonDef[] = [
  ...PEN_COLORS.flatMap((_, i): ButtonDef[] => [
    {
      key: `respawn-${i}`,
      label: 'Respawn',
      fontSize: 0.015,
      position: [penX(i), 1.62, 0],
      size: PEN_BUTTON_SIZE,
      color: '#37474f',
      interactionText: `${COLOR_NAMES[i]}のペンを片づける`,
      action: { type: 'respawn', pen: i },
    },
    {
      key: `clearcolor-${i}`,
      label: 'Clear',
      fontSize: 0.017,
      position: [penX(i), 0.62, 0],
      size: PEN_BUTTON_SIZE,
      color: '#4a3b57',
      interactionText: `${COLOR_NAMES[i]}の線をぜんぶ消す`,
      action: { type: 'clearColor', pen: i },
    },
  ]),
  {
    key: 'undo',
    label: 'Undo',
    fontSize: 0.022,
    position: [PANEL_X, 1.45, 0],
    size: PANEL_SIZE,
    color: '#8a6d00',
    interactionText: '1本戻す（自分の線）',
    action: { type: 'undo' },
  },
  {
    key: 'clear',
    label: 'Clear All',
    fontSize: 0.019,
    position: [PANEL_X, 1.2, 0],
    size: PANEL_SIZE,
    color: '#8a0015',
    interactionText: '線をぜんぶ消す',
    action: { type: 'clearAll' },
  },
  {
    key: 'reset',
    label: 'All Reset',
    fontSize: 0.019,
    position: [PANEL_X, 0.95, 0],
    size: PANEL_SIZE,
    color: '#1d4f9e',
    interactionText: 'ペンと消しゴムをぜんぶ片づける',
    action: { type: 'resetAll' },
  },
]

export const DcPen = ({ position = [0, 0, 0], rotationY = 0, syncId = 'dcpen', debugApi }: DcPenProps) => {
  const SYNC_ID = syncId
  const scene = useThree((s) => s.scene)
  const gl = useThree((s) => s.gl)
  const { localUser, remoteUsers } = useUsers()

  // ---- 共有ストローク状態（Reactの状態にはしない＝線が届くたびの再レンダーを起こさない） ----
  const pageWriters = useRef<((v: SnapshotPage) => void)[]>([])
  const [{ store, pager, ink }] = useState(() => {
    const store = new StrokeStore()
    const pager = new SnapshotPager(store, (i, v) => pageWriters.current[i]?.(v))
    return { store, pager, ink: new InkRenderer(store) }
  })

  // スナップショットを書くのは1人でよい。IDの並びで順位を決め、上の人が書かなければ次が引き継ぐ
  const localId = localUser?.id
  pager.rank = localId === undefined ? 0 : remoteUsers.filter((u) => u.id < localId).length
  useEffect(() => {
    const timer = setInterval(() => pager.tick(), 1000)
    return () => clearInterval(timer)
  }, [pager])

  useEffect(() => {
    for (const s of store.all()) store.touched.add(s.sid)
    return () => ink.dispose()
  }, [store, ink])
  useFrame(({ size }) => ink.sync(size.width, size.height))

  const emitSeg = usePenEvent<SegEvent>(`${SYNC_ID}:seg`, (d) => {
    store.applySegment(d.sid, d.color, d.off, d.pts, d.hueOffset)
  })
  const emitEnd = usePenEvent<EndEvent>(`${SYNC_ID}:end`, (d) => store.markFinished(d.sid, d.n))
  const emitRemove = usePenEvent<RemoveEvent>(`${SYNC_ID}:undo`, (d) => {
    for (const sid of d.sids ?? []) store.remove(sid)
  })
  const emitCut = usePenEvent<CutEvent>(`${SYNC_ID}:cut`, (d) => {
    if (Array.isArray(d.cuts)) store.cut(d.sid, d.cuts)
  })
  const emitClear = usePenEvent<ClearEvent>(`${SYNC_ID}:clear`, (d) => pager.clear(d.e))

  // 描いている途中で抜けた人の線は、今ある分で確定する
  useInstanceEvent<unknown>('user-left', (d) => {
    const gone = extractUserId(d)
    if (gone !== null) store.finishAbandoned(gone)
  })

  // ---- 自分の線のundoスタック（どの色のペンで描いたかは問わない） ----
  const undoStack = useRef<string[]>([])
  const pushUndoSid = useCallback((sid: string) => {
    undoStack.current.push(sid)
  }, [])
  const removeStrokes = useCallback(
    (sids: string[]) => {
      if (sids.length === 0) return
      for (const sid of sids) store.remove(sid)
      emitRemove({ sids })
    },
    [store, emitRemove],
  )
  const doUndo = useCallback(() => {
    // 消しゴムなどで既に無い線は飛ばす
    let sid = undoStack.current.pop()
    while (sid !== undefined && !store.get(sid)) sid = undoStack.current.pop()
    if (sid !== undefined) removeStrokes([sid])
  }, [store, removeStrokes])

  const clearAll = useCallback(() => {
    const e = pager.epoch + 1
    pager.clear(e)
    emitClear({ e })
    pager.flush()
    undoStack.current = []
  }, [pager, emitClear])

  /** QvPenのペン別Clear相当: その色で描かれた線をぜんぶ消す */
  const clearColor = useCallback(
    (c: string) => removeStrokes(store.all().filter((s) => s.color === c).map((s) => s.sid)),
    [store, removeStrokes],
  )

  useEffect(() => {
    debugApi?.({
      undo: doUndo,
      clear: clearAll,
      strokeCount: () => store.size,
      strokeColors: () => store.all().map((s) => s.color),
      inject: (strokes) => store.merge(strokes),
    })
  }, [debugApi, doUndo, clearAll, store])

  // ---- 入力（手ごとに1系統。どのスロットが反応するかは各スロットが判断） ----
  // 注意: キーボードは使えない（プレイヤー移動系がwindowのkeydown/keyupを独占）
  const drawInput = useRef<DrawInput>({
    left: { down: false, seq: 0, used: false },
    right: { down: false, seq: 0, used: false },
  })
  /** QvPen準拠: 持ち手トリガーのダブルクリック(0.2s)で消しゴムモード切替（手ごと） */
  const eraserMode = useRef<EraserModes>({ left: false, right: false })
  const lastPressAt = useRef<Record<Hand, number>>({ left: 0, right: 0 })
  /** その手が今何かを持っているか（xrift-grabのuseGrabbableのonGrabStart/onDropから更新） */
  const anyHeldByHand = useRef<Record<Hand, boolean>>({ left: false, right: false })
  /** 「ぜんぶ片づける」用のputAwayだけを集めた軽量レジストリ（グリップ掴み自体はxrift-grab側が持つ） */
  const putAwayFns = useRef<((() => void) | null)[]>(new Array(SLOT_COUNT).fill(null))

  const camera = useThree((s) => s.camera)
  const { interactableObjects } = useXRift()

  // ---- 描き終わりのクリックを、照準の先の物に渡さない ----
  // 本体は window の click で「照準の先にある物」を押す。描いて離したときにもブラウザは click を出すので、
  // 放っておくと、たまたま照準にいた人のプロフィールが開いたり、ワールドのボタンが押されたりする。
  // document で止めるのは、画面のUIと撮影（document 以下で受けている）を巻き込まないため
  useEffect(() => {
    let pressedOn: string | null = null
    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return
      pressedOn = anyHeldByHand.current.right ? aimedInteractable(camera, interactableObjects) : null
    }
    const onClick = (e: MouseEvent) => {
      const input = drawInput.current.right
      if (!input.used) return
      input.used = false
      // 自分のラックは、押した所と離した所が同じなら手ぶれしたクリックとみなして通す（ペンを戻せなくなるため）
      if (
        pressedOn?.startsWith(`${SYNC_ID}-`) &&
        pressedOn === aimedInteractable(camera, interactableObjects)
      ) {
        return
      }
      e.stopPropagation()
    }
    window.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('click', onClick)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('click', onClick)
    }
  }, [camera, interactableObjects, SYNC_ID])

  useEffect(() => {
    const press = (hand: Hand) => {
      const now = performance.now()
      if (anyHeldByHand.current[hand] && now - lastPressAt.current[hand] < DOUBLE_CLICK_MS) {
        eraserMode.current[hand] = !eraserMode.current[hand]
      }
      lastPressAt.current[hand] = now
      drawInput.current[hand].down = true
      drawInput.current[hand].seq += 1
      drawInput.current[hand].used = false
    }
    const release = (hand: Hand) => {
      drawInput.current[hand].down = false
    }

    // デスクトップのマウスは右手扱い
    const onPointerDown = (e: PointerEvent) => {
      if (e.button === 0) press('right')
    }
    const onPointerUp = (e: PointerEvent) => {
      if (e.button === 0) release('right')
    }
    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('pointerup', onPointerUp)

    const handOf = (e: XRInputSourceEvent): Hand | null =>
      e.inputSource.handedness === 'left' ? 'left' : e.inputSource.handedness === 'right' ? 'right' : null

    const onSelectStart = (e: XRInputSourceEvent) => {
      const h = handOf(e)
      if (h) press(h)
    }
    const onSelectEnd = (e: XRInputSourceEvent) => {
      const h = handOf(e)
      if (h) release(h)
    }

    let boundSession: XRSession | null = null
    const bindSession = () => {
      const session = gl.xr.getSession()
      if (!session || session === boundSession) return
      boundSession = session
      session.addEventListener('selectstart', onSelectStart)
      session.addEventListener('selectend', onSelectEnd)
    }
    const unbindSession = () => {
      if (!boundSession) return
      boundSession.removeEventListener('selectstart', onSelectStart)
      boundSession.removeEventListener('selectend', onSelectEnd)
      boundSession = null
      drawInput.current.left.down = false
      drawInput.current.right.down = false
    }
    gl.xr.addEventListener('sessionstart', bindSession)
    gl.xr.addEventListener('sessionend', unbindSession)
    bindSession()

    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('pointerup', onPointerUp)
      gl.xr.removeEventListener('sessionstart', bindSession)
      gl.xr.removeEventListener('sessionend', unbindSession)
      unbindSession()
    }
  }, [gl])

  const putAwayAll = useCallback(() => {
    for (const fn of putAwayFns.current) fn?.()
  }, [])

  const onButton = useCallback(
    (action: ButtonDef['action']) => {
      if (action.type === 'respawn') putAwayFns.current[action.pen]?.()
      else if (action.type === 'clearColor') clearColor(PEN_COLORS[action.pen])
      else if (action.type === 'undo') doUndo()
      else if (action.type === 'clearAll') clearAll()
      else putAwayAll()
    },
    [doUndo, clearAll, putAwayAll, clearColor],
  )

  // ---- ラックに掛かっているペン・消しゴム（ビットごとに1スロット） ----
  const [onRackMask, setOnRackMask] = useState((1 << SLOT_COUNT) - 1)
  const setOnRack = useCallback((index: number, on: boolean) => {
    setOnRackMask((m) => (on ? m | (1 << index) : m & ~(1 << index)))
  }, [])

  return (
    <group position={position} rotation={[0, rotationY, 0]}>
      <XRGrabProvider grabRadius={GRAB_RADIUS}>
        <RackModel onRackMask={onRackMask} />
        {SLOTS.map((slot, i) => (
          <PenSlot
            key={slot.color}
            index={i}
            slot={slot}
            syncId={SYNC_ID}
            store={store}
            emitSeg={emitSeg}
            emitEnd={emitEnd}
            emitCut={emitCut}
            removeStrokes={removeStrokes}
            drawInput={drawInput}
            anyHeldByHand={anyHeldByHand}
            pushUndoSid={pushUndoSid}
            eraserMode={eraserMode}
            putAwayFns={putAwayFns}
            setOnRack={setOnRack}
          />
        ))}
        <RackButtons syncId={SYNC_ID} onButton={onButton} />
      </XRGrabProvider>

      {Array.from({ length: PAGE_COUNT }, (_, i) => (
        <PageSync key={i} syncId={SYNC_ID} index={i} pager={pager} writers={pageWriters} />
      ))}

      {/* ストロークはワールド座標なのでシーン直下に描く */}
      {createPortal(<primitive object={ink.group} dispose={null} />, scene)}
    </group>
  )
}

/** ラックの見た目。ボタン・掛かっている道具・文字の3回の描画で済ませる */
const RackModel = memo(({ onRackMask }: { onRackMask: number }) => {
  const panel = useMemo(() => {
    const parts: Part[] = BUTTONS.map((b) => boxPart(b.size, b.position, b.color, 0.35))
    // 色バー（どのペンのボタンかを示す・QvPenの色帯）
    PEN_COLORS.forEach((c, i) =>
      parts.push(boxPart([0.1, 0.016, 0.02], [penX(i), 1.57, 0], c === RAINBOW ? '#ffffff' : c, 0.5)),
    )
    return mergeParts(parts)
  }, [])
  const tools = useMemo(() => {
    const parts: Part[] = []
    SLOTS.forEach((s, i) => {
      if (!(onRackMask & (1 << i))) return
      const at = new Matrix4().setPosition(...s.offset)
      if (s.kind === 'pen') at.multiply(new Matrix4().makeRotationFromQuaternion(HANG_Q))
      parts.push(...placeParts(s.kind === 'pen' ? pencilParts(s.color) : eraserParts(s.color), at))
    })
    return mergeParts(parts)
  }, [onRackMask])
  const labels = useMemo(
    () =>
      buildLabels(
        BUTTONS.map(
          (b): Label => ({
            text: b.label,
            fontSize: b.fontSize,
            position: [b.position[0], b.position[1], b.position[2] + b.size[2] / 2 + 0.002],
          }),
        ),
      ),
    [],
  )
  useEffect(() => () => panel.dispose(), [panel])
  useEffect(() => () => tools.dispose(), [tools])
  useEffect(
    () => () => {
      labels.geometry.dispose()
      labels.material.map?.dispose()
      labels.material.dispose()
    },
    [labels],
  )
  return (
    <>
      <mesh geometry={panel} material={rackMaterial} castShadow />
      <mesh geometry={tools} material={rackMaterial} />
      <mesh geometry={labels.geometry} material={labels.material} />
    </>
  )
})

/** ボタンの当たり判定（見た目は RackModel 側） */
const RackButtons = memo(
  ({ syncId, onButton }: { syncId: string; onButton: (action: ButtonDef['action']) => void }) => (
    <>
      {BUTTONS.map((b) => (
        <Interactable
          key={b.key}
          id={`${syncId}-${b.key}`}
          onInteract={() => onButton(b.action)}
          interactionText={b.interactionText}
        >
          <mesh position={b.position} material={hitMaterial}>
            <boxGeometry args={b.size} />
          </mesh>
        </Interactable>
      ))}
    </>
  ),
)

interface PenSlotProps {
  index: number
  slot: SlotDef
  /** 同期キーの名前空間（親から引き継ぐ） */
  syncId: string
  store: StrokeStore
  emitSeg: (d: SegEvent) => void
  emitEnd: (d: EndEvent) => void
  emitCut: (d: CutEvent) => void
  /** 線を消して全員へ知らせる（自他問わず） */
  removeStrokes: (sids: string[]) => void
  drawInput: MutableRefObject<DrawInput>
  anyHeldByHand: MutableRefObject<Record<Hand, boolean>>
  pushUndoSid: (sid: string) => void
  eraserMode: MutableRefObject<EraserModes>
  putAwayFns: MutableRefObject<((() => void) | null)[]>
  /** ラックに掛かっているかを親へ伝える（見た目は親がまとめて描く） */
  setOnRack: (index: number, on: boolean) => void
}

/** 球 tip・半径 r に触れ得ない線を、点を見ずに落とす */
function mayTouch(s: InkStroke, tip: Vector3, r: number): boolean {
  const b = s.bounds
  return b === null || Math.hypot(tip.x - b.x, tip.y - b.y, tip.z - b.z) <= b.r + r
}

const _aim = new Raycaster()
const _center = new Vector2(0, 0)

/** 画面中央の先にある、いちばん手前の押せる物のid（本体のクリック判定と同じ選び方） */
function aimedInteractable(camera: Camera, objects: Set<Object3D>): string | null {
  _aim.layers.set(LAYERS.INTERACTABLE)
  _aim.setFromCamera(_center, camera)
  for (const hit of _aim.intersectObjects(Array.from(objects), true)) {
    for (let o: Object3D | null = hit.object; o; o = o.parent) {
      if (o.userData.id && o.userData.onInteract) return String(o.userData.id)
    }
  }
  return null
}

/** ラックの1本＝独立した持ち主を持つペン/消しゴム */
const PenSlot = memo(({
  index,
  slot,
  syncId,
  store,
  emitSeg,
  emitEnd,
  emitCut,
  removeStrokes,
  drawInput,
  anyHeldByHand,
  pushUndoSid,
  eraserMode,
  putAwayFns,
  setOnRack,
}: PenSlotProps) => {
  const { kind, color, colorName, offset: slotOffset } = slot
  const SYNC_ID = syncId
  const { localUser, getMovement, getLocalMovement, getAvatarHeight } = useUsers()
  const scene = useThree((s) => s.scene)

  const myId = localUser?.id ?? 'dev-local'
  const myIdRef = useRef(myId)
  myIdRef.current = myId

  const [holderRaw, setHolder] = useInstanceState<HolderInfo | null>(`${SYNC_ID}:holder:${index}`, null)
  const [pose, setPose] = useInstanceState<PenPose | null>(`${SYNC_ID}:pose:${index}`, null)
  const holder = normHolder(holderRaw)
  const iAmHolder = holder !== null && holder.id === myId
  const holderRef = useRef<HolderInfo | null>(null)
  holderRef.current = holder
  const poseRef = useRef<PenPose | null>(null)
  poseRef.current = pose

  const activeRef = useRef<ActiveStroke | null>(null)
  const seqRef = useRef(0)
  /**
   * このペンで今まで描いた総点数（このクライアントセッション内で単調増加）。
   * 新しいストロークを描き始める瞬間のhueOffsetにする＝虹の色相が前のストロークの
   * 続きから始まる（QvPenは同一TrailRenderer/Gradientを使い回すため自然に継続する。実測確認済み）
   */
  const nextHueOffset = useRef(0)
  const tip = useRef(new Vector3())
  const lastPt = useRef(new Vector3())
  const pressAnchor = useRef(new Vector3())
  const pressAnchorValid = useRef(false)
  const heldRef = useRef<Group>(null)
  const eraserTipRef = useRef<Mesh>(null)
  const holderLostAt = useRef<number | null>(null)
  const pressAtTake = useRef(-1)
  /** ラック定位置の実ワールド姿勢を測る不可視アンカー（設置の位置・向きに追従） */
  const anchorRef = useRef<Group>(null)

  // 持ち主が去ったら定位置へ戻す（線は備品として残る＝書き置き）
  useInstanceEvent<unknown>('user-left', (d) => {
    const gone = extractUserId(d)
    if (gone !== null && gone === holderRef.current?.id) {
      setHolder(null)
    }
  })

  /** まだ送っていない点を送る */
  const sendPending = useCallback(
    (a: ActiveStroke) => {
      const s = store.get(a.sid)
      if (!s || a.count < 2 || a.sent >= a.count) return
      emitSeg({
        sid: a.sid,
        color: a.color,
        off: a.sent,
        pts: s.pts.slice(a.sent * 3, a.count * 3),
        hueOffset: a.hueOffset,
      })
      a.sent = a.count
      a.sentAt = performance.now()
    },
    [store, emitSeg],
  )

  const endActiveStroke = useCallback(() => {
    const a = activeRef.current
    if (!a) return
    activeRef.current = null
    if (!store.get(a.sid) || a.count < 2) {
      // 描いている途中で全消しされた等。送ってしまった分が相手に残らないよう取り消す
      if (a.sent > 0) removeStrokes([a.sid])
      else store.remove(a.sid)
      return
    }
    sendPending(a)
    emitEnd({ sid: a.sid, n: a.count })
    store.markFinished(a.sid, a.count)
    pushUndoSid(a.sid)
  }, [store, sendPending, emitEnd, pushUndoSid, removeStrokes])

  /** いまの実体のワールド姿勢（ラック上 or 空中）。ラック上はアンカーの実測 */
  const restingWorldPose = useCallback(
    (outP: Vector3, outQ: Quaternion) => {
      const p = poseRef.current
      const a = anchorRef.current
      if (p) {
        outP.set(p.p[0], p.p[1], p.p[2])
        outQ.set(p.q[0], p.q[1], p.q[2], p.q[3])
      } else if (a) {
        a.getWorldPosition(outP)
        a.getWorldQuaternion(outQ)
        if (kind === 'pen') outQ.multiply(HANG_Q)
      } else {
        outP.set(0, 0, 0)
        outQ.identity()
      }
    },
    [kind],
  )

  /** 近接スキャン用の掴みポイント（ペン先寄りの実測位置。姿勢アンカーとは別点） */
  const grabPointWorldPos = useCallback(
    (out: Vector3) => {
      const p = poseRef.current
      const a = anchorRef.current
      if (p) {
        out.set(p.p[0], p.p[1], p.p[2])
      } else if (a) {
        a.getWorldPosition(out)
        if (kind === 'pen') out.y += 0.17
      } else {
        out.set(0, 0, 0)
      }
    },
    [kind],
  )

  // ---- 取る/置く/片づける ----
  /** 今このスロットを持っている自分の手（xrift-grabのonGrabStart/onDropから更新） */
  const myHeldHandRef = useRef<Hand | null>(null)

  /** このスロットを持っている自分の手を外す（消しゴムモードも解除） */
  const clearMyHand = useCallback(() => {
    const hd = myHeldHandRef.current
    if (hd === null) return
    myHeldHandRef.current = null
    anyHeldByHand.current[hd] = false
    eraserMode.current[hd] = false
  }, [anyHeldByHand, eraserMode])

  const grab = useGrabbable({
    id: `${SYNC_ID}-slot-${index}`,
    isFree: () => holderRef.current === null,
    worldPosition: grabPointWorldPos,
    worldPose: restingWorldPose,
    defaultOffset: {
      position: new Vector3(0, 0, kind === 'pen' ? -0.08 : -0.03),
      quaternion: new Quaternion(),
    },
    onGrabStart: (hand) => {
      setHolder({ id: myIdRef.current, hand })
      myHeldHandRef.current = hand
      anyHeldByHand.current[hand] = true
      eraserMode.current[hand] = false
      // この押下（トリガー/クリック）は取る操作。描画には使わない
      pressAtTake.current = drawInput.current[hand].down ? drawInput.current[hand].seq : -1
    },
    onDrop: (pose) => {
      endActiveStroke()
      if (pose) {
        setPose({
          p: [roundMm(pose.position.x), roundMm(pose.position.y), roundMm(pose.position.z)],
          q: [
            Math.round(pose.quaternion.x * 1000) / 1000,
            Math.round(pose.quaternion.y * 1000) / 1000,
            Math.round(pose.quaternion.z * 1000) / 1000,
            Math.round(pose.quaternion.w * 1000) / 1000,
          ],
        })
      } else {
        setPose(null)
      }
      setHolder(null)
      clearMyHand()
    },
  })

  const returnToRack = useCallback(() => {
    grab.drop(null)
  }, [grab])

  const putAway = useCallback(() => {
    if (holderRef.current === null) setPose(null)
  }, [setPose])

  // 親の「ぜんぶ片づける」用にputAwayだけを登録（グリップ掴み自体はxrift-grab側が持つ）
  useEffect(() => {
    putAwayFns.current[index] = putAway
    return () => {
      putAwayFns.current[index] = null
    }
  }, [index, putAway, putAwayFns])

  /** 消しゴム(オブジェクト)動作: 先端に触れている線を消す（本家準拠で線1本単位）。消したらtrue */
  const erasePass = useCallback(() => {
    const t = tip.current
    const hits: string[] = []
    for (const s of store.finished()) {
      if (!mayTouch(s, t, ERASE_RADIUS)) continue
      for (let i = 0; i + 2 < s.pts.length; i += 3) {
        if (Math.hypot(s.pts[i] - t.x, s.pts[i + 1] - t.y, s.pts[i + 2] - t.z) < ERASE_RADIUS) {
          hits.push(s.sid)
          break
        }
      }
    }
    removeStrokes(hits)
    return hits.length > 0
  }, [store, removeStrokes])

  /**
   * ペン先消しゴムモードの部分消し: 球に触れた点だけ削り、線の残り部分を
   * 連続区間ごとに新しいストロークへ分割する（本家に無い独自拡張）。削ったらtrue
   */
  const partialErasePass = useCallback(() => {
    const t = tip.current
    let erased = false
    for (const s of store.finished()) {
      if (!mayTouch(s, t, PARTIAL_ERASE_RADIUS) || !store.isComplete(s.sid)) continue
      const cuts: [number, number][] = []
      for (let i = 0; i < s.total; i++) {
        const o = i * 3
        if (Math.hypot(s.pts[o] - t.x, s.pts[o + 1] - t.y, s.pts[o + 2] - t.z) >= PARTIAL_ERASE_RADIUS) continue
        const last = cuts[cuts.length - 1]
        if (last && last[1] === i) last[1] = i + 1
        else cuts.push([i, i + 1])
      }
      if (cuts.length === 0) continue
      store.cut(s.sid, cuts)
      emitCut({ sid: s.sid, cuts })
      erased = true
    }
    return erased
  }, [store, emitCut])

  // ---- 毎フレーム: 先端計算・点打ち/消しゴム・表示姿勢 ----
  useFrame(({ camera, clock }) => {
    const held = heldRef.current
    const h = holderRef.current

    if (h === null) {
      if (held) held.visible = false
      if (activeRef.current) endActiveStroke()
      holderLostAt.current = null
      return
    }

    let hasPose = false
    _penPos.copy(tip.current)
    if (h.id === myIdRef.current) {
      if (grab.getAttachedPose(_penPos, _tipQ)) {
        // 自分のVRの手はxrift-grabがXRFrameのgrip姿勢から直接求める。
        // 掴んだ瞬間の相対姿勢が掛かった状態で返るので「持った向きのまま」手に追従する
        tip.current.copy(_penPos)
        if (held) held.quaternion.copy(_tipQ)
        hasPose = true
      } else {
        const mv = getLocalMovement()
        if (mv.isInVR && mv.vrTracking) {
          hasPose = handToWorld(mv, h.hand, tip.current)
          _penPos.copy(tip.current)
          if (held && handWorldQuaternion(mv, h.hand, _tipQ)) held.quaternion.copy(_tipQ)
        } else {
          // デスクトップ: インクは照準先、持ち物はFPSの構え
          camera.getWorldPosition(_camPos)
          camera.getWorldDirection(_dir)
          tip.current.copy(_camPos).addScaledVector(_dir, DESKTOP_DRAW_DISTANCE)
          _viewOffset.set(0.17, -0.11, -0.4).applyQuaternion(camera.quaternion)
          _penPos.copy(_camPos).add(_viewOffset)
          if (held) {
            _lookM.lookAt(_penPos, tip.current, camera.up)
            held.quaternion.setFromRotationMatrix(_lookM)
          }
          hasPose = true
        }
        if (hasPose && held) grab.reportFallbackPose(_penPos, held.quaternion)
      }
    } else {
      const mv = getMovement(h.id)
      if (mv) {
        holderLostAt.current = null
        if (mv.isInVR && mv.vrTracking) {
          hasPose = handToWorld(mv, h.hand, tip.current)
          _penPos.copy(tip.current)
          if (held && handWorldQuaternion(mv, h.hand, _tipQ)) held.quaternion.copy(_tipQ)
        } else {
          const eye = getAvatarHeight?.(h.id)?.eyeHeight ?? 1.3
          desktopHandApprox(mv, eye, tip.current)
          _penPos.copy(tip.current)
          hasPose = true
        }
      } else {
        // 持ち主の姿が取れない＝退出後の取り残し疑い。5秒で自動返却
        const now = clock.elapsedTime
        if (holderLostAt.current === null) {
          holderLostAt.current = now
        } else if (now - holderLostAt.current > 5) {
          holderLostAt.current = null
          setHolder(null)
        }
      }
    }

    if (held) {
      held.visible = hasPose
      if (hasPose) held.position.copy(_penPos)
    }
    // 消しゴムモードの表示（ペン先が球になる・QvPen準拠。手ごとに独立）
    const inEraserMode = kind === 'pen' && eraserMode.current[h.hand]
    const et = eraserTipRef.current
    if (et) et.visible = h.id === myIdRef.current && inEraserMode

    // 自分が操作している間だけ入力を反映（持ち手のトリガーのみ）
    if (h.id !== myIdRef.current || !hasPose) return
    const input = drawInput.current[h.hand]
    const pressing = input.down && input.seq !== pressAtTake.current
    // 押した所から一定距離動いたら「描く・消す」。動かなければただのクリック
    let moved = false
    if (!pressing) {
      pressAnchorValid.current = false
    } else if (!pressAnchorValid.current) {
      pressAnchor.current.copy(tip.current)
      pressAnchorValid.current = true
    } else {
      moved = tip.current.distanceTo(pressAnchor.current) >= MIN_SEGMENT * 1.5
      if (moved) input.used = true
    }

    if (kind === 'eraser' || inEraserMode) {
      // トリガーを押しながら線に触れると消える。
      // 消しゴム=線1本単位（本家準拠）/ ペン先消しゴム=部分消し（独自拡張）
      if (activeRef.current) endActiveStroke()
      if (pressing && (kind === 'eraser' ? erasePass() : partialErasePass())) input.used = true
      return
    }

    if (pressing) {
      let a = activeRef.current
      if (!a) {
        // 遅延開始: 押下中に一定距離動いてからストロークを起こす（クリック操作との両立）
        if (!moved) return
        seqRef.current += 1
        a = {
          sid: `${myIdRef.current}:${index}:${Date.now().toString(36)}:${seqRef.current}`,
          color,
          count: 0,
          sent: 0,
          sentAt: performance.now(),
          hueOffset: nextHueOffset.current,
        }
        activeRef.current = a
        store.applySegment(
          a.sid,
          a.color,
          0,
          [roundMm(pressAnchor.current.x), roundMm(pressAnchor.current.y), roundMm(pressAnchor.current.z)],
          a.hueOffset,
        )
        a.count = 1
        nextHueOffset.current += 1
        lastPt.current.copy(pressAnchor.current)
      }
      if (a.count >= MAX_POINTS_PER_STROKE) {
        endActiveStroke()
        return
      }
      if (performance.now() - a.sentAt >= SEG_INTERVAL_MS) sendPending(a)
      if (tip.current.distanceTo(lastPt.current) < MIN_SEGMENT) return
      lastPt.current.copy(tip.current)
      store.applySegment(a.sid, a.color, a.count, [
        roundMm(tip.current.x),
        roundMm(tip.current.y),
        roundMm(tip.current.z),
      ])
      a.count += 1
      nextHueOffset.current += 1
    } else if (activeRef.current) {
      endActiveStroke()
    }
  })

  const inAir = pose !== null
  const onRack = holder === null && !inAir
  useEffect(() => setOnRack(index, onRack), [index, onRack, setOnRack])
  const noun = kind === 'pen' ? `${colorName}のペン` : colorName
  const rackText =
    holder === null
      ? inAir
        ? `${noun}をラックに戻す`
        : kind === 'pen'
          ? `${noun}を持つ（VR:グリップで掴む・トリガー2回で消しゴム）`
          : `${noun}を持つ（トリガーで線に当てて消す）`
      : iAmHolder
        ? `${noun}をラックに戻す`
        : 'だれかが使用中'

  const onRackInteract = useCallback(() => {
    const h = holderRef.current
    if (h === null) {
      if (poseRef.current) {
        putAway()
      } else {
        grab.grabViaClick()
      }
    } else if (grab.isHeld) {
      returnToRack()
    }
  }, [grab, returnToRack, putAway])

  return (
    <group position={slotOffset}>
      {/* 定位置のワールド姿勢を測るアンカー（描画なし） */}
      <group ref={anchorRef} />
      <Interactable
        id={`${SYNC_ID}-slot-${index}`}
        onInteract={onRackInteract}
        interactionText={rackText}
        enabled={holder === null || iAmHolder}
      >
        {/* 不可視の当たり（見た目は RackModel がまとめて描く。持ち帰り操作の受け皿でもある） */}
        <mesh position={[0, kind === 'pen' ? 0.17 : 0, 0]} material={hitMaterial}>
          <cylinderGeometry args={[0.06, 0.06, kind === 'pen' ? 0.36 : 0.12, 8]} />
        </mesh>
      </Interactable>

      {/* 空中に置かれた実体（QvPen準拠: 離した場所・離した向きのまま浮いて留まる） */}
      {holder === null &&
        pose !== null &&
        createPortal(
          <group
            position={[pose.p[0], pose.p[1], pose.p[2]]}
            quaternion={[pose.q[0], pose.q[1], pose.q[2], pose.q[3]]}
          >
            <Interactable
              id={`${SYNC_ID}-slot-air-${index}`}
              onInteract={() => grab.grabViaClick()}
              interactionText={`${noun}を持つ`}
            >
              <mesh geometry={toolGeometry(kind, color)} material={rackMaterial} />
              <mesh position={[0, 0, kind === 'pen' ? 0.17 : 0]} material={hitMaterial}>
                <sphereGeometry args={[0.08, 8, 8]} />
              </mesh>
            </Interactable>
          </group>,
          scene,
        )}

      {/* 手元の実体はワールド座標なのでシーン直下に描く（だれかが持っている間だけ置く） */}
      {holder !== null &&
        createPortal(
          <group ref={heldRef} visible={false} name={`${SYNC_ID}-held-${index}`}>
            <mesh geometry={toolGeometry(kind, color)} material={rackMaterial} />
            {/* 消しゴムモード時にペン先が球になる（QvPen準拠の表示） */}
            {kind === 'pen' && (
              <mesh ref={eraserTipRef} visible={false} position={[0, 0, 0.005]}>
                <sphereGeometry args={[0.02, 12, 12]} />
                <meshStandardMaterial color="#f0f0f0" emissive="#f0f0f0" emissiveIntensity={0.6} />
              </mesh>
            )}
          </group>,
          scene,
        )}
    </group>
  )
})
