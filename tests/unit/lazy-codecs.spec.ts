/** The big codecs live in on-demand chunks. The static registry and
 *  store import only `lazy-codecs.ts`; the decoder module itself is
 *  fetched the first time its format/track is opened. These tests pin
 *  that boundary's behavior (the production bundle split is verified
 *  separately by the sourcemap inspection in the build). */
import { describe, expect, it } from 'vitest'

import { opusFormat } from '@/formats/registry'
import {
  loadedOpusCodec,
  loadedVp9Codec,
  loadOpusCodec,
  loadVp9Codec,
} from '@/formats/lazy-codecs'
import { getSampleBytes } from '../helpers/sample-bytes'

describe('lazy codec modules', () => {
  it('loads Opus on demand and decodes through the registry promise', async () => {
    expect(loadedOpusCodec()).toBeNull()

    // The registry entry is the same path the store uses: detection is
    // cheap and synchronous, decoding awaits the Opus chunk.
    const pending = opusFormat.decode(getSampleBytes('opus-tone')!, 'sample.opus')
    expect(pending).toBeInstanceOf(Promise)
    const model = await pending
    expect(model.kind).toBe('opus')

    const codec = await loadOpusCodec()
    expect(loadedOpusCodec()).toBe(codec)
    expect(codec.decode(getSampleBytes('opus-tone')!, 'sample.opus').kind).toBe('opus')
  })

  it('loads the VP9 decoder (not just its container peek) on demand', async () => {
    expect(loadedVp9Codec()).toBeNull()
    const codec = await loadVp9Codec()
    expect(loadedVp9Codec()).toBe(codec)
    expect(typeof codec.decodeVp9SampleFrames).toBe('function')
    expect(typeof codec.splitVp9Superframe).toBe('function')
  })
})