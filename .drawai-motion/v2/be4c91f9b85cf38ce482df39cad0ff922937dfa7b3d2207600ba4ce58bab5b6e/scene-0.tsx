import React, { useRef } from 'react'
import { AbsoluteFill, Easing, interpolate, useCurrentFrame, useVideoConfig } from 'remotion'
import { PAGE, INK, STAMP, DUST, SERIF, SANS, MONO } from './theme'

const W = 1920
const H = 1080
const clamp = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' } as const
const eOutQuint = Easing.out(Easing.poly(5))
const eOutCubic = Easing.out(Easing.cubic)
const eSine = (t: number) => -(Math.cos(Math.PI * t) - 1) / 2

const VERT = `#version 300 es
in vec2 aPos;
void main(){ gl_Position = vec4(aPos, 0.0, 1.0); }`

const FRAG = `#version 300 es
precision highp float;
uniform vec2 uRes;
uniform float uTime;
uniform float uIntro;
out vec4 outColor;

float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123); }
float blob(vec2 uv, vec2 c, float r){ return smoothstep(r, 0.0, length(uv - c)); }

void main(){
  vec2 uv = gl_FragCoord.xy / uRes;
  uv.x *= uRes.x / uRes.y;
  float t = uTime;
  vec3 col = vec3(0.016, 0.012, 0.071);
  vec3 violet = vec3(0.439, 0.314, 1.0);
  vec3 blue   = vec3(0.184, 0.275, 0.949);
  vec3 cyan   = vec3(0.204, 0.812, 0.941);
  vec3 magenta= vec3(0.714, 0.325, 0.941);
  vec3 indigo = vec3(0.200, 0.125, 0.660);

  vec2 p1 = vec2(0.78 + 0.22*sin(t*0.21), 0.60 + 0.12*cos(t*0.17));
  vec2 p2 = vec2(1.30 + 0.16*cos(t*0.15), 0.42 + 0.10*sin(t*0.23));
  vec2 p3 = vec2(0.52 + 0.18*sin(t*0.13+1.7), 0.34 + 0.09*cos(t*0.19));
  vec2 p4 = vec2(1.02 + 0.20*cos(t*0.11+3.1), 0.86 + 0.08*sin(t*0.16));
  vec2 p5 = vec2(0.66 + 0.12*sin(t*0.09+4.4), 0.78 + 0.10*cos(t*0.12));

  col += violet  * blob(uv, p1, 0.62) * 1.05;
  col += blue    * blob(uv, p2, 0.50) * 0.85;
  col += cyan    * blob(uv, p3, 0.34) * 0.62;
  col += magenta * blob(uv, p4, 0.38) * 0.70;
  col += indigo  * blob(uv, p5, 0.58) * 0.75;

  col *= smoothstep(1.45, 0.42, length(uv - vec2(0.95, 0.52)));
  col *= uIntro;

  float grain = hash(gl_FragCoord.xy + uTime * 137.0) - 0.5;
  col += grain * 0.018;
  col = mix(col, vec3(0.016, 0.012, 0.071), 0.06);
  outColor = vec4(col, 1.0);
}`

function compile(gl: WebGL2RenderingContext, type: number, src: string) {
  const shader = gl.createShader(type)!
  gl.shaderSource(shader, src)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error(gl.getShaderInfoLog(shader) ?? 'shader compile failed')
  }
  return shader
}

function createProgram(gl: WebGL2RenderingContext) {
  const program = gl.createProgram()!
  gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERT))
  gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, FRAG))
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? 'link failed')
  gl.useProgram(program)
  const buffer = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
  const loc = gl.getAttribLocation(program, 'aPos')
  gl.enableVertexAttribArray(loc)
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)
  return {
    program,
    uRes: gl.getUniformLocation(program, 'uRes')!,
    uTime: gl.getUniformLocation(program, 'uTime')!,
    uIntro: gl.getUniformLocation(program, 'uIntro')!,
  }
}

export default function Scene({ anchors = {} }: { anchors?: Record<string, number> }) {
  const frame = useCurrentFrame()
  const { durationInFrames } = useVideoConfig()
  const state = useRef<{ gl: WebGL2RenderingContext; prog: ReturnType<typeof createProgram> } | null>(null)

  const draw = (gl: WebGL2RenderingContext, prog: ReturnType<typeof createProgram>) => {
    const intro = interpolate(frame, [0, 24], [0, 1], { ...clamp, easing: eSine })
    gl.viewport(0, 0, W, H)
    gl.useProgram(prog.program)
    gl.uniform2f(prog.uRes, W, H)
    gl.uniform1f(prog.uTime, frame / 30)
    gl.uniform1f(prog.uIntro, intro)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  const cardIn = interpolate(frame, [10, 46], [0, 1], { ...clamp, easing: eOutQuint })
  const cardY = 70 * (1 - cardIn)
  const cardTilt = 20 * Math.exp(-3.2 * Math.max(0, frame / 30)) * Math.cos(3.6 * Math.max(0, frame / 30))
  const titleIn = interpolate(frame, [40, 70], [0, 1], { ...clamp, easing: eOutCubic })
  const subIn = interpolate(frame, [64, 92], [0, 1], { ...clamp, easing: eOutCubic })
  const tagIn = interpolate(frame, [88, 114], [0, 1], { ...clamp, easing: eOutCubic })

  return (
    <AbsoluteFill style={{ background: PAGE, overflow: 'hidden' }}>
      <canvas
        ref={(el) => {
          if (!el) return
          const gl = el.getContext('webgl2', { preserveDrawingBuffer: true, antialias: false, alpha: false })
          if (!gl) return
          if (!state.current || state.current.gl !== gl) {
            state.current = { gl, prog: createProgram(gl) }
          }
          draw(gl, state.current.prog)
        }}
        width={W}
        height={H}
        style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}
      />
      <div
        style={{
          position: 'absolute',
          left: 640,
          top: 240 + cardY,
          width: 680,
          height: 480,
          borderRadius: 42,
          opacity: cardIn,
          transform: `scale(${0.86 + 0.14 * cardIn}) rotate(${cardTilt * 0.06}deg)`,
          background: 'rgba(255,255,255,0.07)',
          border: '1.2px solid rgba(255,255,255,0.30)',
          backdropFilter: 'blur(30px) saturate(170%)',
          boxShadow: '0 60px 140px rgba(4,3,18,0.55), inset 0 0 40px rgba(255,255,255,0.04)',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'center',
          alignItems: 'center',
          gap: 8,
        }}
      >
        <div style={{ fontFamily: MONO, fontSize: 18, letterSpacing: '0.28em', color: DUST, opacity: titleIn }}>
          CONTEXT ARRAY
        </div>
        <div
          style={{
            fontFamily: SANS,
            fontWeight: 900,
            fontSize: 176,
            letterSpacing: '0.04em',
            color: INK,
            lineHeight: 1,
            opacity: titleIn,
            transform: `translateY(${8 * (1 - titleIn)}px)`,
            textShadow: '0 0 80px rgba(112,80,255,0.45)',
          }}
        >
          通联
        </div>
        <div
          style={{
            fontFamily: SANS,
            fontWeight: 500,
            fontSize: 40,
            letterSpacing: '0.10em',
            color: DUST,
            opacity: subIn,
            transform: `translateY(${8 * (1 - subIn)}px)`,
          }}
        >
          多会话记忆
        </div>
        <div
          style={{
            marginTop: 16,
            display: 'flex',
            gap: 12,
            alignItems: 'center',
            opacity: tagIn,
            transform: `translateY(${8 * (1 - tagIn)}px)`,
          }}
        >
          <span style={{ width: 10, height: 10, borderRadius: 999, background: STAMP, boxShadow: '0 0 24px #7050FF' }} />
          <span style={{ fontFamily: SANS, fontSize: 22, color: 'rgba(255,255,255,0.62)', letterSpacing: '0.08em' }}>
            本地记忆 · 会话互通
          </span>
        </div>
      </div>
      <div
        style={{
          position: 'absolute',
          left: 96,
          bottom: 72,
          fontFamily: MONO,
          fontSize: 18,
          letterSpacing: '0.24em',
          color: 'rgba(255,255,255,0.42)',
          opacity: interpolate(frame, [0, 20], [0, 1], clamp),
        }}
      >
        12 / AURORA
      </div>
      <AbsoluteFill
        style={{
          background: 'radial-gradient(ellipse at 50% 52%, transparent 58%, rgba(4,3,18,0.6) 100%)',
          pointerEvents: 'none',
        }}
      />
    </AbsoluteFill>
  )
}
