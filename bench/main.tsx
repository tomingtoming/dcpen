/**
 * 大人数の負荷試験ページ（dev専用・配布物には入らない）。
 * 本番ホストの配信規則（イベントは {payload, senderId, timestamp} に包む・送った本人には返さない）を
 * 真似た擬似サーバーと、描き続けるボットをWorkerで動かす。
 *   DCPEN_HTTP=1 npm run dev → /bench.html?n=10&prefill=20000
 * 本番ホストのクリック判定（照準の先の物を window の click で押す）と、押すとプロフィールが開く人も1人置く。
 * 押した物のidは window.__pressed に積む。
 * n=人数 / prefill=最初から描かれている点数 / bare=ラック無し / xr=VRエミュレータ。計測値は window.__stats
 */
import { Profiler, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Canvas, useFrame, useThree } from '@react-three/fiber'
import { Raycaster, Vector2 } from 'three'
import type { Object3D } from 'three'
import { Interactable, ItemProvider, LAYERS, XRiftProvider, useXRift } from '@xrift/world-components'
import { Item } from '../src/Item'

const q = new URLSearchParams(location.search)
if (q.has('xr')) {
  const { XRDevice, metaQuest3 } = await import('iwer')
  const d = new XRDevice(metaQuest3)
  d.installRuntime({ forceInstall: true })
  ;(window as any).__xrdevice = d
}
const stats = { msgs: 0, bytes: 0, stateBytes: 0, stateMsgs: 0, sentBytes: 0, errors: 0, commits: 0, reactMs: 0, lastError: '' }
const w = window as any
w.__stats = stats
const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
w.__worker = worker
const ITEM = 'bench'
if (q.has('bare')) w.__xpen = { strokeCount: () => 0 }

type Fn = (d: unknown) => void
const listeners = new Map<string, Set<Fn>>()
const positions = new Map<string, any>()
let states = new Map<string, unknown>()
const stateSubs = new Set<() => void>()
const setStates = (es: [string, unknown][]) => {
  const n = new Map(states)
  for (const [k, v] of es) n.set(k, v)
  states = n
  for (const s of stateSubs) s()
}
worker.onmessage = (e) => {
  const raw = e.data as string
  stats.msgs++
  stats.bytes += raw.length
  try {
    const m = JSON.parse(raw)
    if (m.type === 'instance-event') {
      const { eventName, payload, senderId, timestamp } = m.data
      const d = eventName === 'user-joined' || eventName === 'user-left' ? payload : { payload, senderId, timestamp }
      listeners.get(eventName)?.forEach((f) => f(d))
    } else if (m.type === 'instance-state-update') {
      stats.stateMsgs++
      stats.stateBytes += raw.length
      setStates([[m.data.eventId, m.data.payload]])
    } else if (m.type === 'movement') positions.set(m.id, m.mv)
    else if (m.type === 'dump') w.__dump = m.view
  } catch (err) {
    stats.errors++
    stats.lastError = String((err as Error).stack).slice(0, 300)
    if (!q.has('quiet')) console.error('WebSocketメッセージ解析エラー:', err)
  }
}
const send = (o: unknown) => {
  const s = JSON.stringify(o)
  stats.sentBytes += s.length
  worker.postMessage(s)
}
const eventImpl = {
  subscribe: (n: string, f: Fn) => {
    if (!listeners.has(n)) listeners.set(n, new Set())
    listeners.get(n)!.add(f)
    return () => void listeners.get(n)?.delete(f)
  },
  emit: (eventName: string, payload: unknown) => send({ type: 'instance-event', data: { eventName, payload } }),
}
const sendState = (eventId: string, payload: unknown) => {
  setStates([[eventId, payload]])
  send({ type: 'instance-state-update', data: { eventId, payload } })
}
const idle = { position: { x: 0, y: 0, z: 0 }, direction: { x: 0, z: 0 }, horizontalSpeed: 0, verticalSpeed: 0, rotation: { yaw: 0, pitch: 0 }, isGrounded: true, isJumping: false }
const users: any = {
  localUser: { id: 'me', displayName: 'me' },
  remoteUsers: [],
  getMovement: (id: string) => positions.get(id),
  getLocalMovement: () => idle,
  getAvatarHeight: () => ({ height: 1.5, eyeHeight: 1.35 }),
  getLocalAvatarHeight: () => ({ height: 1.5, eyeHeight: 1.35 }),
}

const Probe = () => {
  const gl = useThree((s) => s.gl)
  const scene = useThree((s) => s.scene)
  const camera = useThree((s) => s.camera)
  useEffect(() => {
    w.__gl = gl
    w.__scene = scene
    w.__camera = camera
    camera.lookAt(0, 1.3, 0)
  }, [gl, scene, camera])
  return null
}
/** 本番ホストの照準とクリック（7フレームごとに照準の先を調べ、window の click で onInteract を呼ぶ） */
const pressed: string[] = []
w.__pressed = pressed
const Clicker = () => {
  const { interactableObjects } = useXRift()
  const target = useRef<any>(null)
  const frame = useRef(0)
  const ray = useMemo(() => new Raycaster(), [])
  useFrame(({ camera }) => {
    if (frame.current++ % 7) return
    ray.layers.set(LAYERS.INTERACTABLE)
    ray.setFromCamera(new Vector2(0, 0), camera)
    ray.far = 3.5
    target.current = null
    for (const hit of ray.intersectObjects(Array.from(interactableObjects), true)) {
      let o: Object3D | null = hit.object
      while (o && !(o.userData.id && o.userData.onInteract)) o = o.parent
      if (o) {
        target.current = o.userData
        break
      }
    }
    w.__aimed = target.current?.id ?? null
  })
  useEffect(() => {
    const f = () => {
      const t = target.current
      if (!t || t.enabled === false) return
      pressed.push(t.id)
      t.onInteract(t.id)
    }
    window.addEventListener('click', f)
    return () => window.removeEventListener('click', f)
  }, [])
  return (
    <Interactable id="remote-player-bot" onInteract={() => {}} interactionText="プロフィールを見る">
      <mesh position={[2.2, 0.75, 1.2]}>
        <boxGeometry args={[0.5, 1.5, 0.3]} />
        <meshStandardMaterial color="#c58" />
      </mesh>
    </Interactable>
  )
}
const Host = () => {
  const [u, setU] = useState(states)
  useEffect(() => {
    const f = () => setU(states)
    stateSubs.add(f)
    return () => void stateSubs.delete(f)
  }, [])
  const impl = useMemo(() => ({ states: u as Map<string, any>, sendState }), [u])
  const kids = useMemo(
    () => (
      <ItemProvider id={ITEM}>
        <Profiler id="pen" onRender={(_i, _p, ms) => { stats.commits++; stats.reactMs += ms }}>
          {q.has('bare') ? null : <Item debugApi={(a) => { w.__xpen = a }} />}
        </Profiler>
      </ItemProvider>
    ),
    [],
  )
  return (
    <XRiftProvider baseUrl="/" instanceStateImplementation={impl} instanceEventImplementation={eventImpl as any} usersImplementation={users}>
      {kids}
      <Clicker />
    </XRiftProvider>
  )
}
createRoot(document.getElementById('root')!).render(
  <Canvas camera={{ position: [0, 1.4, 3.4], fov: 70 }} dpr={1} shadows gl={{ antialias: true, stencil: true }}>
    <Probe />
    <Host />
    <mesh receiveShadow position={[0, -0.05, 0]}><boxGeometry args={[30, 0.1, 30]} /><meshStandardMaterial color="#4a4f5a" /></mesh>
    <ambientLight intensity={0.5} />
    <directionalLight position={[5, 8, 3]} intensity={1.2} castShadow />
  </Canvas>,
)
setTimeout(() => worker.postMessage(JSON.stringify({ type: 'start', bots: Number(q.get('n') ?? 10), prefill: Number(q.get('prefill') ?? 0), item: ITEM })), 2500)
