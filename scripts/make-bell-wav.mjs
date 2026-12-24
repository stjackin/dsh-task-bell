#!/usr/bin/env node
/**
 * Synthesizes assets/bell.wav — a two-strike chime (E5 → B5).
 *
 * Pure additive synthesis, no dependencies: each strike is a sum of
 * exponentially decaying partials with bell-like (slightly inharmonic)
 * frequency ratios. Run with:
 *   node scripts/make-bell-wav.mjs
 *
 * Tasting notes: adjust STRIKES (pitch/rhythm), PARTIALS (timbre),
 * DURATION (tail length), PEAK (loudness in the file; system volume is
 * applied on top by Windows).
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SR = 44100
const HERE = dirname(fileURLToPath(import.meta.url))
const OUT = join(HERE, '..', 'assets', 'bell.wav')

/** The two strikes: when they start (s) and their fundamental (Hz). */
const STRIKES = [
  { at: 0.0, f0: 659.25 },   // E5
  { at: 0.27, f0: 987.77 },  // B5 (perfect fourth up — bright "ta-DAN!")
]

/** Bell-like partials: ratio to f0, relative amplitude, decay constant (s). */
const PARTIALS = [
  { ratio: 1.0, amp: 1.0, tau: 0.34 },
  { ratio: 2.0, amp: 0.42, tau: 0.21 },
  { ratio: 2.98, amp: 0.22, tau: 0.14 },
  { ratio: 4.07, amp: 0.1, tau: 0.09 },
]

const DURATION = 1.25     // total length (s)
const ATTACK = 0.004      // 4 ms ramp to avoid a click at strike onset
const FADE_OUT = 0.015    // 15 ms fade at the very end
const PEAK = 0.55         // normalize peak to ~-5 dBFS

function synth() {
  const n = Math.round(SR * DURATION)
  const out = new Float64Array(n)
  for (const strike of STRIKES) {
    const start = Math.round(strike.at * SR)
    const attackSamples = Math.max(1, Math.round(ATTACK * SR))
    for (let i = start; i < n; i++) {
      const t = (i - start) / SR
      const attack = Math.min(1, (i - start) / attackSamples)
      let s = 0
      for (const p of PARTIALS) {
        s += p.amp * Math.exp(-t / p.tau) * Math.sin(2 * Math.PI * strike.f0 * p.ratio * t)
      }
      out[i] += attack * s
    }
  }
  let peak = 0
  for (const v of out) peak = Math.max(peak, Math.abs(v))
  const gain = peak > 0 ? PEAK / peak : 1
  const fadeSamples = Math.round(FADE_OUT * SR)
  const samples = new Int16Array(n)
  for (let i = 0; i < n; i++) {
    let v = out[i] * gain
    if (i > n - fadeSamples) v *= (n - i) / fadeSamples
    samples[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)))
  }
  return samples
}

/** Wrap PCM samples in a canonical RIFF/WAVE (PCM mono 16-bit) container. */
function writeWav(path, samples, sr) {
  const dataSize = samples.length * 2
  const buffer = Buffer.alloc(44 + dataSize)
  buffer.write('RIFF', 0)
  buffer.writeUInt32LE(36 + dataSize, 4)
  buffer.write('WAVE', 8)
  buffer.write('fmt ', 12)
  buffer.writeUInt32LE(16, 16)          // fmt chunk size (PCM)
  buffer.writeUInt16LE(1, 20)           // audio format: 1 = PCM
  buffer.writeUInt16LE(1, 22)           // channels: mono
  buffer.writeUInt32LE(sr, 24)          // sample rate
  buffer.writeUInt32LE(sr * 2, 28)      // byte rate
  buffer.writeUInt16LE(2, 32)           // block align
  buffer.writeUInt16LE(16, 34)          // bits per sample
  buffer.write('data', 36)
  buffer.writeUInt32LE(dataSize, 40)
  Buffer.from(samples.buffer, samples.byteOffset, dataSize).copy(buffer, 44)
  writeFileSync(path, buffer)
}

mkdirSync(dirname(OUT), { recursive: true })
writeWav(OUT, synth(), SR)
console.log(`wrote ${OUT}`)
