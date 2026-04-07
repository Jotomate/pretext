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
  leftWing: Joint[]
  rightWing: Joint[]
  leftArm: Joint[]
  rightArm: Joint[]
  leftLeg: Joint[]
  rightLeg: Joint[]
}

// Dragon skeleton config
const BODY_COUNT = 16
const BODY_SEG = 16
const WING_COUNT = 5
const WING_SEG = 28
const ARM_COUNT = 3
const ARM_SEG = 14
const LEG_COUNT = 3
const LEG_SEG = 16
const WING_ATTACH = 3   // body joint index
const ARM_ATTACH = 4
const LEG_ATTACH = 9

// Body width profile (head→tail)
const BODY_WIDTHS = [7, 9, 12, 15, 17, 18, 18, 17, 16, 14, 12, 10, 8, 6, 4, 2]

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

// --- Init dragon ---

const pointer = { x: -Infinity, y: -Infinity }
const root = document.documentElement

function initArticulatedDragon(cx: number, cy: number): ArticulatedDragon {
  return {
    body: makeChain(BODY_COUNT, cx, cy),
    leftWing: makeChain(WING_COUNT, cx, cy),
    rightWing: makeChain(WING_COUNT, cx, cy),
    leftArm: makeChain(ARM_COUNT, cx, cy),
    rightArm: makeChain(ARM_COUNT, cx, cy),
    leftLeg: makeChain(LEG_COUNT, cx, cy),
    rightLeg: makeChain(LEG_COUNT, cx, cy),
  }
}

let dragon = initArticulatedDragon(root.clientWidth * 0.5, root.clientHeight * 0.4)
let headVx = 0
let headVy = 0

function updateArticulatedDragon(dragon: ArticulatedDragon, dt: number, time: number): void {
  const head = dragon.body[0]!

  // head follows cursor with spring physics
  const dx = pointer.x - head.x
  const dy = pointer.y - head.y
  const dist = Math.sqrt(dx * dx + dy * dy)
  if (dist > 1) {
    const force = 350
    headVx += (dx / dist) * force * dt
    headVy += (dy / dist) * force * dt
  }
  headVx *= 0.94
  headVy *= 0.94
  const speed = Math.sqrt(headVx * headVx + headVy * headVy)
  const maxSpeed = 500
  if (speed > maxSpeed) { headVx *= maxSpeed / speed; headVy *= maxSpeed / speed }

  head.x += headVx * dt
  head.y += headVy * dt

  // body chain follows head
  followChain(dragon.body, head.x, head.y, BODY_SEG)

  // wing flap based on speed + time
  const flapPhase = time * 4 + Math.sin(time * 2.5) * 0.5
  const flapAmount = 12 + Math.min(speed * 0.08, 20)

  // left wing
  const lw = limbAnchor(dragon.body, WING_ATTACH, -1, BODY_WIDTHS[WING_ATTACH]!)
  const lwBaseX = lw.x + Math.cos(lw.angle - Math.PI * 0.6) * 10
  const lwBaseY = lw.y + Math.sin(lw.angle - Math.PI * 0.6) * 10 - Math.sin(flapPhase) * flapAmount
  followChain(dragon.leftWing, lwBaseX, lwBaseY, WING_SEG)

  // right wing
  const rw = limbAnchor(dragon.body, WING_ATTACH, 1, BODY_WIDTHS[WING_ATTACH]!)
  const rwBaseX = rw.x + Math.cos(rw.angle + Math.PI * 0.6) * 10
  const rwBaseY = rw.y + Math.sin(rw.angle + Math.PI * 0.6) * 10 - Math.sin(flapPhase + Math.PI) * flapAmount
  followChain(dragon.rightWing, rwBaseX, rwBaseY, WING_SEG)

  // arms
  const la = limbAnchor(dragon.body, ARM_ATTACH, -1, BODY_WIDTHS[ARM_ATTACH]!)
  followChain(dragon.leftArm, la.x, la.y, ARM_SEG)
  // gravity on arms
  for (let i = 1; i < dragon.leftArm.length; i++) dragon.leftArm[i]!.y += 30 * dt

  const ra = limbAnchor(dragon.body, ARM_ATTACH, 1, BODY_WIDTHS[ARM_ATTACH]!)
  followChain(dragon.rightArm, ra.x, ra.y, ARM_SEG)
  for (let i = 1; i < dragon.rightArm.length; i++) dragon.rightArm[i]!.y += 30 * dt

  // legs
  const ll = limbAnchor(dragon.body, LEG_ATTACH, -1, BODY_WIDTHS[LEG_ATTACH]!)
  followChain(dragon.leftLeg, ll.x, ll.y, LEG_SEG)
  for (let i = 1; i < dragon.leftLeg.length; i++) dragon.leftLeg[i]!.y += 50 * dt

  const rl = limbAnchor(dragon.body, LEG_ATTACH, 1, BODY_WIDTHS[LEG_ATTACH]!)
  followChain(dragon.rightLeg, rl.x, rl.y, LEG_SEG)
  for (let i = 1; i < dragon.rightLeg.length; i++) dragon.rightLeg[i]!.y += 50 * dt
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

// --- Drawing ---

function drawDragon(ctx: CanvasRenderingContext2D, dragon: ArticulatedDragon, dpr: number, time: number): void {
  ctx.save()
  ctx.scale(dpr, dpr)

  const speed = Math.sqrt(headVx * headVx + headVy * headVy)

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
    ctx.strokeStyle = i < 3 ? '#a01818' : '#8b1a1a'
    ctx.lineWidth = w
    ctx.stroke()
  }

  // body highlight
  for (let i = 0; i < dragon.body.length - 1; i++) {
    const a = dragon.body[i]!
    const b = dragon.body[i + 1]!
    const w = BODY_WIDTHS[i]! * 0.8
    ctx.beginPath()
    ctx.moveTo(a.x, a.y)
    ctx.lineTo(b.x, b.y)
    ctx.strokeStyle = 'rgba(200, 60, 60, 0.3)'
    ctx.lineWidth = w
    ctx.stroke()
  }

  // wing membrane
  drawWingMembrane(ctx, dragon.body, WING_ATTACH, dragon.leftWing, 'rgba(139, 26, 26, 0.2)', 'rgba(180, 40, 40, 0.15)')
  drawWingMembrane(ctx, dragon.body, WING_ATTACH, dragon.rightWing, 'rgba(139, 26, 26, 0.2)', 'rgba(180, 40, 40, 0.15)')

  // wing bones
  drawLimb(ctx, dragon.leftWing, 3, '#8b1a1a')
  drawLimb(ctx, dragon.rightWing, 3, '#8b1a1a')

  // arms
  drawLimb(ctx, dragon.leftArm, 3, '#7a1515')
  drawLimb(ctx, dragon.rightArm, 3, '#7a1515')

  // legs
  drawLimb(ctx, dragon.leftLeg, 4, '#7a1515')
  drawLimb(ctx, dragon.rightLeg, 4, '#7a1515')

  // claws on limb tips
  drawClaw(ctx, dragon.leftArm)
  drawClaw(ctx, dragon.rightArm)
  drawClaw(ctx, dragon.leftLeg)
  drawClaw(ctx, dragon.rightLeg)

  // head
  const head = dragon.body[0]!
  const neck = dragon.body[1]!
  const headAngle = Math.atan2(head.y - neck.y, head.x - neck.x) + Math.PI
  drawHead(ctx, head, headAngle, speed, time)

  ctx.restore()
}

function drawWingMembrane(
  ctx: CanvasRenderingContext2D,
  body: Joint[],
  attachIdx: number,
  wing: Joint[],
  fillColor: string,
  strokeColor: string,
): void {
  if (wing.length < 2) return
  const base = body[attachIdx]!
  ctx.beginPath()
  ctx.moveTo(base.x, base.y)
  for (let i = 0; i < wing.length; i++) {
    ctx.lineTo(wing[i]!.x, wing[i]!.y)
  }
  // connect back through body
  const endIdx = Math.min(attachIdx + 3, body.length - 1)
  for (let i = endIdx; i >= attachIdx; i--) {
    ctx.lineTo(body[i]!.x, body[i]!.y)
  }
  ctx.closePath()
  ctx.fillStyle = fillColor
  ctx.fill()
  ctx.strokeStyle = strokeColor
  ctx.lineWidth = 1
  ctx.stroke()
}

function drawLimb(ctx: CanvasRenderingContext2D, joints: Joint[], width: number, color: string): void {
  if (joints.length < 2) return
  ctx.beginPath()
  ctx.moveTo(joints[0]!.x, joints[0]!.y)
  for (let i = 1; i < joints.length; i++) {
    ctx.lineTo(joints[i]!.x, joints[i]!.y)
  }
  ctx.strokeStyle = color
  ctx.lineWidth = width
  ctx.lineCap = 'round'
  ctx.stroke()

  // joint dots
  for (let i = 1; i < joints.length - 1; i++) {
    ctx.beginPath()
    ctx.arc(joints[i]!.x, joints[i]!.y, width * 0.7, 0, Math.PI * 2)
    ctx.fillStyle = color
    ctx.fill()
  }
}

function drawClaw(ctx: CanvasRenderingContext2D, joints: Joint[]): void {
  if (joints.length < 2) return
  const tip = joints[joints.length - 1]!
  const prev = joints[joints.length - 2]!
  const angle = Math.atan2(tip.y - prev.y, tip.x - prev.x)
  const clawLen = 6
  for (let i = -1; i <= 1; i++) {
    const a = angle + i * 0.4
    ctx.beginPath()
    ctx.moveTo(tip.x, tip.y)
    ctx.lineTo(tip.x + Math.cos(a) * clawLen, tip.y + Math.sin(a) * clawLen)
    ctx.strokeStyle = '#5a0a0a'
    ctx.lineWidth = 1.5
    ctx.stroke()
  }
}

function drawHead(ctx: CanvasRenderingContext2D, head: Joint, angle: number, speed: number, time: number): void {
  ctx.save()
  ctx.translate(head.x, head.y)
  ctx.rotate(angle)

  // skull shape
  ctx.beginPath()
  ctx.ellipse(0, 0, 14, 10, 0, 0, Math.PI * 2)
  ctx.fillStyle = '#a01818'
  ctx.fill()

  // snout
  ctx.beginPath()
  ctx.ellipse(-10, 0, 8, 6, 0, 0, Math.PI * 2)
  ctx.fillStyle = '#8b1a1a'
  ctx.fill()

  // horns
  for (const side of [-1, 1]) {
    ctx.beginPath()
    ctx.moveTo(6, side * 6)
    ctx.lineTo(14, side * 14)
    ctx.lineTo(10, side * 8)
    ctx.closePath()
    ctx.fillStyle = '#5a0a0a'
    ctx.fill()
  }

  // eyes
  const eyeGlow = 0.7 + Math.sin(time * 3) * 0.3
  for (const side of [-1, 1]) {
    ctx.beginPath()
    ctx.arc(-2, side * 5, 2.5, 0, Math.PI * 2)
    ctx.fillStyle = `rgba(255, 200, 50, ${eyeGlow})`
    ctx.fill()

    // pupil
    ctx.beginPath()
    ctx.arc(-2, side * 5, 1, 0, Math.PI * 2)
    ctx.fillStyle = '#1a0000'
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
