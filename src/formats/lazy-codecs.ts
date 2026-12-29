/**
 * Lazy codec chunks.
 *
 * The registry and the stores may import THIS module statically, but
 * they must never statically import a codec entry below: the dynamic
 * imports are the bundle boundary. A codec is fetched the first time
 * its format/track is opened, then the module is cached for the rest
 * of the session.
 *
 * The synchronous `loaded…Codec()` accessors exist for code paths
 * that are only reachable after the corresponding load (an open Opus
 * scope, the Opus Audio tab). They return null before that, so callers
 * can render an honest empty state instead of importing the decoder
 * eagerly.
 */
export type OpusCodecModule = typeof import('@/lib/opus/opus-codec-entry')
export type Vp9CodecModule = typeof import('@/lib/vp9/vp9-codec-entry')
export type Av1CodecModule = typeof import('@/lib/av1/av1-codec-entry')

let opusModule: OpusCodecModule | null = null
let opusPromise: Promise<OpusCodecModule> | null = null
let vp9Module: Vp9CodecModule | null = null
let vp9Promise: Promise<Vp9CodecModule> | null = null
let av1Module: Av1CodecModule | null = null
let av1Promise: Promise<Av1CodecModule> | null = null

/** Fetch (once) and return the Opus decoder chunk. */
export function loadOpusCodec(): Promise<OpusCodecModule> {
  if (opusModule) return Promise.resolve(opusModule)
  opusPromise ??= import('@/lib/opus/opus-codec-entry').then((module) => {
    opusModule = module
    return module
  })
  return opusPromise
}

/** The already-fetched Opus module, or null before the first load. */
export function loadedOpusCodec(): OpusCodecModule | null {
  return opusModule
}

/** Fetch (once) and return the VP9 decoder chunk. */
export function loadVp9Codec(): Promise<Vp9CodecModule> {
  if (vp9Module) return Promise.resolve(vp9Module)
  vp9Promise ??= import('@/lib/vp9/vp9-codec-entry').then((module) => {
    vp9Module = module
    return module
  })
  return vp9Promise
}

/** The already-fetched VP9 module, or null before the first load. */
export function loadedVp9Codec(): Vp9CodecModule | null {
  return vp9Module
}

/** Fetch (once) and return the AV1 decoder chunk. */
export function loadAv1Codec(): Promise<Av1CodecModule> {
  if (av1Module) return Promise.resolve(av1Module)
  av1Promise ??= import('@/lib/av1/av1-codec-entry').then((module) => {
    av1Module = module
    return module
  })
  return av1Promise
}

/** The already-fetched AV1 module, or null before the first load. */
export function loadedAv1Codec(): Av1CodecModule | null {
  return av1Module
}
