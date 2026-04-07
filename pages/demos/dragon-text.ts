import { layoutNextLine, prepareWithSegments, type LayoutCursor, type PreparedTextWithSegments } from '../../src/layout.ts'
import { BODY_TEXT, CHAPTER_TITLE } from './dragon-text-data.ts'
import {
  carveTextLineSlots,
  getPolygonIntervalForBand,
  type Interval,
  type Point,
  type Rect,
} from './wrap-geometry.ts'

const KOREAN_FONTS: { name: string; family: string }[] = [
  { name: '바탕', family: '"Batang", serif' },
  { name: '바탕체', family: '"BatangChe", serif' },
  { name: '궁서', family: '"Gungsuh", serif' },
  { name: '궁서체', family: '"GungsuhChe", serif' },
  { name: '굴림', family: '"Gulim", sans-serif' },
  { name: '굴림체', family: '"GulimChe", sans-serif' },
  { name: '돋움', family: '"Dotum", sans-serif' },
  { name: '돋움체', family: '"DotumChe", sans-serif' },
  { name: '맑은 고딕', family: '"Malgun Gothic", sans-serif' },
  { name: 'Nanum Myeongjo', family: '"Nanum Myeongjo", serif' },
  { name: 'Nanum Gothic', family: '"Nanum Gothic", sans-serif' },
  { name: 'Nanum Pen Script', family: '"Nanum Pen Script", cursive' },
  { name: 'Apple Myungjo', family: '"Apple Myungjo", serif' },
  { name: 'Apple SD Gothic Neo', family: '"Apple SD Gothic Neo", sans-serif' },
]

let currentFontFamily = '"Batang", serif'
let bodyFont = `20px ${currentFontFamily}`
const BODY_LINE_HEIGHT = 36
let headlineFontFamily = currentFontFamily
const CHAPTER_NUM_TEXT = 'CHAPTER 5'

// --- Joint types ---

type Joint = { x: number; y: number }

type ArticulatedDragon = {
  body: Joint[]
  leftForeLeg: Joint[]
  rightForeLeg: Joint[]
  leftHindLeg: Joint[]
  rightHindLeg: Joint[]
}

// Dragon skeleton config — quadruped western dragon (no wings)
// body = neck(6) + torso(10) + tail(12) = 28 joints
const BODY_COUNT = 28
const BODY_SEG = 14
const FORELEG_COUNT = 4
const FORELEG_SEG = 22
const HINDLEG_COUNT = 4
const HINDLEG_SEG = 26
const FORELEG_ATTACH = 7 // just behind shoulders
const HINDLEG_ATTACH = 14 // hip area

// Body width profile (head→tail): neck(6) + torso(10) + tail(12)
const BODY_WIDTHS = [
  10, 8, 9, 10, 12, 14,                       // neck
  16, 18, 22, 24, 24, 22, 20, 18, 16, 14,     // torso
  12, 10, 8, 7, 6, 5, 4, 3, 3, 2, 2, 1,       // tail
]

// --- Pretext text ---

type PositionedLine = {
  x: number
  y: number
  width: number
  text: string
  isParaStart: boolean
}

type TextProjection = {
  pageWidth: number
  pageHeight: number
  headlineTop: number
  bodyLines: PositionedLine[]
}

type BandObstacle = {
  kind: 'polygon'
  points: Point[]
  horizontalPadding: number
  verticalPadding: number
}

const stageNode = document.getElementById('stage')
if (!(stageNode instanceof HTMLDivElement)) throw new Error('#stage not found')
const stage = stageNode

const preparedByKey = new Map<string, PreparedTextWithSegments>()
let committedTextProjection: TextProjection | null = null
let lastFrameTime: number | null = null

function getPrepared(text: string, font: string): PreparedTextWithSegments {
  const key = `${font}::${text}`
  const cached = preparedByKey.get(key)
  if (cached !== undefined) return cached
  const prepared = prepareWithSegments(text, font)
  preparedByKey.set(key, prepared)
  return prepared
}

// --- DOM ---

const headline = document.createElement('h1')
headline.className = 'headline'
headline.textContent = CHAPTER_TITLE

const chapterNum = document.createElement('p')
chapterNum.className = 'chapter-num'
chapterNum.textContent = CHAPTER_NUM_TEXT

const canvas = document.createElement('canvas')
canvas.style.position = 'absolute'
canvas.style.inset = '0'
canvas.style.width = '100%'
canvas.style.height = '100%'
canvas.style.pointerEvents = 'none'
canvas.style.zIndex = '3'

let textLinePool: HTMLSpanElement[] = []

function syncPool(length: number): void {
  while (textLinePool.length < length) {
    const el = document.createElement('span')
    el.className = 'line'
    textLinePool.push(el)
    stage.appendChild(el)
  }
  while (textLinePool.length > length) {
    const el = textLinePool.pop()!
    el.remove()
  }
}

// --- Init ---

await document.fonts.ready

const paragraphs = BODY_TEXT.split('\n').filter(p => p.length > 0)
let preparedParagraphs = paragraphs.map(p => getPrepared(p, bodyFont))

// --- Chain physics ---

function makeChain(count: number, startX: number, startY: number): Joint[] {
  const joints: Joint[] = []
  for (let i = 0; i < count; i++) {
    joints.push({ x: startX, y: startY })
  }
  return joints
}

function followChain(joints: Joint[], anchorX: number, anchorY: number, segLen: number): void {
  joints[0]!.x = anchorX
  joints[0]!.y = anchorY
  for (let i = 1; i < joints.length; i++) {
    const prev = joints[i - 1]!
    const curr = joints[i]!
    const dx = curr.x - prev.x
    const dy = curr.y - prev.y
    const dist = Math.sqrt(dx * dx + dy * dy)
    if (dist > 0.01) {
      curr.x = prev.x + (dx / dist) * segLen
      curr.y = prev.y + (dy / dist) * segLen
    }
  }
}

function limbAnchor(body: Joint[], index: number, side: number, offset: number): { x: number; y: number; angle: number } {
  const a = body[index]!
  const b = body[Math.min(index + 1, body.length - 1)]!
  const angle = Math.atan2(b.y - a.y, b.x - a.x)
  const perpAngle = angle + side * Math.PI / 2
  return {
    x: a.x + Math.cos(perpAngle) * offset,
    y: a.y + Math.sin(perpAngle) * offset,
    angle,
  }
}

// --- Foot / gait system ---

type FootState = {
  x: number
  y: number
  fromX: number
  fromY: number
  toX: number
  toY: number
  stepping: boolean
  stepT: number
}

function initFoot(): FootState {
  return { x: 0, y: 0, fromX: 0, fromY: 0, toX: 0, toY: 0, stepping: false, stepT: 0 }
}

// 0=leftFore, 1=rightFore, 2=leftHind, 3=rightHind
const feet: FootState[] = [initFoot(), initFoot(), initFoot(), initFoot()]
let feetInitialized = false

const STEP_HEIGHT = 20
const STEP_SPEED = 7
// Trot gait: diagonal pairs step together
const GAIT_PAIR_A: readonly number[] = [0, 3] // leftFore + rightHind
const GAIT_PAIR_B: readonly number[] = [1, 2] // rightFore + leftHind

function solveLegIK(joints: Joint[], ax: number, ay: number, fx: number, fy: number, segLen: number): void {
  const n = joints.length

  // Backward pass: anchor at foot, solve toward shoulder
  joints[n - 1]!.x = fx
  joints[n - 1]!.y = fy
  for (let i = n - 2; i >= 0; i--) {
    const next = joints[i + 1]!
    const curr = joints[i]!
    const dx = curr.x - next.x
    const dy = curr.y - next.y
    const d = Math.sqrt(dx * dx + dy * dy)
    if (d > 0.01) {
      curr.x = next.x + (dx / d) * segLen
      curr.y = next.y + (dy / d) * segLen
    }
  }

  // Forward pass: anchor at shoulder
  followChain(joints, ax, ay, segLen)
}

// --- Init dragon ---

const pointer = { x: -Infinity, y: -Infinity }
const root = document.documentElement

function initArticulatedDragon(cx: number, cy: number): ArticulatedDragon {
  return {
    body: makeChain(BODY_COUNT, cx, cy),
    leftForeLeg: makeChain(FORELEG_COUNT, cx, cy),
    rightForeLeg: makeChain(FORELEG_COUNT, cx, cy),
    leftHindLeg: makeChain(HINDLEG_COUNT, cx, cy),
    rightHindLeg: makeChain(HINDLEG_COUNT, cx, cy),
  }
}

let dragon = initArticulatedDragon(root.clientWidth * 0.5, root.clientHeight * 0.4)
let headVx = 0
let headVy = 0

function updateArticulatedDragon(dragon: ArticulatedDragon, dt: number, _time: number): void {
  const head = dragon.body[0]!

  // head follows cursor with spring physics (slower for larger dragon)
  const dx = pointer.x - head.x
  const dy = pointer.y - head.y
  const dist = Math.sqrt(dx * dx + dy * dy)
  if (dist > 1) {
    const force = 280
    headVx += (dx / dist) * force * dt
    headVy += (dy / dist) * force * dt
  }
  headVx *= 0.93
  headVy *= 0.93
  const speed = Math.sqrt(headVx * headVx + headVy * headVy)
  const maxSpeed = 420
  if (speed > maxSpeed) { headVx *= maxSpeed / speed; headVy *= maxSpeed / speed }

  head.x += headVx * dt
  head.y += headVy * dt

  // body chain follows head
  followChain(dragon.body, head.x, head.y, BODY_SEG)

  // --- Quadruped gait system ---
  const legConfigs = [
    { attach: FORELEG_ATTACH, side: -1, segLen: FORELEG_SEG, joints: dragon.leftForeLeg },
    { attach: FORELEG_ATTACH, side: 1, segLen: FORELEG_SEG, joints: dragon.rightForeLeg },
    { attach: HINDLEG_ATTACH, side: -1, segLen: HINDLEG_SEG, joints: dragon.leftHindLeg },
    { attach: HINDLEG_ATTACH, side: 1, segLen: HINDLEG_SEG, joints: dragon.rightHindLeg },
  ]

  // Initialize feet positions on first frame
  if (!feetInitialized) {
    for (let i = 0; i < 4; i++) {
      const cfg = legConfigs[i]!
      const anchor = limbAnchor(dragon.body, cfg.attach, cfg.side, BODY_WIDTHS[cfg.attach]!)
      const reach = cfg.segLen * (cfg.joints.length - 1)
      const foot = feet[i]!
      foot.x = anchor.x
      foot.y = anchor.y + reach * 0.8
      foot.fromX = foot.x
      foot.fromY = foot.y
      foot.toX = foot.x
      foot.toY = foot.y
    }
    feetInitialized = true
  }

  // Movement direction for anticipatory stepping
  const moveVx = speed > 5 ? headVx / speed : 0

  for (let i = 0; i < 4; i++) {
    const cfg = legConfigs[i]!
    const anchor = limbAnchor(dragon.body, cfg.attach, cfg.side, BODY_WIDTHS[cfg.attach]!)
    const reach = cfg.segLen * (cfg.joints.length - 1)
    const foot = feet[i]!

    // Ideal foot rest position: below attachment, slightly ahead
    const restX = anchor.x + moveVx * cfg.segLen * 0.5
    const restY = anchor.y + reach * 0.8

    if (foot.stepping) {
      // Animate step with arc
      foot.stepT += dt * STEP_SPEED
      if (foot.stepT >= 1) {
        foot.stepT = 1
        foot.stepping = false
        foot.x = foot.toX
        foot.y = foot.toY
      } else {
        const t = foot.stepT
        const smooth = t * t * (3 - 2 * t) // smoothstep
        foot.x = foot.fromX + (foot.toX - foot.fromX) * smooth
        foot.y = foot.fromY + (foot.toY - foot.fromY) * smooth - Math.sin(t * Math.PI) * STEP_HEIGHT
      }
    } else {
      // Check if step needed
      const fdx = restX - foot.x
      const fdy = restY - foot.y
      const footDist = Math.sqrt(fdx * fdx + fdy * fdy)
      const threshold = cfg.segLen * 1.5

      if (footDist > threshold) {
        // Gait coordination: only step if the OTHER diagonal pair is not stepping
        const myPair = GAIT_PAIR_A.includes(i) ? GAIT_PAIR_A : GAIT_PAIR_B
        const otherPair = GAIT_PAIR_A.includes(i) ? GAIT_PAIR_B : GAIT_PAIR_A
        const otherBusy = feet[otherPair[0]!]!.stepping || feet[otherPair[1]!]!.stepping

        if (!otherBusy) {
          // Start stepping this foot
          foot.stepping = true
          foot.stepT = 0
          foot.fromX = foot.x
          foot.fromY = foot.y
          foot.toX = restX + moveVx * cfg.segLen * 0.8
          foot.toY = restY

          // Also trigger diagonal partner
          const partnerIdx = myPair[0] === i ? myPair[1]! : myPair[0]!
          const pFoot = feet[partnerIdx]!
          if (!pFoot.stepping) {
            const pCfg = legConfigs[partnerIdx]!
            const pAnchor = limbAnchor(dragon.body, pCfg.attach, pCfg.side, BODY_WIDTHS[pCfg.attach]!)
            const pReach = pCfg.segLen * (pCfg.joints.length - 1)
            pFoot.stepping = true
            pFoot.stepT = 0
            pFoot.fromX = pFoot.x
            pFoot.fromY = pFoot.y
            pFoot.toX = pAnchor.x + moveVx * pCfg.segLen * 1.3
            pFoot.toY = pAnchor.y + pReach * 0.8
          }
        }
      }
    }

    // Solve leg IK: shoulder → foot
    solveLegIK(cfg.joints, anchor.x, anchor.y, foot.x, foot.y, cfg.segLen)
  }
}

// --- Obstacle from dragon body ---

function buildBodyPolygon(body: Joint[]): Point[] {
  const left: Point[] = []
  const right: Point[] = []

  for (let i = 0; i < body.length; i++) {
    const curr = body[i]!
    const next = body[Math.min(i + 1, body.length - 1)]!
    const prev = body[Math.max(i - 1, 0)]!
    const dx = next.x - prev.x
    const dy = next.y - prev.y
    const len = Math.sqrt(dx * dx + dy * dy)
    if (len < 0.01) continue
    const nx = -dy / len
    const ny = dx / len
    const w = BODY_WIDTHS[i]! + 4 // slight padding
    left.push({ x: curr.x + nx * w, y: curr.y + ny * w })
    right.push({ x: curr.x - nx * w, y: curr.y - ny * w })
  }

  // close polygon: left forward, right backward
  return [...left, ...right.reverse()]
}

function getDragonObstacle(dragon: ArticulatedDragon): BandObstacle {
  return {
    kind: 'polygon',
    points: buildBodyPolygon(dragon.body),
    horizontalPadding: Math.round(BODY_LINE_HEIGHT * 0.6),
    verticalPadding: Math.round(BODY_LINE_HEIGHT * 0.2),
  }
}

// --- Fire breath ---

type FireParticle = {
  x: number
  y: number
  vx: number
  vy: number
  life: number
  size: number
}

let breathing = false
const fireParticles: FireParticle[] = []

function updateFireBreath(dragon: ArticulatedDragon, dt: number): void {
  const head = dragon.body[0]!
  const neck = dragon.body[1]!
  const forwardAngle = Math.atan2(head.y - neck.y, head.x - neck.x)
  const snoutX = head.x + 28 * Math.cos(forwardAngle)
  const snoutY = head.y + 28 * Math.sin(forwardAngle)

  if (breathing) {
    // Spawn fire particles from snout
    for (let i = 0; i < 6; i++) {
      const spread = (Math.random() - 0.5) * 0.7
      const angle = forwardAngle + spread
      const spd = 180 + Math.random() * 280
      fireParticles.push({
        x: snoutX + (Math.random() - 0.5) * 6,
        y: snoutY + (Math.random() - 0.5) * 6,
        vx: Math.cos(angle) * spd,
        vy: Math.sin(angle) * spd,
        life: 0.4 + Math.random() * 0.5,
        size: 3 + Math.random() * 5,
      })
    }
  }

  // Update existing particles
  for (let i = fireParticles.length - 1; i >= 0; i--) {
    const p = fireParticles[i]!
    p.x += p.vx * dt
    p.y += p.vy * dt
    p.vy -= 50 * dt  // fire rises
    p.vx *= 0.96
    p.vy *= 0.96
    p.life -= dt
    p.size += 18 * dt
    if (p.life <= 0) {
      fireParticles.splice(i, 1)
    }
  }
}

// --- Fire–text collision ---

const burningSpans = new Map<HTMLSpanElement, number>()
const BURN_DURATION = 0.2

function checkFireTextCollision(time: number): void {
  if (fireParticles.length === 0 || !committedTextProjection) return
  const lines = committedTextProjection.bodyLines
  for (const p of fireParticles) {
    for (let i = 0; i < lines.length; i++) {
      const el = textLinePool[i]
      if (!el || burningSpans.has(el)) continue
      const line = lines[i]!
      if (
        p.x >= line.x && p.x <= line.x + line.width &&
        p.y >= line.y && p.y <= line.y + BODY_LINE_HEIGHT
      ) {
        burningSpans.set(el, time)
        el.style.color = '#e03020'
      }
    }
  }
  // revert expired
  for (const [el, t0] of burningSpans) {
    if (time - t0 >= BURN_DURATION) {
      burningSpans.delete(el)
      el.style.color = ''
    }
  }
}

function drawFireBreath(ctx: CanvasRenderingContext2D): void {
  if (fireParticles.length === 0) return
  const prev = ctx.globalCompositeOperation
  ctx.globalCompositeOperation = 'lighter'

  for (const p of fireParticles) {
    const t = p.life
    const r = p.size
    const grad = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, r)

    if (t > 0.6) {
      // bright core: white-yellow
      grad.addColorStop(0, `rgba(255, 255, 220, ${t * 0.9})`)
      grad.addColorStop(0.4, `rgba(255, 200, 60, ${t * 0.7})`)
      grad.addColorStop(1, `rgba(255, 100, 20, 0)`)
    } else if (t > 0.3) {
      // mid: orange-red
      grad.addColorStop(0, `rgba(255, 140, 30, ${t * 0.8})`)
      grad.addColorStop(0.5, `rgba(220, 50, 10, ${t * 0.5})`)
      grad.addColorStop(1, `rgba(150, 20, 0, 0)`)
    } else {
      // dying: dark red smoke
      grad.addColorStop(0, `rgba(180, 30, 5, ${t * 0.6})`)
      grad.addColorStop(0.5, `rgba(80, 10, 0, ${t * 0.3})`)
      grad.addColorStop(1, `rgba(40, 5, 0, 0)`)
    }

    ctx.beginPath()
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2)
    ctx.fillStyle = grad
    ctx.fill()
  }

  ctx.globalCompositeOperation = prev
}

// --- Drawing ---

function drawDragon(ctx: CanvasRenderingContext2D, dragon: ArticulatedDragon, dpr: number, time: number): void {
  ctx.save()
  ctx.scale(dpr, dpr)

  const speed = Math.sqrt(headVx * headVx + headVy * headVy)

  // --- z-order: far limbs → body → near limbs → head ---

  // far-side legs (drawn behind body)
  drawDigitigradeLeg(ctx, dragon.rightForeLeg, 8, '#222233')
  drawDigitigradeLeg(ctx, dragon.rightHindLeg, 10, '#222233')
  drawClaw(ctx, dragon.rightForeLeg, 10)
  drawClaw(ctx, dragon.rightHindLeg, 12)

  // body
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  for (let i = 0; i < dragon.body.length - 1; i++) {
    const a = dragon.body[i]!
    const b = dragon.body[i + 1]!
    const w = BODY_WIDTHS[i]! * 2
    ctx.beginPath()
    ctx.moveTo(a.x, a.y)
    ctx.lineTo(b.x, b.y)
    // neck is slightly lighter, torso darkest, tail fades
    ctx.strokeStyle = i < 6 ? '#2e2e40' : '#2a2a3a'
    ctx.lineWidth = w
    ctx.stroke()
  }

  // body highlight (dorsal ridge)
  for (let i = 0; i < dragon.body.length - 1; i++) {
    const a = dragon.body[i]!
    const b = dragon.body[i + 1]!
    const w = BODY_WIDTHS[i]! * 0.6
    ctx.beginPath()
    ctx.moveTo(a.x, a.y)
    ctx.lineTo(b.x, b.y)
    ctx.strokeStyle = 'rgba(80, 80, 110, 0.25)'
    ctx.lineWidth = w
    ctx.stroke()
  }

  // dorsal spines along the back
  drawDorsalSpines(ctx, dragon.body, time)

  // near-side legs (drawn on top of body)
  drawDigitigradeLeg(ctx, dragon.leftForeLeg, 8, '#2e2e40')
  drawDigitigradeLeg(ctx, dragon.leftHindLeg, 10, '#2e2e40')
  drawClaw(ctx, dragon.leftForeLeg, 10)
  drawClaw(ctx, dragon.leftHindLeg, 12)

  // head
  const head = dragon.body[0]!
  const neck = dragon.body[1]!
  const headAngle = Math.atan2(head.y - neck.y, head.x - neck.x) + Math.PI
  drawHead(ctx, head, headAngle, speed, time)

  // fire breath (drawn on top of everything)
  drawFireBreath(ctx)

  ctx.restore()
}

function drawDigitigradeLeg(ctx: CanvasRenderingContext2D, joints: Joint[], baseWidth: number, color: string): void {
  if (joints.length < 2) return
  // draw segments with tapering width
  const widths = [baseWidth, baseWidth * 0.7, baseWidth * 0.5, baseWidth * 0.3]
  ctx.lineCap = 'round'
  for (let i = 0; i < joints.length - 1; i++) {
    const a = joints[i]!
    const b = joints[i + 1]!
    ctx.beginPath()
    ctx.moveTo(a.x, a.y)
    ctx.lineTo(b.x, b.y)
    ctx.strokeStyle = color
    ctx.lineWidth = widths[i] ?? 2
    ctx.stroke()
  }

  // joint knobs
  for (let i = 1; i < joints.length - 1; i++) {
    ctx.beginPath()
    ctx.arc(joints[i]!.x, joints[i]!.y, (widths[i] ?? 2) * 0.6, 0, Math.PI * 2)
    ctx.fillStyle = '#3a3a4e'
    ctx.fill()
  }
}

function drawClaw(ctx: CanvasRenderingContext2D, joints: Joint[], clawLen: number): void {
  if (joints.length < 2) return
  const tip = joints[joints.length - 1]!
  const prev = joints[joints.length - 2]!
  const angle = Math.atan2(tip.y - prev.y, tip.x - prev.x)
  // 3 claw tines
  for (let i = -1; i <= 1; i++) {
    const a = angle + i * 0.35
    ctx.beginPath()
    ctx.moveTo(tip.x, tip.y)
    ctx.lineTo(tip.x + Math.cos(a) * clawLen, tip.y + Math.sin(a) * clawLen)
    ctx.strokeStyle = '#0d0d14'
    ctx.lineWidth = 1.5
    ctx.stroke()
  }
}

function drawDorsalSpines(ctx: CanvasRenderingContext2D, body: Joint[], _time: number): void {
  // spines along neck and upper torso (joints 1-12)
  for (let i = 1; i < 13; i++) {
    const curr = body[i]!
    const next = body[Math.min(i + 1, body.length - 1)]!
    const prev = body[Math.max(i - 1, 0)]!
    const dx = next.x - prev.x
    const dy = next.y - prev.y
    const len = Math.sqrt(dx * dx + dy * dy)
    if (len < 0.01) continue
    const nx = -dy / len
    const ny = dx / len
    // spine height varies: taller on neck, shorter on torso
    const spineH = i < 6 ? 8 + (6 - i) * 1.5 : 6 - (i - 6) * 0.4
    if (spineH <= 0) continue
    ctx.beginPath()
    ctx.moveTo(curr.x + nx * BODY_WIDTHS[i]!, curr.y + ny * BODY_WIDTHS[i]!)
    ctx.lineTo(curr.x + nx * (BODY_WIDTHS[i]! + spineH), curr.y + ny * (BODY_WIDTHS[i]! + spineH))
    ctx.strokeStyle = '#1a1a28'
    ctx.lineWidth = 1.5
    ctx.stroke()
  }
}

function drawHead(ctx: CanvasRenderingContext2D, head: Joint, angle: number, _speed: number, time: number): void {
  ctx.save()
  ctx.translate(head.x, head.y)
  ctx.rotate(angle)

  // elongated skull
  ctx.beginPath()
  ctx.ellipse(0, 0, 18, 11, 0, 0, Math.PI * 2)
  ctx.fillStyle = '#2e2e40'
  ctx.fill()

  // snout (longer, more angular)
  ctx.beginPath()
  ctx.moveTo(-18, -5)
  ctx.lineTo(-28, -2)
  ctx.lineTo(-28, 2)
  ctx.lineTo(-18, 5)
  ctx.closePath()
  ctx.fillStyle = '#2a2a3a'
  ctx.fill()

  // jaw line
  ctx.beginPath()
  ctx.moveTo(-10, 6)
  ctx.lineTo(-26, 2)
  ctx.strokeStyle = '#1a1a28'
  ctx.lineWidth = 1
  ctx.stroke()

  // nostrils
  for (const side of [-1, 1]) {
    ctx.beginPath()
    ctx.arc(-25, side * 2, 1, 0, Math.PI * 2)
    ctx.fillStyle = '#1a1a28'
    ctx.fill()
  }

  // large backward-curving horns
  for (const side of [-1, 1]) {
    ctx.beginPath()
    ctx.moveTo(8, side * 8)
    ctx.quadraticCurveTo(20, side * 10, 24, side * 20)
    ctx.quadraticCurveTo(22, side * 16, 18, side * 12)
    ctx.lineTo(8, side * 8)
    ctx.closePath()
    ctx.fillStyle = '#0d0d14'
    ctx.fill()
  }

  // small ear/horn nubs
  for (const side of [-1, 1]) {
    ctx.beginPath()
    ctx.moveTo(4, side * 9)
    ctx.lineTo(2, side * 14)
    ctx.lineTo(6, side * 10)
    ctx.closePath()
    ctx.fillStyle = '#1a1a28'
    ctx.fill()
  }

  // eyes — amber glow
  const eyeGlow = 0.7 + Math.sin(time * 3) * 0.3
  for (const side of [-1, 1]) {
    // eye socket shadow
    ctx.beginPath()
    ctx.ellipse(-6, side * 5.5, 3.5, 2.5, 0, 0, Math.PI * 2)
    ctx.fillStyle = '#0d0d14'
    ctx.fill()

    // iris
    ctx.beginPath()
    ctx.ellipse(-6, side * 5.5, 2.5, 2, 0, 0, Math.PI * 2)
    ctx.fillStyle = `rgba(255, 180, 40, ${eyeGlow})`
    ctx.fill()

    // slit pupil
    ctx.beginPath()
    ctx.ellipse(-6, side * 5.5, 0.8, 1.8, 0, 0, Math.PI * 2)
    ctx.fillStyle = '#0a0008'
    ctx.fill()
  }

  ctx.restore()
}

// --- Text layout ---

function layoutParagraphs(
  paragraphs: PreparedTextWithSegments[],
  region: Rect,
  lineHeight: number,
  obstacle: BandObstacle,
): PositionedLine[] {
  let lineTop = region.y
  const lines: PositionedLine[] = []

  for (let paraIndex = 0; paraIndex < paragraphs.length; paraIndex++) {
    const prepared = paragraphs[paraIndex]!
    let cursor: LayoutCursor = { segmentIndex: 0, graphemeIndex: 0 }
    let paragraphDone = false
    let isFirstLine = true

    while (!paragraphDone) {
      if (lineTop + lineHeight > region.y + region.height) return lines

      const bandTop = lineTop
      const bandBottom = lineTop + lineHeight
      const interval = getPolygonIntervalForBand(
        obstacle.points,
        bandTop,
        bandBottom,
        obstacle.horizontalPadding,
        obstacle.verticalPadding,
      )
      const blocked: Interval[] = interval === null ? [] : [interval]

      const slots = carveTextLineSlots(
        { left: region.x, right: region.x + region.width },
        blocked,
      )

      if (slots.length === 0) {
        lineTop += lineHeight
        continue
      }

      for (let slotIndex = 0; slotIndex < slots.length; slotIndex++) {
        const slot = slots[slotIndex]!
        const width = slot.right - slot.left
        const line = layoutNextLine(prepared, cursor, width)
        if (line === null) { paragraphDone = true; break }

        lines.push({
          x: Math.round(slot.left),
          y: Math.round(lineTop),
          width: line.width,
          text: line.text,
          isParaStart: isFirstLine,
        })
        cursor = line.end
        isFirstLine = false
      }

      lineTop += lineHeight
    }
  }

  return lines
}

// --- DOM sync ---

function bodyLinesEqual(a: PositionedLine[], b: PositionedLine[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const l = a[i]!
    const r = b[i]!
    if (l.x !== r.x || l.y !== r.y || l.width !== r.width || l.text !== r.text || l.isParaStart !== r.isParaStart) return false
  }
  return true
}

function projectText(projection: TextProjection): void {
  chapterNum.style.left = `${projection.pageWidth > 600 ? 60 : 24}px`
  chapterNum.style.top = `${projection.pageWidth > 600 ? 36 : 20}px`

  const headlineSize = Math.round(Math.min(42, Math.max(24, projection.pageWidth * 0.04)))
  headline.style.font = `700 ${headlineSize}px ${headlineFontFamily}`
  headline.style.left = `${projection.pageWidth > 600 ? 60 : 24}px`
  headline.style.top = `${projection.headlineTop}px`
  headline.style.letterSpacing = '0.04em'

  syncPool(projection.bodyLines.length)
  for (let i = 0; i < projection.bodyLines.length; i++) {
    const line = projection.bodyLines[i]!
    const el = textLinePool[i]!
    el.textContent = line.text
    el.style.left = `${line.x}px`
    el.style.top = `${line.y}px`
    el.style.font = bodyFont
    el.style.lineHeight = `${BODY_LINE_HEIGHT}px`
  }
}

// --- Page layout ---

function computeLayout(pageWidth: number, pageHeight: number): {
  gutter: number
  headlineTop: number
  copyTop: number
  columnWidth: number
} {
  const isNarrow = pageWidth < 600
  const gutter = isNarrow ? 24 : Math.round(Math.max(52, pageWidth * 0.06))
  const chapterNumHeight = 16
  const headlineGap = isNarrow ? 6 : 10
  const headlineSize = Math.round(Math.min(42, Math.max(24, pageWidth * 0.04)))
  const headlineTop = (isNarrow ? 20 : 36) + chapterNumHeight + headlineGap
  const copyGap = Math.round(Math.max(20, headlineSize * 0.8))
  const copyTop = headlineTop + headlineSize + copyGap
  const columnWidth = Math.min(640, pageWidth - gutter * 2)

  return { gutter, headlineTop, copyTop, columnWidth }
}

// --- Render ---

let animationTime = 0

function render(now: number): boolean {
  const dt = lastFrameTime === null ? 0.016 : Math.min((now - lastFrameTime) / 1000, 0.05)
  lastFrameTime = now
  animationTime += dt

  const pageWidth = root.clientWidth
  const pageHeight = root.clientHeight
  const dpr = window.devicePixelRatio || 1

  // resize canvas
  const cw = Math.round(pageWidth * dpr)
  const ch = Math.round(pageHeight * dpr)
  if (canvas.width !== cw || canvas.height !== ch) {
    canvas.width = cw
    canvas.height = ch
  }

  const ctx = canvas.getContext('2d')
  if (!ctx) return false

  ctx.clearRect(0, 0, cw, ch)

  const { gutter, headlineTop, copyTop, columnWidth } = computeLayout(pageWidth, pageHeight)

  // update dragon
  updateArticulatedDragon(dragon, dt, animationTime)
  updateFireBreath(dragon, dt)
  checkFireTextCollision(animationTime)

  // draw dragon
  drawDragon(ctx, dragon, dpr, animationTime)

  // obstacle from body
  const obstacle = getDragonObstacle(dragon)
  const columnLeft = Math.round((pageWidth - columnWidth) / 2)
  const region: Rect = {
    x: columnLeft,
    y: copyTop,
    width: columnWidth,
    height: pageHeight - copyTop - gutter,
  }

  const bodyLines = layoutParagraphs(preparedParagraphs, region, BODY_LINE_HEIGHT, obstacle)

  const projection: TextProjection = {
    pageWidth,
    pageHeight,
    headlineTop,
    bodyLines,
  }

  if (
    committedTextProjection === null ||
    committedTextProjection.pageWidth !== projection.pageWidth ||
    committedTextProjection.pageHeight !== projection.pageHeight ||
    committedTextProjection.headlineTop !== projection.headlineTop ||
    !bodyLinesEqual(committedTextProjection.bodyLines, projection.bodyLines)
  ) {
    projectText(projection)
    committedTextProjection = projection
  }

  return true
}

let scheduled = false
function scheduleRender(): void {
  if (scheduled) return
  scheduled = true
  requestAnimationFrame(function frame(now) {
    scheduled = false
    if (render(now)) scheduleRender()
  })
}

// --- Events ---

window.addEventListener('resize', scheduleRender)
document.addEventListener('mousemove', event => {
  pointer.x = event.clientX
  pointer.y = event.clientY
  scheduleRender()
})
document.addEventListener('touchmove', event => {
  const touch = event.touches[0]
  if (touch) {
    pointer.x = touch.clientX
    pointer.y = touch.clientY
    scheduleRender()
  }
}, { passive: true })

// fire breath on click / long press
document.addEventListener('mousedown', event => {
  if (event.button === 0) { breathing = true; scheduleRender() }
})
document.addEventListener('mouseup', () => { breathing = false })
document.addEventListener('touchstart', () => { breathing = true; scheduleRender() }, { passive: true })
document.addEventListener('touchend', () => { breathing = false })

// --- Font selector ---

const fontSelect = document.getElementById('font-select') as HTMLSelectElement

function initFontSelector(): void {
  const testText = '가'
  const baseline = document.createElement('span')
  baseline.style.font = '20px monospace'
  baseline.style.position = 'absolute'
  baseline.style.visibility = 'hidden'
  baseline.textContent = testText
  document.body.appendChild(baseline)
  const baselineWidth = baseline.getBoundingClientRect().width

  for (const font of KOREAN_FONTS) {
    const probe = document.createElement('span')
    probe.style.font = `20px ${font.family}, monospace`
    probe.style.position = 'absolute'
    probe.style.visibility = 'hidden'
    probe.textContent = testText
    document.body.appendChild(probe)
    const probeWidth = probe.getBoundingClientRect().width
    document.body.removeChild(probe)

    if (Math.abs(probeWidth - baselineWidth) > 0.5) {
      const option = document.createElement('option')
      option.value = font.family
      option.textContent = font.name
      option.style.fontFamily = font.family
      if (font.family === currentFontFamily) option.selected = true
      fontSelect.appendChild(option)
    }
  }

  document.body.removeChild(baseline)

  fontSelect.addEventListener('change', () => {
    currentFontFamily = fontSelect.value
    bodyFont = `20px ${currentFontFamily}`
    headlineFontFamily = currentFontFamily
    preparedByKey.clear()
    preparedParagraphs = paragraphs.map(p => getPrepared(p, bodyFont))
    committedTextProjection = null
    scheduleRender()
  })
}

// --- Mount ---

stage.append(chapterNum, headline, canvas)
initFontSelector()
pointer.x = root.clientWidth * 0.5
pointer.y = root.clientHeight * 0.4
scheduleRender()
