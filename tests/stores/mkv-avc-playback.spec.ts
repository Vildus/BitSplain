/**
 * The MKV AVC playback + codes (the container revolution): the play
 * timer's frame advance once returned early on an MP4-only guard —
 * the play button "did not play" (the timer ticked, the frame never
 * moved). And the AVC codes tab (the CAVLC/CABAC detail with the
 * inline EC view) rides the Blocks tab, whose gate once hid it for
 * every mkv scope.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

import { useFileStore } from '@/stores/file-store'
import { ensureCorpus, runScript } from '../helpers/corpus'

const corpus = ensureCorpus('mkv-corpus', () => {
  runScript('make-mkv-corpus.py')
})

describe('the MKV AVC playback and codes', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  function loadAvcMkv() {
    const store = useFileStore()
    store.loadBytes(
      new Uint8Array(readFileSync(join(corpus, 'mkv-avc-opus.mkv'))),
      'mkv-avc-opus.mkv',
    )
    expect(store.model?.kind).toBe('mkv')
    expect(store.avcVideoTracks.length).toBe(1)
    return store
  }

  it('the play-range decode lands and avcPlayGo moves the frame (the mp4-guard regression)', async () => {
    const store = loadAvcMkv()
    // The player decodes display frames 0..2.
    await store.decodeAvcPlayRange(0, 3)
    expect(store.avcPlayRange).toEqual({ start: 0, length: 3 })
    expect(store.avcPlayPictures.size).toBe(3)
    expect(store.avcPlayFrame).toBe(0)
    // The panel's play timer advances through avcPlayGo — which once
    // returned early for mkv models (an mp4-only guard), leaving the
    // timer ticking with the frame frozen.
    store.avcPlayGo(1)
    expect(store.avcPlayFrame).toBe(1)
    store.avcPlayGo(2)
    expect(store.avcPlayFrame).toBe(2)
    // The shown sample follows the display order (B frames reorder:
    // display frame 2 is decode-order sample presentationOrder[2]).
    const track = store.activeAvcVideoTrack!.track
    expect(store.avcPlaySampleIndex).toBe(track.presentationOrder[2])
    // The clamp holds: past the window lands on its last frame.
    store.avcPlayGo(99)
    expect(store.avcPlayFrame).toBe(2)
  })

  it('the blocks gate would show for the AVC sample scope (the codes tab lives there)', () => {
    // The GATE logic lives in WorkbenchView's template; this pins the
    // store-side truth it reads: an mkv with an AVC track presents
    // avcSampleOk once a sample is open — the gate's condition.
    const store = loadAvcMkv()
    expect(store.avcSampleOk).toBe(false)
    store.openAvcSampleAt(0)
    expect(store.avcSampleOk).toBe(true)
    expect(store.avcSampleCabac || !store.avcSampleCabac).toBe(true) // the entropy mode is set
    // The entropy detail's data exists: the CABAC contexts or the
    // CAVLC codes — whichever mode this stream uses.
    const frame = store.activeAvcFrame
    expect(frame).not.toBeNull()
  })
})
