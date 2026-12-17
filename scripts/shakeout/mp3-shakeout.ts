/**
 * The MP3 shakeout harness — a debugging tool, NOT a suite test.
 *
 * Run on demand:
 *
 *   npm run mp3:shakeout                       # bad-examples/*.mp3
 *   SHAKEOUT_FILES='a.mp3 b.mp3' npm run mp3:shakeout
 *   SHAKEOUT_FILES='dir/*.mp3' npm run mp3:shakeout
 *
 * For every file it decodes with OUR decoder and with ffmpeg (the
 * reference), then reports: PCM divergence (±2 LSB / % bit-exact —
 * the corpus contract), the alignment it found (gapless trimming can
 * legitimately shift output between decoders), the first divergent
 * frame, error steps, step-log size and wall time. It FAILS only on
 * crashes — divergence is information for the shakeout, judged by the
 * committed corpus tests, not here.
 *
 * The vitest runtime is used purely as the TS runner (aliases + the
 * project's vite pipeline); the main suite's include (tests/**) never
 * touches this file.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'

import { describe, it } from 'vitest'

import { decodeMp3, openMp3Segment } from '@/lib/mp3/mp3-model'
import type { Mp3FileModel } from '@/lib/mp3/mp3-model'

/** The minimp3 oracle CLI (built on demand; ffmpeg cannot produce
 *  references for free-format or CRC-protected files). */
function minimp3Dec(): string {
  return execFileSync('bash', [join(process.cwd(), 'scripts', 'ensure-minimp3.sh')], {
    stdio: ['ignore', 'pipe', 'inherit'],
  })
    .toString()
    .trim()
}

/** Decode a reference PCM (s16le, the file's native rate/channels).
 *  ffmpeg normally; the minimp3 oracle when ffmpeg cannot be trusted
 *  for the file: free-format streams (its demuxer rejects them) and
 *  CRC-protected frames (its mp3float decoder reads the side info
 *  without skipping the 2 CRC bytes — garbage output, verified
 *  against minimp3 + our decode). */
function referencePcm(
  path: string,
  prefer: 'ffmpeg' | 'minimp3',
  fallbackRate: number,
  fallbackChannels: number,
): { samples: Int16Array; rate: number; channels: number; via: string } {
  let rate = fallbackRate
  let channels = fallbackChannels
  if (prefer === 'ffmpeg') {
    try {
      const probe = execFileSync(
        'ffprobe',
        ['-v', 'error', '-select_streams', 'a:0', '-show_entries',
         'stream=sample_rate,channels', '-of', 'csv=p=0', path],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      ).toString().trim()
      ;[rate, channels] = probe.split(',').map((v) => Number(v))
    } catch {
      prefer = 'minimp3' // ffprobe rejected it too (free-format)
    }
  }
  if (prefer === 'ffmpeg') {
    try {
      const out = execFileSync(
        'ffmpeg',
        ['-y', '-hide_banner', '-loglevel', 'error', '-i', path, '-f', 's16le', '-'],
        { maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'pipe'] },
      )
      return {
        samples: new Int16Array(out.buffer, out.byteOffset, out.length >> 1),
        rate,
        channels,
        via: 'ffmpeg',
      }
    } catch {
      // fall through to minimp3
    }
  }
  const raw = `${path}.minimp3.raw`
  execFileSync(minimp3Dec(), [path, raw], { stdio: ['ignore', 'ignore', 'inherit'] })
  const out = readFileSync(raw)
  return {
    samples: new Int16Array(out.buffer, out.byteOffset, out.length >> 1),
    rate,
    channels,
    via: 'minimp3',
  }
}

/** Collect the files to shake out: env list or bad-examples/*.mp3. */
function shakeoutFiles(): string[] {
  const fromEnv = (process.env.SHAKEOUT_FILES ?? '').split(/\s+/).filter(Boolean)
  if (fromEnv.length > 0) return fromEnv
  const dir = join(process.cwd(), 'bad-examples')
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.mp3')).map((f) => join(dir, f))
}

interface FileReport {
  file: string
  bytes: number
  frames: number
  ourSamples: number
  refSamples: number
  compared: number
  maxDelta: number
  within2: number
  exact: number
  alignment: number
  firstBadFrame: number | null
  errorSteps: string[]
  via?: string
  stepCount: number
  decodeMs: number
  crashed?: string
}

/** Compare our PCM against the reference at `offset` (ours minus ref). */
function compareAt(ours: Int16Array, ref: Int16Array, offset: number): {
  compared: number; maxDelta: number; within2: number; exact: number; firstBad: number | null
} {
  // offset > 0: ours starts `offset` samples later than the reference.
  const oursAt = offset > 0 ? offset : 0
  const refAt = offset > 0 ? 0 : -offset
  const compared = Math.min(ours.length - oursAt, ref.length - refAt)
  let maxDelta = 0
  let within2 = 0
  let exact = 0
  let firstBad: number | null = null
  for (let i = 0; i < compared; i++) {
    const d = Math.abs(ours[oursAt + i]! - ref[refAt + i]!)
    if (d > maxDelta) maxDelta = d
    if (d <= 2) within2++
    if (d === 0) exact++
    if (firstBad === null && d > 2) firstBad = i
  }
  return { compared, maxDelta, within2, exact, firstBad }
}

/** Quick alignment score over a stride-sampled probe (bounded work —
 *  the full-file comparison only happens once, at the winner). */
function scoreAt(ours: Int16Array, ref: Int16Array, offset: number): number {
  const oursAt = offset > 0 ? offset : 0
  const refAt = offset > 0 ? 0 : -offset
  const compared = Math.min(ours.length - oursAt, ref.length - refAt)
  if (compared < 2000) return Infinity
  const stride = Math.max(1, Math.floor(compared / 20_000))
  let bad = 0
  let n = 0
  for (let i = 0; i < compared; i += stride) {
    if (Math.abs(ours[oursAt + i]! - ref[refAt + i]!) > 2) bad++
    n++
  }
  return bad / n
}

/** Search the best small alignment (the gapless/delay machinery can
 *  legitimately differ by a few hundred samples between decoders). */
function bestAlignment(ours: Int16Array, ref: Int16Array): { offset: number; stats: ReturnType<typeof compareAt> } {
  let bestOffset = 0
  let bestScore = Infinity
  // Magnitude-ordered from 0 (the natural alignment wins ties —
  // periodic signals like test tones match at many offsets).
  for (let mag = 0; mag <= 2500; mag += 8) {
    for (const offset of mag === 0 ? [0] : [mag, -mag]) {
      const score = scoreAt(ours, ref, offset)
      if (score < bestScore) {
        bestOffset = offset
        bestScore = score
      }
    }
  }
  return { offset: bestOffset, stats: compareAt(ours, ref, bestOffset) }
}

function decodeOurs(
  bytes: Uint8Array,
  name: string,
): { model: Mp3FileModel; segment: ReturnType<typeof openMp3Segment>; pcm: Int16Array; ms: number; steps: number } {
  const t0 = performance.now()
  const model = decodeMp3(bytes, name)
  if (model.frames.length === 0) {
    return { model, segment: null, pcm: new Int16Array(0), ms: performance.now() - t0, steps: model.steps.length }
  }
  // Decode in UI-sized segments (the step log is the memory hog — one
  // giant segment would hold millions of steps at once). The model's
  // segment LRU keeps the memory bounded while we concatenate PCM.
  // NB: the size must stay a fixed grid value (32) even for the last
  // partial chunk — openMp3Segment floors frameIndex/segmentSize into
  // its own grid, so a custom tail size would snap to a different
  // grid and duplicate/miss frames.
  const CHUNK = 32
  const chunks: Uint8Array[] = []
  let steps = model.steps.length
  let segment: ReturnType<typeof openMp3Segment> = null
  for (let at = 0; at < model.frames.length; at += CHUNK) {
    segment = openMp3Segment(bytes, model, at, CHUNK)
    if (!segment) break
    steps += segment.steps.length
    chunks.push(segment.pcm)
  }
  const ms = performance.now() - t0
  const total = chunks.reduce((n, c) => n + c.length, 0)
  const pcm = new Int16Array(total / 2)
  let off = 0
  for (const c of chunks) {
    pcm.set(new Int16Array(c.buffer, c.byteOffset, c.length / 2), off)
    off += c.length / 2
  }
  return { model, segment, pcm, ms, steps }
}

describe('MP3 shakeout (a debugging tool, not a suite test)', () => {
  const files = shakeoutFiles()

  it('runs the shakeout over the given files', { timeout: 600_000 }, () => {
    if (files.length === 0) {
      console.log(
        '\nMP3 shakeout: no files (drop *.mp3 into bad-examples/ or set SHAKEOUT_FILES="…").\n',
      )
      return
    }
    const reports: FileReport[] = []
    let crashed = 0
    for (const path of files) {
      console.log(`\n▸ ${basename(path)} (${(statSync(path).size / 1024 / 1024).toFixed(2)} MB) — decoding…`)
      const report: FileReport = {
        file: basename(path), bytes: 0, frames: 0, ourSamples: 0, refSamples: 0,
        compared: 0, maxDelta: 0, within2: 0, exact: 0, alignment: 0, firstBadFrame: null,
        errorSteps: [], stepCount: 0, decodeMs: 0,
      }
      try {
        report.bytes = statSync(path).size
        const bytes = new Uint8Array(readFileSync(path))
        const { model, pcm, ms, steps } = decodeOurs(bytes, basename(path))
        report.decodeMs = Math.round(ms)
        report.frames = model.frames.length
        if (model.error) report.errorSteps.unshift(`MODEL ERROR: ${model.error}`)
        report.stepCount = steps

        if (model.frames.length > 0) {
          const ourRate = model.frames[0]!.header.sampleRateHz
          const ourCh = model.frames[0]!.header.channelMode === 'mono' ? 1 : 2
          // CRC-protected frames: ffmpeg's decoder is wrong on them
          // (verified) — go straight to the minimp3 oracle.
          const crcProtected = model.frames.some((fr) => fr.header.protectedByCrc)
          const { samples: ref, rate, channels, via } = referencePcm(
            path,
            crcProtected ? 'minimp3' : 'ffmpeg',
            ourRate,
            ourCh,
          )
          report.ourSamples = pcm.length
          report.refSamples = ref.length
          if (rate !== ourRate || channels !== ourCh) {
            report.errorSteps.unshift(
              `STREAM MISMATCH: ours ${ourRate} Hz/${ourCh}ch vs ffmpeg ${rate} Hz/${channels}ch`,
            )
          } else if (ref.length > 0) {
            report.via = via
            // Gapless: ffmpeg's decode USUALLY skips the Xing frame
            // and the encoder delay — but not always (a malformed ID3
            // tag can hide the Xing frame from ffmpeg while we still
            // find it). The minimp3 oracle NEVER trims. So: try both
            // our raw and our gapless-trimmed PCM, keep whichever
            // aligns better, and say which.
            const xing = model.frames.find((fr) => fr.xing)
            let ours = pcm
            let trimMode = 'raw (no LAME tag)'
            if (xing && model.gapless) {
              const skip = xing.header.frameSamples * ourCh + model.gapless.startSkip * ourCh
              // Head trim only — the tail is left to the overlap (the
              // reference's own length decides where comparison ends;
              // our endKeep need not agree with ffmpeg's exact cut).
              const trimmed = pcm.subarray(skip)
              const rawScore = bestAlignment(pcm, ref)
              const trimmedScore = bestAlignment(trimmed, ref)
              const s = (r: { stats: ReturnType<typeof compareAt> }) =>
                (r.stats.compared - r.stats.within2) / Math.max(1, r.stats.compared)
              if (s(trimmedScore) < s(rawScore)) {
                ours = trimmed
                trimMode = `gapless-trimmed (skip ${skip})`
              } else {
                trimMode = `raw (ffmpeg did not apply gapless; raw scored ${s(rawScore).toFixed(4)} vs trimmed ${s(trimmedScore).toFixed(4)})`
              }
            }
            const { offset, stats } = bestAlignment(ours, ref)
            report.errorSteps.push(`compared ${trimMode}`)
    if (process.env.SHAKEOUT_DEBUG) {
      const at0 = compareAt(ours, ref, 0)
      console.log(
        `    [dbg] len ours=${ours.length} ref=${ref.length} · winner ${offset} score=${((stats.compared - stats.within2) / Math.max(1, stats.compared)).toFixed(5)} · @0 score=${((at0.compared - at0.within2) / Math.max(1, at0.compared)).toFixed(5)} within2@0=${at0.within2}/${at0.compared}`,
      )
    }
            report.alignment = offset
            report.compared = stats.compared
            report.maxDelta = stats.maxDelta
            report.within2 = stats.within2
            report.exact = stats.exact
            if (stats.firstBad !== null) {
              report.firstBadFrame = Math.floor(
                (xing && model.gapless ? stats.firstBad : stats.firstBad + 0) /
                  (model.frames[0]!.header.frameSamples * ourCh),
              )
            }
          }
        }
      } catch (err) {
        crashed++
        report.crashed = `${(err as Error).name}: ${(err as Error).message}\n${(err as Error).stack?.split('\n').slice(1, 4).join('\n')}`
      }
      reports.push(report)
    }

    console.log(`\n╔══ MP3 shakeout — ${reports.length} file(s) ══╗`)
    for (const r of reports) {
      if (r.crashed) {
        console.log(`  ✗ CRASHED:\n    ${r.crashed}`)
        continue
      }
      console.log(
        `  frames ${r.frames.toLocaleString()} · steps ${r.stepCount.toLocaleString()} · ${r.decodeMs} ms`,
      )
      if (r.errorSteps.length > 0) {
        for (const e of r.errorSteps) console.log(`  ⚠ ${e}`)
      }
      if (r.compared > 0) {
        const pct = (n: number) => ((n / Math.max(1, r.compared)) * 100).toFixed(2) + '%'
        console.log(
          `  ours ${(r.ourSamples / 1000).toFixed(1)}k samples vs ref ${(r.refSamples / 1000).toFixed(1)}k (via ${(r as { via?: string }).via ?? '?'}) · alignment ${r.alignment >= 0 ? '+' : ''}${r.alignment}`,
        )
        console.log(
          `  ±2 LSB ${pct(r.within2)} · exact ${pct(r.exact)} · max Δ ${r.maxDelta}` +
            (r.firstBadFrame !== null ? ` · first >2LSB at frame ~${r.firstBadFrame}` : ''),
        )
      } else {
        console.log('  (no PCM comparison — empty or rejected stream)')
      }
    }
    console.log(`\n╚══ ${crashed} crash(es) ══╝\n`)

    // Crashes are the actionable bug — fail loudly on them.
    if (crashed > 0) {
      throw new Error(`${crashed} of ${reports.length} file(s) crashed the decoder`)
    }
  })
})
