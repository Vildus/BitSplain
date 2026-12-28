/**
 * The VP9 decoder chunk's entry point.
 *
 * MP4/MKV need only the cheap frame-tag peek at container-parse time
 * (`peek.ts` + `superframe.ts`, both dependency-light and safe in the
 * core bundle). The actual profile-0 decoder — uncompressed/compressed
 * headers, tile walk, token decode, prediction, reconstruction, loop
 * filter, reference state — is reachable only through the dynamic
 * import in `src/formats/lazy-codecs.ts`.
 */
export { decodeVp9SampleFrames } from './video-frame'
export type { Vp9VideoSampleDecodeResult } from './video-frame'
export type { Vp9VideoSampleModel } from './model'
export { splitVp9Superframe } from './superframe'
export type { Vp9FrameRange } from './superframe'
export type { Vp9DecoderState } from './state'