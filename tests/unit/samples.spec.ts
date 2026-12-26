/** Sample registry audit: the picker metadata must stay complete, grouped
 *  and concise, and the committed files must match it exactly. */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { SAMPLE_GROUPS, SAMPLES, type SampleGroup } from '@/samples'

const sampleDir = join(process.cwd(), 'public', 'samples')
const groupIds = new Set<SampleGroup>(SAMPLE_GROUPS.map((g) => g.id))

describe('sample registry', () => {
  it('has unique ids and file names', () => {
    const ids = SAMPLES.map((s) => s.id)
    const files = SAMPLES.map((s) => s.fileName)
    expect(new Set(ids).size).toBe(ids.length)
    expect(new Set(files).size).toBe(files.length)
  })

  it('registers exactly the committed sample files', () => {
    const onDisk = readdirSync(sampleDir).filter((name) => !name.startsWith('.'))
    const registered = SAMPLES.map((s) => s.fileName)
    expect(registered.filter((name) => !onDisk.includes(name))).toEqual([])
    expect(onDisk.filter((name) => !registered.includes(name))).toEqual([])
    for (const sample of SAMPLES) {
      expect(existsSync(join(sampleDir, sample.fileName)), sample.fileName).toBe(true)
    }
  })

  it('assigns every sample to a known group, with every group populated', () => {
    const used = new Set<SampleGroup>()
    for (const sample of SAMPLES) {
      expect(groupIds.has(sample.group), `${sample.id} group`).toBe(true)
      used.add(sample.group)
    }
    expect([...used].sort()).toEqual([...groupIds].sort())
  })

  it('keeps titles, descriptions and tags present and concise', () => {
    for (const sample of SAMPLES) {
      expect(sample.title.trim(), sample.id).not.toBe('')
      expect(sample.description.trim(), sample.id).not.toBe('')
      expect(sample.description.length, `${sample.id} description`).toBeLessThanOrEqual(240)
      expect(sample.tags.length, `${sample.id} tags`).toBeGreaterThanOrEqual(1)
      expect(sample.tags.length, `${sample.id} tags`).toBeLessThanOrEqual(5)
      expect(new Set(sample.tags).size, `${sample.id} duplicate tags`).toBe(sample.tags.length)
    }
  })
})