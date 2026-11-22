/**
 * SevenzFileModel: the container parsed eagerly (signature, start
 * header, and — usually — the LZMA decode of the encoded end header,
 * all with steps), with lazy per-folder decoding. Opening a folder
 * runs its coder chain into its own step log spliced after the
 * container steps, then verifies the folder and per-file CRCs.
 */
import { replayOutput } from '../model'
import type { DecodeStep } from '../steps'
import { Crc32 } from '../crc32'
import { parseSevenzHeader, type SevenzArchiveInfo } from './header'
import { decodeSevenzFolderSteps, sevenzFileSteps } from './decode-folder'

/** Folders kept decoded (step logs + outputs are heavy). */
const FOLDER_CACHE_MAX = 6

export interface SevenzFolderModel {
  kind: '7zFolder'
  index: number
  /** scopeBlocks keys are "memberIndex:index" — always member 0. */
  memberIndex: number
  stepStart: number
  stepEnd: number
  steps: DecodeStep[]
  /** The folder's whole unpacked output. */
  output: Uint8Array
  unpackSize: number
  crcOk: boolean
  /** Files mapped into this folder (from the archive's file table). */
  files: {
    index: number
    name: string
    outputStart: number
    outputEnd: number
    crcOk: boolean | null
    size: number
  }[]
}

export interface SevenzFileModel {
  kind: '7z'
  fileName: string
  fileSize: number
  /** Container steps: signature, start header, encoded-header decode, header fields. */
  steps: DecodeStep[]
  info: SevenzArchiveInfo
  /** Cached decoded folders (bounded). */
  folders: Map<number, SevenzFolderModel>
  error?: string
}

/** Parse the container eagerly; folders decode on demand. */
export function decodeSevenz(bytes: Uint8Array, fileName: string): SevenzFileModel {
  const steps: DecodeStep[] = []
  let info: SevenzArchiveInfo | null = null
  let globalError: string | undefined
  try {
    const gen = parseSevenzHeader(bytes)
    let next = gen.next()
    while (!next.done) {
      steps.push(next.value)
      next = gen.next()
    }
    info = next.value
  } catch (error) {
    globalError = error instanceof Error ? error.message : String(error)
    steps.push({
      type: 'decode:error',
      category: 'error',
      bitStart: 0,
      bitEnd: 0,
      stage: '7z container',
      message: globalError,
      description: `7z decode error: ${globalError}`,
    })
  }

  return {
    kind: '7z',
    fileName,
    fileSize: bytes.length,
    steps,
    info:
      info ?? {
        versionMajor: 0,
        versionMinor: 4,
        startHeaderCrc: 0,
        nextHeaderOffset: 0,
        nextHeaderSize: 0,
        nextHeaderCrc: 0,
        headerOffset: 0,
        streams: null,
        files: [],
      },
    folders: new Map(),
    error: globalError,
  }
}

/**
 * Decode (or fetch from cache) the given folder, splicing its steps
 * after the container steps. Mutates the model's folder cache (bounded).
 */
export function openSevenzFolder(
  bytes: Uint8Array,
  model: SevenzFileModel,
  folderIndex: number,
): SevenzFolderModel | null {
  const streams = model.info.streams
  if (!streams || streams.folders.length === 0) return null
  const clamped = Math.max(0, Math.min(folderIndex, streams.folders.length - 1))
  const cached = model.folders.get(clamped)
  if (cached) return cached

  const steps: DecodeStep[] = []
  let result: { output: Uint8Array; outputLength: number }
  const gen = decodeSevenzFolderSteps(bytes, streams, clamped)
  let next = gen.next()
  while (!next.done) {
    steps.push(next.value)
    next = gen.next()
  }
  result = next.value

  // Per-file substream verification steps.
  const folder = streams.folders[clamped]!
  for (const step of sevenzFileSteps(folder, clamped, model.info.files, result.output)) {
    steps.push(step)
  }

  const folderFiles = model.info.files
    .filter((f) => f.folderIndex === clamped)
    .map((f) => {
      const start = f.outputStart ?? 0
      const end = start + (f.size ?? 0)
      return {
        index: f.index,
        name: f.name ?? `file #${f.index}`,
        outputStart: start,
        outputEnd: end,
        crcOk: f.crc === null ? null : f.crc === new Crc32().update(result.output.subarray(start, end)).finish(),
        size: f.size ?? 0,
      }
    })

  const stepStart = model.steps.length
  const folderModel: SevenzFolderModel = {
    kind: '7zFolder',
    index: clamped,
    memberIndex: 0,
    stepStart,
    stepEnd: stepStart + steps.length,
    steps,
    output: result.output,
    unpackSize: result.outputLength,
    crcOk: folder.crc === null || folder.crc === new Crc32().update(result.output).finish(),
    files: folderFiles,
  }

  // Single source of truth: the folder's output must rebuild from its own
  // step log. (The container steps' replay is the decoded end header —
  // a separate output; the LZMA replay appends, so the two scopes stay
  // separate by replaying each alone.)
  const replayed = replayOutput(bytes, steps)
  if (replayed.length < result.outputLength || !replayed.subarray(0, result.outputLength).every((v, i) => v === result.output[i])) {
    throw new Error(`folder ${clamped}: step-log replay disagrees with the decoder`)
  }

  model.folders.set(clamped, folderModel)
  while (model.folders.size > FOLDER_CACHE_MAX) {
    const oldest = model.folders.keys().next().value as number | undefined
    if (oldest === undefined) break
    model.folders.delete(oldest)
  }
  return folderModel
}
