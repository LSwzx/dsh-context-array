import React, { useRef } from 'react'
import { AbsoluteFill, Easing, interpolate, useCurrentFrame, useVideoConfig } from 'remotion'
import { PAPER, INK, STAMP, SANS, MONO } from './theme'

const EM = Easing.bezier(0.7, 0, 0.3, 1)
const EO = Easing.bezier(0.16, 1, 0.3, 1)
const EB = Easing.bezier(0.42, 0, 0.12, 1)
const N = 240
const W = 1920
const H = 1080
const CX = 960
const CY = 520

const clamp = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' } as const
const ease = (frame: number, a: number, b: number, easing = EM) =>
  interpolate(frame, [a, b], [0, 1], { ...clamp, easing })

/** Polar radius profile of the single silhouette. */
function shape(t: number): number {
  const bubble = 150 / Math.pow(Math.abs(Math.cos(t)) ** 4 + Math.abs(Math.sin(t)) ** 4, 0.25)
  const tail = 46 * Math.exp(-((Math.atan2(Math.sin(t - 2.1), Math.cos(t - 2.1)) / 0.5) ** 2))
  return bubble + tail
}

function contour(radius: (t: number) => number): Array<[number, number]> {
  return Array.from({ length: N }, (_, i) => {
    const t = (i / N) * Math.PI * 2
    const r = radius(t)
    return [CX + Math.cos(t) * r, CY + Math.sin(t) * r] as [number, number]
  })
}

/** Blend two polar profiles through a perfect circle (中间必过圆). */
function blend(u: number, from: (t: number) => number, to: (t: number) => number): (t: number) => number {
  const e = EM(Math.min(Math.max(u, 0), 1))
  if (e < 0.5) {
    const a = e * 2
    return (t) => from(t) + (CIRCLE - from(t)) * a
  }
  const b = (e - 0.5) * 2
  return (t) => CIRCLE + (to(t) - CIRCLE) * b
}

const CIRCLE = 150
const bubbleR = (t: number) => shape(t)
const ringR = (t: number) => 150 + 8 * Math.sin(t * 3)
const dotR = (t: number) => 26 + 3 * Math.sin(t * 2)
const accentDot = (t: number) => 18

const DOTS = Array.from({ length: 256 * 256 }, (_, i) => ((i * 1103515245 + 12345) % 255) / 255)

export default function Scene({ anchors = {} }: { anchors?: Record<string, number> }) {
  const frame = useCurrentFrame()
  const { durationInFrames } = useVideoConfig()
  const canvas = useRef<HTMLCanvasElement | null>(null)

  const draw = (ctx: CanvasRenderingContext2D) => {
    const f = frame
    // camera: slow push + impact shake
    const push = interpolate(f, [0, durationInFrames], [1, 1.055], clamp)
    const impactAt = (hit: number) => (f >= hit ? 8 * Math.exp(-(f - hit) / 4) * Math.sin((f - hit) * 1.6) : 0)
    const shake = impactAt(42) + impactAt(70) + impactAt(100)

    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.fillStyle = PAPER
    ctx.fillRect(0, 0, W, H)

    // colored field wipes (layered opaque, soft radial edge)
    const fields: Array<[number, string]> = [
      [0, PAPER],
      [24, STAMP],
      [62, '#2438E8'],
      [100, PAPER],
    ]
    for (let i = 0; i < fields.length; i += 1) {
      const [start, color] = fields[i]
      if (f < start - 8) continue
      let alpha = i === 0 ? 1 : ease(f, start - 8, start + 6, EB)
      const next = fields[i + 1]
      if (next && f > next[0] - 8) alpha *= 1 - ease(f, next[0] - 8, next[0] + 6, EB)
      if (alpha <= 0.001) continue
      const g = ctx.createRadialGradient(CX, CY, 0, CX, CY, 1500)
      g.addColorStop(0, color)
      g.addColorStop(0.82, color)
      g.addColorStop(1, 'rgba(0,0,0,0)')
      ctx.globalAlpha = alpha
      ctx.fillStyle = g
      ctx.beginPath()
      ctx.arc(CX, CY, 1500, 0, Math.PI * 2)
      ctx.fill()
      ctx.globalAlpha = 1
    }

    ctx.save()
    ctx.translate(CX + Math.sin(f / 23) * 3 + shake, CY + Math.cos(f / 31) * 2)
    ctx.scale(push, push * (1 - 0.06 * Math.exp(-Math.max(0, f - 42) / 3) * (f >= 42 && f < 48 ? 1 : 0)))
    ctx.translate(-CX, -CY)

    // silhouette progression
    let radius: (t: number) => number = CIRCLE
    if (f < 42) radius = blend(ease(f, 14, 40), () => CIRCLE, bubbleR)
    else if (f < 70) radius = blend(ease(f, 42, 68), bubbleR, ringR)
    else if (f < 100) radius = blend(ease(f, 70, 98), ringR, dotR)
    else radius = blend(ease(f, 100, 118), dotR, accentDot)

    const hole = f >= 42 && f < 70 ? 88 * ease(f, 44, 66) : 0
    const move = ease(f, 100, 126)
    const dotX = CX + (668 - CX) * move
    const dotY = CY + (596 - CY) * move

    ctx.save()
    ctx.translate(dotX - CX, dotY - CY)
    const pts = contour(radius)
    const scale = interpolate(f, [0, 16], [0.4, 1], { ...clamp, easing: EO })
    ctx.translate(CX, CY)
    ctx.scale(scale, scale)
    ctx.translate(-CX, -CY)
    ctx.beginPath()
    pts.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)))
    ctx.closePath()
    if (hole > 0.5) {
      ctx.moveTo(CX + hole, CY)
      ctx.arc(CX, CY, hole, 0, Math.PI * 2, true)
    }
    ctx.fillStyle = f >= 24 && f < 100 ? PAPER : STAMP
    ctx.fill('evenodd')
    ctx.restore()

    // impact ripple
    for (const hit of [42, 70, 100]) {
      const age = f - hit
      if (age >= 0 && age < 20) {
        ctx.beginPath()
        ctx.arc(dotX, dotY, 150 + age * 12, 0, Math.PI * 2)
        ctx.strokeStyle = PAPER
        ctx.globalAlpha = 0.5 * (1 - age / 20)
        ctx.lineWidth = 3
        ctx.stroke()
        ctx.globalAlpha = 1
      }
    }
    ctx.restore()

    // typography (paper ink, on clean paper after 100f)
    if (f >= 96) {
      const t = ease(f, 96, 120, EO)
      const fly = interpolate(t, [0, 1], [26, 0])
      ctx.globalAlpha = t
      ctx.fillStyle = INK
      ctx.font = `700 240px ${SANS}`
      ctx.textBaseline = 'alphabetic'
      ctx.fillText('通联', 700, 620 + fly)
      ctx.font = `500 46px ${SANS}`
      ctx.letterSpacing = '14px'
      ctx.fillText('多会话记忆', 706, 700 + fly)
      ctx.letterSpacing = '0px'
      ctx.font = `500 20px ${MONO}`
      ctx.fillStyle = '#908C89'
      ctx.fillText('CONTEXT ARRAY · LOCAL MEMORY', 706, 748 + fly)
      ctx.globalAlpha = 1
    }

    // header / footer framing
    ctx.fillStyle = INK
    ctx.font = `500 18px ${MONO}`
    ctx.fillText('08 / MORPH', 96, 92)
    ctx.textAlign = 'right'
    ctx.fillText('ONE SHAPE · EVERY STORY', W - 96, H - 72)
    ctx.textAlign = 'left'

    // deterministic grain + vignette (screen space)
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.globalAlpha = 0.05
    for (let y = 0; y < H; y += 8) {
      for (let x = 0; x < W; x += 8) {
        const v = DOTS[((y / 8) * 240 + x / 8 + f * 7) % DOTS.length]
        ctx.fillStyle = v > 0.5 ? '#000' : '#fff'
        ctx.fillRect(x + ((f * 13) % 8), y + ((f * 7) % 8), 3, 3)
      }
    }
    ctx.globalAlpha = 1
    const vig = ctx.createRadialGradient(CX, CY, 420, CX, CY, 1200)
    vig.addColorStop(0, 'rgba(0,0,0,0)')
    vig.addColorStop(1, 'rgba(0,0,0,0.16)')
    ctx.fillStyle = vig
    ctx.fillRect(0, 0, W, H)
  }

  return (
    <AbsoluteFill style={{ background: PAPER }}>
      <canvas
        ref={(el) => {
          canvas.current = el
          const ctx = el?.getContext('2d')
          if (ctx) draw(ctx)
        }}
        width={W}
        height={H}
        style={{ width: '100%', height: '100%' }}
      />
    </AbsoluteFill>
  )
}
