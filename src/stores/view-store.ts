/**
 * viewStore: which tab is open and which block is focused.
 *
 * The block selection is always in sync with the timeline: the focused block
 * is the one containing the current step, and manually selecting a block
 * jumps the timeline to that block's first step (so the two can never
 * disagree).
 */
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

import type { BlockModel } from '@/lib/model'
import type { ZstdBlockModel } from '@/lib/zstd/zstd-model'
import type { XzChunkModel } from '@/lib/xz/xz-model'
import type { FlacFrameModel } from '@/lib/flac/decode-segment'
import type { BzBlockModel } from '@/lib/bzip2/bzip2-model'
import type { GifFrameModel } from '@/lib/gif/gif-model'
import type { SevenzFolderModel } from '@/lib/7z/7z-model'
import type { JpegScanModel } from '@/lib/jpeg/jpeg-model'
import type { BrMetablockModel } from '@/lib/brotli/brotli-model'
import type { Lz4BlockModel } from '@/lib/lz4/lz4-model'
import type { WebpGroupModel } from '@/lib/webp/webp-model'
import type { Mp3FrameModel } from '@/lib/mp3/mp3-model'
import type { AacFrameModel } from '@/lib/aac/aac-model'
import type { VorbisPcmPacket } from '@/lib/vorbis/decode-pcm'
import { useFileStore } from './file-store'
import { useTimelineStore } from './timeline-store'

export type WorkbenchTab =
  | 'overview'
  | 'files'
  | 'bitstream'
  | 'literals'
  | 'model'
  | 'image'
  | 'playback'
  | 'audio'
  | 'celt'
  | 'silk'
  | 'ec'
  | 'blocks'
  | 'setup'
  | 'lz77'
  | 'bwt'
  | 'mtf'
  | 'lzw'
  | 'dct'
  | 'modes'
  | 'vp8dct'
  | 'vp9dct'
  | 'avcdct'
  | 'motion'
  | 'contexts'
  | 'spectrum'
  | 'reservoir'
  | 'output'

export const TABS: { id: WorkbenchTab; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'files', label: 'Files' },
  { id: 'bitstream', label: 'Bit stream' },
  { id: 'literals', label: 'Literals' },
  { id: 'model', label: 'Model' },
  { id: 'image', label: 'Image' },
  { id: 'playback', label: 'Playback' },
  { id: 'modes', label: 'Macroblocks' },
  { id: 'audio', label: 'Audio' },
  { id: 'celt', label: 'CELT' },
  { id: 'silk', label: 'SILK' },
  { id: 'ec', label: 'EC' },
  { id: 'blocks', label: 'Blocks & Codes' },
  { id: 'setup', label: 'Setup' },
  { id: 'lz77', label: 'LZ77 window' },
  { id: 'bwt', label: 'BWT' },
  { id: 'mtf', label: 'MTF & Runs' },
  { id: 'lzw', label: 'LZW' },
  { id: 'dct', label: 'DCT' },
  { id: 'vp8dct', label: 'DCT' },
  { id: 'vp9dct', label: 'DCT' },
  { id: 'avcdct', label: 'DCT' },
  { id: 'motion', label: 'Motion' },
  { id: 'contexts', label: 'Contexts' },
  { id: 'spectrum', label: 'Spectrum' },
  { id: 'reservoir', label: 'Bit Reservoir' },
  { id: 'output', label: 'Output' },
]

export const useViewStore = defineStore('view', () => {
  const fileStore = useFileStore()
  const timeline = useTimelineStore()

  const activeTab = ref<WorkbenchTab>('overview')

  /** Blocks of the current scope (gzip members, zstd frames, xz chunks). */
  const scopeBlocks = computed<
    (
      | BlockModel
      | ZstdBlockModel
      | XzChunkModel
      | FlacFrameModel
      | BzBlockModel
      | GifFrameModel
      | SevenzFolderModel
      | JpegScanModel
      | BrMetablockModel
      | Lz4BlockModel
      | WebpGroupModel
      | Mp3FrameModel
      | AacFrameModel
      | VorbisPcmPacket
    )[]
  >(() => fileStore.scopeBlocks)

  /** The block containing the current timeline step (null past the last block). */
  const selectedBlock = computed<
    | BlockModel
    | ZstdBlockModel
    | XzChunkModel
    | FlacFrameModel
    | BzBlockModel
    | GifFrameModel
    | SevenzFolderModel
    | JpegScanModel
    | BrMetablockModel
    | Lz4BlockModel
    | WebpGroupModel
    | Mp3FrameModel
    | AacFrameModel
    | VorbisPcmPacket
    | null
  >(() => {
    const blocks = scopeBlocks.value
    if (blocks.length === 0) return null
    // WebP: a pixel step selects the prefix code group that is actually
    // decoding it — scrubbing pixels then hops between the spatially
    // variant code groups (and into the sub-images' groups), which is
    // the point of the entropy image.
    const step = timeline.currentStep
    if (
      step &&
      (step.type === 'webp:pixel:literal' ||
        step.type === 'webp:pixel:cache' ||
        step.type === 'webp:pixel:copy')
    ) {
      const byGroup = blocks.find(
        (b): b is WebpGroupModel =>
          'kind' in b && b.kind === 'webpGroup' && b.image === step.image && b.index === step.groupIndex,
      )
      if (byGroup) return byGroup
    }
    const index = timeline.current
    for (const block of blocks) {
      if (index < block.stepEnd) return block
    }
    return null
  })

  /** Stable key of the focused block, e.g. "0:2" (member/entry 0, block 2). */
  const selectedBlockKey = computed<string | null>(() => {
    const block = selectedBlock.value
    return block ? `${block.memberIndex}:${block.index}` : null
  })

  function setTab(tab: WorkbenchTab): void {
    activeTab.value = tab
  }

  /** Selecting a block jumps the timeline to its first step — selection
   *  and timeline position can never disagree. Playback stops so the
   *  block doesn't immediately scroll away again. */
  function selectBlock(memberIndex: number, blockIndex: number): void {
    const block = scopeBlocks.value.find(
      (b) => b.memberIndex === memberIndex && b.index === blockIndex,
    )
    if (!block) return
    timeline.pause()
    timeline.goTo(block.stepStart)
  }

  function reset(): void {
    activeTab.value = 'overview'
  }

  return {
    activeTab,
    selectedBlock,
    selectedBlockKey,
    setTab,
    selectBlock,
    reset,
  }
})
