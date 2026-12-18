/**
 * The Blocks & Codes cl-stage (the code-length-code construction) —
 * its data and its cost. The model precomputes each group's cl-read
 * counts; the panel MUST NOT re-scan the group's step range, because
 * the LAST main group's range extends over the entire pixel data
 * (O(all steps) per timeline step — a real 828k-step file took
 * ~340 ms PER STEP, only while its code-length steps were current).
 */
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import WebpBlockDetail from '@/components/WebpBlockDetail.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import type { DecodeStep, WebpCodeWhich } from '@/lib/steps'

const dir = ensureCorpus('webp-groups-corpus', () => {
  runScript('make-webp-groups-corpus.py')
})

function load() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(
    new Uint8Array(readFileSync(join(dir, 'groups-big.webp'))),
    'groups-big.webp',
  )
  const timeline = useTimelineStore()
  const m = fileStore.model
  if (m?.kind !== 'webp') throw new Error('expected webp model')
  return { pinia, fileStore, timeline, m }
}

describe('the Blocks & Codes cl stage (the precomputed cl reads)', () => {
  it('the fixture has the pathology shape: groups with cl reads, the last one huge', () => {
    const { m } = load()
    const mains = m.groups.filter((g) => g.image === 'main')
    expect(mains.length).toBeGreaterThanOrEqual(3)
    // Every main group reads its codes through the code-length path.
    for (const g of mains) {
      const totals = Object.values(g.clReads).filter((r) => r && r.total > 0)
      expect(totals.length, `group ${g.index} has cl reads`).toBeGreaterThan(0)
    }
    // The last group's range extends over the pixel data — the shape
    // that made the per-step scan quadratic.
    const last = mains.at(-1)!
    expect(last.stepEnd).toBe(m.steps.length)
    expect(last.stepEnd - last.stepStart).toBeGreaterThan(100_000)
  })

  it('the model clReads match a manual scan of the raw step log', () => {
    const { m } = load()
    // Independent recount, straight over the steps.
    const manual = new Map<string, { total: number; lastReadStep: number }>()
    for (let i = 0; i < m.steps.length; i++) {
      const s = m.steps[i]!
      if (s.type !== 'webp:cl-length') continue
      const key = `${s.image}:${s.groupIndex}:${s.which}`
      const rec = manual.get(key) ?? { total: 0, lastReadStep: i }
      rec.total++
      rec.lastReadStep = i
      manual.set(key, rec)
    }
    expect(manual.size).toBeGreaterThan(0)
    for (const g of m.groups) {
      for (const which of Object.keys(g.clReads) as WebpCodeWhich[]) {
        const mine = g.clReads[which]
        const ref = manual.get(`${g.image}:${g.index}:${which}`)
        expect(mine ?? null, `group ${g.image}:${g.index} ${which}`).toEqual(ref ?? null)
      }
    }
  })

  it('stepping through the last group\'s code reads stays cheap (the per-step scan regression)', async () => {
    const { pinia, timeline, m } = load()
    // The LAST main group — its range is the whole rest of the log.
    const last = m.groups.filter((g) => g.image === 'main').at(-1)!
    // The group's code-length steps (green's code reads come first).
    const codeSteps: number[] = []
    for (let i = last.stepStart; i < m.steps.length && codeSteps.length < 12; i++) {
      const s: DecodeStep = m.steps[i]!
      if (
        (s.type === 'webp:code-length' || s.type === 'webp:code-length-repeat') &&
        s.image === 'main' &&
        s.groupIndex === last.index
      ) {
        codeSteps.push(i)
      }
    }
    expect(codeSteps.length).toBeGreaterThan(4)
    // The detail is open on that group, the timeline walks its reads.
    mount(WebpBlockDetail, { props: { block: last as never }, global: { plugins: [pinia] } })
    await nextTick()
    timeline.goTo(last.stepStart)
    await nextTick()
    const t0 = performance.now()
    for (const idx of codeSteps) {
      timeline.goTo(idx)
      await nextTick()
    }
    const elapsed = performance.now() - t0
    // Before the fix this was ~340ms PER STEP on a real file (the
    // scan of the whole group range); the fixture is a fifth of that
    // size. The bound keeps ~10× headroom over the measured ~40ms
    // while sitting far below the broken ~4s.
    expect(elapsed, `stepping ${codeSteps.length} code reads`).toBeLessThan(400)
  })
})
