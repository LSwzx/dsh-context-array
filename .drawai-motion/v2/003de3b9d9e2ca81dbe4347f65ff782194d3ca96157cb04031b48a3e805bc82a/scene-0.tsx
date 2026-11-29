import React, { useRef } from 'react'
import { AbsoluteFill, Easing, interpolate, useCurrentFrame, useVideoConfig } from 'remotion'
import { PAPER, INK, STAMP, SANS, MONO } from './theme'

const W = 1920
const H = 1080
const GROUND = 820
const C = {
  blue: '#2B2BFF',
  coral: '#FF5A4E',
  cream: '#FFF6E9',
  sunflower: '#FFC62B',
  mint: '#2EE6A8',
  ink: '#151433',
  far: '#4D4DFF',
}
const clamp = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' } as const
const pop = Easing.bezier(0.34, 1.56, 0.64, 1)
const outB = Easing.out(Easing.back(1.2))

const spring = (tau: number, f = 2, z = 0.4) => {
  if (tau <= 0) return 0
  const w = 2 * Math.PI * f
  const wd = w * Math.sqrt(1 - z * z)
  return 1 - Math.exp(-z * w * tau) * (Math.cos(wd * tau) + ((z * w) / wd) * Math.sin(wd * tau))
}
const kick = (age: number, f = 3, z = 0.35) => (age <= 0 ? 0 : 0.4 * Math.exp(-age / 4) * Math.cos(age * 0.6))

const BUILDINGS = [
  { x: 690, w: 128, h: 230, c: C.mint, at: 34 },
  { x: 848, w: 150, h: 340, c: C.coral, at: 37 },
  { x: 1028, w: 134, h: 280, c: C.sunflower, at: 40 },
  { x: 1192, w: 168, h: 420, c: C.ink, at: 43 },
  { x: 1382, w: 120, h: 220, c: C.cream, at: 46 },
]

export default function Scene({ anchors = {} }: { anchors?: Record<string, number> }) {
  const frame = useCurrentFrame()
  const { durationInFrames } = useVideoConfig()
  const canvas = useRef<HTMLCanvasElement | null>(null)

  const draw = (ctx: CanvasRenderingContext2D) => {
    const f = frame
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.fillStyle = C.blue
    ctx.fillRect(0, 0, W, H)

    // slow camera push + landing shake
    const zoom = interpolate(f, [0, durationInFrames], [1.16, 1.02], clamp)
    const land = f >= 13 ? kick(f - 13) : 0
    ctx.save()
    ctx.translate(W / 2, H / 2)
    ctx.scale(zoom, zoom)
    ctx.translate(-W / 2 + land * 6, -H / 2)

    // distant skyline
    ctx.fillStyle = C.far
    for (let i = 0; i < 9; i += 1) {
      const bx = 380 + i * 150
      const bh = 90 + ((i * 53) % 120)
      ctx.fillRect(bx, GROUND - bh, 110, bh)
    }

    // sun + 12 rays
    const sunP = spring((f - 16) / 30, 1.6, 0.45)
    ctx.save()
    ctx.translate(1480, 250)
    ctx.rotate(f * 0.012)
    ctx.fillStyle = C.sunflower
    for (let i = 0; i < 12; i += 1) {
      ctx.save()
      ctx.rotate((i / 12) * Math.PI * 2)
      ctx.fillRect(80, -6, 54 * Math.max(0, sunP), 12)
      ctx.restore()
    }
    ctx.restore()
    if (sunP > 0) {
      ctx.beginPath()
      ctx.arc(1480, 250, 74 * Math.max(0, sunP), 0, Math.PI * 2)
      ctx.fillStyle = C.coral
      ctx.fill()
    }

    // ground bar
    ctx.fillStyle = C.cream
    ctx.fillRect(0, GROUND, W, 22)

    // falling dot → lands, becomes the first "tower" base
    const drop = interpolate(f, [0, 13], [-260, GROUND - 74], { ...clamp, easing: Easing.in(Easing.poly(2)) })
    const landK = f >= 13 && f < 26 ? kick(f - 13, 3.2, 0.4) : 0
    const sx = 1 + 0.36 * landK
    const sy = 1 - 0.4 * landK
    if (f < 34) {
      ctx.save()
      ctx.translate(780, Math.min(drop, GROUND - 74) + 74)
      ctx.scale(sx, sy)
      ctx.beginPath()
      ctx.arc(0, -74, 74, 0, Math.PI * 2)
      ctx.fillStyle = C.coral
      ctx.fill()
      ctx.restore()
    }

    // buildings grow from their base, staggered 3 frames
    for (const b of BUILDINGS) {
      const s = Math.max(0, spring((f - b.at) / 30, 2, 0.4))
      if (s <= 0) continue
      const k = f >= b.at ? kick(f - b.at, 3, 0.35) : 0
      ctx.save()
      ctx.translate(b.x + b.w / 2, GROUND)
      ctx.scale(1 + 0.06 * k, s * (1 - 0.06 * k))
      ctx.fillStyle = b.c
      roundRect(ctx, -b.w / 2, -b.h, b.w, b.h, 10)
      ctx.fill()
      // window grid (fixed pattern, not random)
      ctx.fillStyle = b.c === C.ink ? C.cream : C.ink
      for (let row = 0; row < Math.floor(b.h / 70); row += 1) {
        for (let col = 0; col < 3; col += 1) {
          if ((row + col) % 3 === 0) continue
          ctx.fillRect(-b.w / 2 + 22 + col * 36, -b.h + 28 + row * 62, 20, 28)
        }
      }
      ctx.restore()
    }

    // clouds
    const cloud = spring((f - 52) / 30, 1.4, 0.5)
    if (cloud > 0) {
      ctx.fillStyle = C.cream
      ctx.beginPath()
      ctx.roundRect(300 + (1 - cloud) * -120, 250, 300, 96, 48)
      ctx.fill()
      ctx.beginPath()
      ctx.arc(300 + (1 - cloud) * -120 + 96, 220, 62, 0, Math.PI * 2)
      ctx.fill()
      ctx.beginPath()
      ctx.arc(300 + (1 - cloud) * -120 + 196, 214, 52, 0, Math.PI * 2)
      ctx.fill()
    }

    // wordmark: letters pop in, coral dot becomes the period
    const wordAt = 116
    const chars = ['通', '联']
    ctx.textBaseline = 'alphabetic'
    chars.forEach((ch, i) => {
      const t = interpolate(f, [wordAt + i * 4, wordAt + i * 4 + 10], [0, 1], { ...clamp, easing: pop })
      if (t <= 0) return
      ctx.save()
      ctx.globalAlpha = Math.min(1, t * 1.6)
      ctx.translate(520 + i * 230, 960)
      ctx.scale(0.86 + 0.14 * t, 0.86 + 0.14 * t)
      ctx.fillStyle = C.cream
      ctx.font = `900 200px ${SANS}`
      ctx.fillText(ch, 0, 0)
      ctx.restore()
    })
    const dotT = interpolate(f, [wordAt + 10, wordAt + 20], [0, 1], { ...clamp, easing: outB })
    if (dotT > 0) {
      ctx.beginPath()
      ctx.arc(520 + 2 * 230 + 40, 960 - 80, 22 * dotT, 0, Math.PI * 2)
      ctx.fillStyle = C.coral
      ctx.fill()
    }
    const subT = interpolate(f, [132, 144], [0, 1], { ...clamp, easing: outB })
    if (subT > 0) {
      ctx.save()
      ctx.globalAlpha = subT
      ctx.fillStyle = C.cream
      ctx.font = `700 42px ${SANS}`
      ctx.letterSpacing = '6px'
      ctx.fillText('多会话记忆', 522, 1030)
      ctx.letterSpacing = '0px'
      ctx.font = `500 18px ${MONO}`
      ctx.globalAlpha = subT * 0.75
      ctx.fillText('CONTEXT ARRAY', 1000, 1028)
      ctx.restore()
    }
    ctx.restore()

    // flat noise banding guard
    ctx.globalAlpha = 0.02
    for (let y = 0; y < H; y += 4) {
      ctx.fillStyle = y % 8 === 0 ? '#000' : '#fff'
      ctx.fillRect(0, y, W, 1)
    }
    ctx.globalAlpha = 1
  }

  return (
    <AbsoluteFill style={{ background: C.blue }}>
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

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + w, y, x + w, y + h, r)
  ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r)
  ctx.arcTo(x, y, x + w, y, r)
  ctx.closePath()
}
