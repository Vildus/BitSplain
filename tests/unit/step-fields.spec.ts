import { describe, expect, it } from 'vitest'

import { decodeAll } from '@/lib/model'
import { stepFields } from '@/lib/step-fields'
import { STEP_CATEGORIES } from '@/lib/steps'

import { makeGz, repetitiveText } from '../helpers/gz'

describe('stepFields', () => {
  const model = decodeAll(makeGz(repetitiveText(4000), { level: 9 }), 'f.gz')

  const byType = (type: string) => model.steps.find((s) => s.type === type)

  it('produces label/value rows for every step type in the log', () => {
    const seenTypes = new Set(model.steps.map((s) => s.type))
    for (const type of seenTypes) {
      const step = model.steps.find((s) => s.type === type)!
      const rows = stepFields(step)
      expect(rows.length, `${type}`).toBeGreaterThan(1)
      for (const row of rows) {
        expect(row.label.length).toBeGreaterThan(0)
        expect(typeof row.value).toBe('string')
      }
    }
  })

  it('extracts literal details', () => {
    const step = model.steps.find((s) => s.type === 'deflate:token:literal')!
    const rows = Object.fromEntries(stepFields(step).map((r) => [r.label, r.value]))
    expect(rows['Huffman code']).toMatch(/^[01]+$/)
    expect(rows['output position']).toMatch(/^\d+$/)
  })

  it('extracts match details', () => {
    const step = model.steps.find((s) => s.type === 'deflate:token:match')!
    const rows = Object.fromEntries(stepFields(step).map((r) => [r.label, r.value]))
    expect(rows['length']).toMatch(/^\d+$/)
    expect(rows['distance']).toMatch(/^\d+$/)
    expect(rows['length symbol']).toMatch(/^2[5-8][0-9]$/)
  })

  it('extracts header field details including raw bytes', () => {
    const step = byType('gzip:header-field')!
    const rows = stepFields(step)
    expect(rows.some((r) => r.label === 'raw bytes')).toBe(true)
  })

  it('extracts trailer verification details', () => {
    const step = byType('gzip:trailer')!
    const rows = Object.fromEntries(stepFields(step).map((r) => [r.label, r.value]))
    expect(rows['CRC-32 status']).toBe('OK')
    expect(rows['ISIZE status']).toBe('OK')
  })

  it('covers every category in STEP_CATEGORIES', () => {
    const ids = STEP_CATEGORIES.map((c) => c.id)
    const present = new Set(model.steps.map((s) => s.category))
    for (const id of ids) {
      // No error, zip/zstd container, or zstd-only literal/sequence steps
      // exist in a valid gzip fixture; the lzma/xz/bzip2/flac categories
      // come with their own fixtures in their spec files.
      const skipped = [
        'error',
        'celt',
        'silk',
        'zipContainer',
        'zstdContainer',
        'pngContainer',
        'lzmaHeader',
        'oggContainer',
        'vorbisContainer',
        'vorbis',
        'xzContainer',
        'probability',
        'flacContainer',
        'bzContainer',
        'gifContainer',
        '7zContainer',
        'jpegContainer',
        'brContainer',
        'lz4Container',
        'webpContainer',
        'vp8Header',
        'vp8',
        'vp9Header',
        'vp9',
        'mp3Container',
        'aacContainer',
        'aac',
        'mp4Container',
        'avifContainer',
        'mkvContainer',
        'avcHeader',
        'avc',
        'av1Header',
        'av1',
        'literal',
        'sequence',
      ]
      if (skipped.includes(id)) continue
      expect(present.has(id as never), `category ${id}`).toBe(true)
    }
  })
})
