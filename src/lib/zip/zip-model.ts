/**
 * ZIP file model: the eager container pass plus lazy per-entry decodes.
 *
 * `decodeZipContainer` runs on load (cheap — no decompression). Entries get
 * their step logs only when `decodeZipEntry` is called for them, mirroring
 * what a real unzip tool does: list first, decompress on demand.
 */
import { buildBlocksFromSteps, replayOutput } from '../model'
import type { BlockModel } from '../model'
import type { DecodeStep } from '../steps'
import { decodeZipEntrySteps, decodeZipContainerSteps } from './decode-zip'
import type { ZipContainerInfo, ZipEntryInfo } from './decode-zip'

export interface EntryDecode {
  steps: DecodeStep[]
  output: Uint8Array
  blocks: BlockModel[]
}

export interface ZipEntryModel extends ZipEntryInfo {
  /** Lazily filled by decodeZipEntry; stays undefined until the entry is opened. */
  decoded?: EntryDecode
  decodeError?: string
}

export interface ZipFileModel {
  kind: 'zip'
  fileName: string
  fileSize: number
  /** Container steps (EOCD + central directory walk) — the timeline's container scope. */
  steps: DecodeStep[]
  container: ZipContainerInfo
  entries: ZipEntryModel[]
  /** True when the CD/EOCD itself failed to parse. */
  error?: string
}

/** Drain a generator into a steps array, returning its final value. */
function drain<T, R>(gen: Generator<T, R>): { steps: T[]; result: R } {
  const steps: T[] = []
  let result: R
  while (true) {
    const next = gen.next()
    if (next.done) {
      result = next.value
      break
    }
    steps.push(next.value)
  }
  return { steps, result }
}

/** Phase 1: parse the container (EOCD + central directory). Cheap by design. */
export function decodeZipContainer(bytes: Uint8Array, fileName: string): ZipFileModel {
  const { steps, result } = drain(decodeZipContainerSteps(bytes))
  const errorStep = steps.find((s) => s.type === 'decode:error')
  const error = errorStep && errorStep.type === 'decode:error' ? errorStep.message : undefined
  return {
    kind: 'zip',
    fileName,
    fileSize: bytes.length,
    steps,
    container: result.container,
    entries: result.entries as ZipEntryModel[],
    error,
  }
}

/**
 * Phase 2: decode one entry on demand (idempotent — later calls reuse the
 * cache). Even failed decodes keep their partial steps for inspection.
 */
export function decodeZipEntry(bytes: Uint8Array, entry: ZipEntryModel): void {
  if (entry.decoded || entry.decodeError) return
  const { steps, result } = drain(decodeZipEntrySteps(bytes, entry))
  const output = result.error ? replayOutput(bytes, steps) : result.output
  entry.decoded = {
    steps,
    output,
    blocks: buildBlocksFromSteps(steps),
  }
  if (result.error) entry.decodeError = result.error
}
