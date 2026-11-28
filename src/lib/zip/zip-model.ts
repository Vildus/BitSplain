/**
 * ZIP file model: the eager container pass plus lazy per-entry decodes.
 *
 * `decodeZipContainer` runs on load (cheap — no decompression). Entries get
 * their step logs only when `decodeZipEntry` is called for them, mirroring
 * what a real unzip tool does: list first, decompress on demand.
 */
import { buildBlocksFromSteps, replayOutput } from '../model'
import type { BlockModel } from '../model'
import { buildBzip2Model, type BzFileModel } from '../bzip2/bzip2-model'
import type { BzDecodeResult } from '../bzip2/decode-bzip2'
import type { LzmaFileModel } from '../lzma/lzma-model'
import type { DecodeStep } from '../steps'
import { buildXzModel, type XzFileModel } from '../xz/xz-model'
import { buildZstdModel, type ZstdFileModel } from '../zstd/zstd-model'
import { decodeZipEntrySteps, decodeZipContainerSteps } from './decode-zip'
import type { ZipContainerInfo, ZipEntryInfo, ZipEntryInner } from './decode-zip'

export interface EntryDecode {
  steps: DecodeStep[]
  output: Uint8Array
  blocks: BlockModel[]
  /**
   * For entries compressed with an inner codec (bzip2/zstd/LZMA/xz): the
   * inner format's aggregate model, built from this entry's step log —
   * the sidebar and tab views read it exactly like a top-level file.
   */
  inner?: ZipEntryInnerModel
}

export type ZipEntryInnerModel =
  | { kind: 'zstd'; model: ZstdFileModel }
  | { kind: 'bzip2'; model: BzFileModel }
  | { kind: 'xz'; model: XzFileModel }
  | { kind: 'lzma'; model: LzmaFileModel }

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
 * Build the inner codec's model for an entry, from the entry's full step
 * log. Built over the *whole* entry steps (zip framing included) so the
 * aggregate's stepStart/stepEnd indices line up with the timeline's entry
 * scope; the scanners skip step types that are not theirs.
 */
function buildInnerModel(
  entry: ZipEntryModel,
  steps: DecodeStep[],
  output: Uint8Array,
  inner: ZipEntryInner,
  error?: string,
): ZipEntryInnerModel {
  switch (inner.kind) {
    case 'zstd':
      return { kind: 'zstd', model: buildZstdModel(steps, entry.name, entry.compressedSize, output) }
    case 'bzip2':
      return {
        kind: 'bzip2',
        model: buildBzip2Model(
          steps,
          (inner.result as BzDecodeResult | undefined) ?? null,
          entry.name,
          entry.compressedSize,
          output,
          error,
        ),
      }
    case 'xz':
      return { kind: 'xz', model: buildXzModel(steps, entry.name, entry.compressedSize, output, error) }
    case 'lzma':
      return {
        kind: 'lzma',
        model: {
          kind: 'lzma',
          fileName: entry.name,
          fileSize: entry.compressedSize,
          steps,
          output,
          header: {
            lc: inner.lzmaHeader?.lc ?? 3,
            lp: inner.lzmaHeader?.lp ?? 0,
            pb: inner.lzmaHeader?.pb ?? 2,
            dictSize: inner.lzmaHeader?.dictSize ?? 1 << 24,
            uncompressedSize: entry.uncompressedSize,
            endedWithMarker: inner.lzmaHeader?.endedWithMarker ?? false,
          },
          error,
        },
      }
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
    inner: result.inner
      ? buildInnerModel(entry, steps, output, result.inner, result.error)
      : undefined,
  }
  if (result.error) entry.decodeError = result.error
}
