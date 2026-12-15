<script setup lang="ts">
import { computed } from 'vue'

import OutputView from '@/components/OutputView.vue'
import type { DecodeStep } from '@/lib/steps'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const output = computed(() => fileStore.scopeOutput)

interface OutputHighlight {
  /** Amber range: the match part of the current step. */
  start: number
  end: number
  isMatch: boolean
  /** Blue range: bytes freshly copied from the literals buffer. */
  freshStart: number
  freshEnd: number
  sourceStart: number
  sourceEnd: number
}

const NONE: OutputHighlight = {
  start: 0,
  end: 0,
  isMatch: false,
  freshStart: 0,
  freshEnd: 0,
  sourceStart: 0,
  sourceEnd: 0,
}

/** Map a step to its output highlight (NONE for steps that write nothing). */
function highlightOf(step: DecodeStep): OutputHighlight {
  switch (step.type) {
    case 'deflate:token:literal':
      return {
        start: step.outputStart,
        end: step.outputStart + 1,
        isMatch: false,
        freshStart: step.outputStart,
        freshEnd: step.outputStart + 1,
        sourceStart: 0,
        sourceEnd: 0,
      }
    case 'deflate:token:match': {
      const sourceStart = step.outputStart - step.distance
      return {
        start: step.outputStart,
        end: step.outputStart + step.length,
        isMatch: true,
        freshStart: step.outputStart,
        freshEnd: step.outputStart,
        sourceStart,
        sourceEnd: sourceStart + step.length,
      }
    }
    case 'deflate:stored-copy':
    case 'zstd:raw-block':
      return {
        start: step.outputStart,
        end: step.outputStart + step.length,
        isMatch: false,
        freshStart: step.outputStart,
        freshEnd: step.outputStart + step.length,
        sourceStart: 0,
        sourceEnd: 0,
      }
    case 'zstd:rle-block':
      return {
        start: step.outputStart,
        end: step.outputStart + step.count,
        isMatch: false,
        freshStart: step.outputStart,
        freshEnd: step.outputStart + step.count,
        sourceStart: 0,
        sourceEnd: 0,
      }
    case 'zstd:trailing-literals':
      return {
        start: step.outputStart,
        end: step.outputStart + step.length,
        isMatch: false,
        freshStart: step.outputStart,
        freshEnd: step.outputStart + step.length,
        sourceStart: 0,
        sourceEnd: 0,
      }
    case 'png:scanline':
      // PNG output = the filtered scanline stream: highlight the row's bytes.
      return {
        start: step.filteredStart,
        end: step.filteredEnd,
        isMatch: false,
        freshStart: step.filteredStart,
        freshEnd: step.filteredEnd,
        sourceStart: 0,
        sourceEnd: 0,
      }
    case 'lzma:literal':
      return {
        start: step.outputStart,
        end: step.outputStart + 1,
        isMatch: false,
        freshStart: step.outputStart,
        freshEnd: step.outputStart + 1,
        sourceStart: 0,
        sourceEnd: 0,
      }
    case 'lzma:match': {
      const sourceStart = step.outputStart - (step.distance + 1)
      return {
        start: step.outputStart,
        end: step.outputStart + step.length,
        isMatch: true,
        freshStart: step.outputStart,
        freshEnd: step.outputStart,
        sourceStart,
        sourceEnd: sourceStart + step.length,
      }
    }
    case 'lzma2:uncompressed-chunk':
      return {
        start: step.outputStart,
        end: step.outputStart + step.length,
        isMatch: false,
        freshStart: step.outputStart,
        freshEnd: step.outputStart + step.length,
        sourceStart: 0,
        sourceEnd: 0,
      }
    case 'zstd:sequence': {
      const matchStart = step.outputStart + step.literalsLength
      const sourceStart = matchStart - step.offset
      return {
        // Amber: only the match-written part.
        start: matchStart,
        end: matchStart + step.matchLength,
        isMatch: step.matchLength > 0,
        // Blue: the literals this sequence copies into the output.
        freshStart: step.outputStart,
        freshEnd: matchStart,
        sourceStart,
        sourceEnd: sourceStart + step.matchLength,
      }
    }
    case 'bz:rle-run':
    case 'bz:rle-copy':
      return {
        start: step.outputStart,
        end: step.outputEnd,
        isMatch: false,
        freshStart: step.outputStart,
        freshEnd: step.outputEnd,
        sourceStart: 0,
        sourceEnd: 0,
      }
    case 'gif:code':
      return {
        start: step.decodeStart,
        end: step.decodeStart + step.pixels.length,
        isMatch: false,
        freshStart: step.decodeStart,
        freshEnd: step.decodeStart + step.pixels.length,
        sourceStart: 0,
        sourceEnd: 0,
      }
    case '7z:copy-chunk':
      return {
        start: step.outputStart,
        end: step.outputStart + step.bytes.length,
        isMatch: false,
        freshStart: step.outputStart,
        freshEnd: step.outputStart + step.bytes.length,
        sourceStart: 0,
        sourceEnd: 0,
      }
    case 'jpeg:dc':
    case 'jpeg:ac':
      // JPEG output = the serialized coefficient planes (Int16 LE).
      if (step.coefficientAt < 0) return NONE
      return {
        start: step.coefficientAt,
        end: step.coefficientAt + 2,
        isMatch: false,
        freshStart: step.coefficientAt,
        freshEnd: step.coefficientAt + 2,
        sourceStart: 0,
        sourceEnd: 0,
      }
    case 'lz4:literals':
    case 'lz4:raw-block':
      return {
        start: step.outputStart,
        end: step.outputStart + step.length,
        isMatch: false,
        freshStart: step.outputStart,
        freshEnd: step.outputStart + step.length,
        sourceStart: 0,
        sourceEnd: 0,
      }
    case 'lz4:match': {
      const lz4SourceStart = step.outputStart - step.offset
      return {
        start: step.outputStart,
        end: step.outputStart + step.length,
        isMatch: true,
        freshStart: step.outputStart,
        freshEnd: step.outputStart,
        sourceStart: lz4SourceStart,
        sourceEnd: lz4SourceStart + step.length,
      }
    }
    case 'webp:pixel:literal':
    case 'webp:pixel:cache':
      if (step.outputStart === undefined) return NONE
      return {
        start: step.outputStart,
        end: step.outputStart + 4,
        isMatch: false,
        freshStart: step.outputStart,
        freshEnd: step.outputStart + 4,
        sourceStart: 0,
        sourceEnd: 0,
      }
    case 'webp:pixel:copy': {
      if (step.outputStart === undefined) return NONE
      const srcStart = step.outputStart - step.distance * 4
      return {
        start: step.outputStart,
        end: step.outputStart + 4 * step.length,
        isMatch: true,
        freshStart: step.outputStart,
        freshEnd: step.outputStart,
        sourceStart: srcStart,
        sourceEnd: srcStart + 4 * step.length,
      }
    }
    case 'webp:scanline':
      return {
        start: step.residualStart,
        end: step.residualEnd,
        isMatch: false,
        freshStart: step.residualStart,
        freshEnd: step.residualEnd,
        sourceStart: 0,
        sourceEnd: 0,
      }
    case 'br:literal':
      return {
        start: step.outputStart,
        end: step.outputStart + 1,
        isMatch: false,
        freshStart: step.outputStart,
        freshEnd: step.outputStart + 1,
        sourceStart: 0,
        sourceEnd: 0,
      }
    case 'br:copy': {
      const sourceStart = step.outputStart - step.distance
      return {
        start: step.outputStart,
        end: step.outputStart + step.length,
        isMatch: true,
        freshStart: step.outputStart,
        freshEnd: step.outputStart,
        sourceStart,
        sourceEnd: sourceStart + step.length,
      }
    }
    case 'br:dictionary':
      // A dictionary word is a copy too (from the static dictionary —
      // no source range exists in the output, so no green strip).
      return {
        start: step.outputStart,
        end: step.outputEnd,
        isMatch: true,
        freshStart: step.outputStart,
        freshEnd: step.outputStart,
        sourceStart: 0,
        sourceEnd: 0,
      }
    case 'br:uncompressed':
      return {
        start: step.outputStart,
        end: step.outputEnd,
        isMatch: false,
        freshStart: step.outputStart,
        freshEnd: step.outputEnd,
        sourceStart: 0,
        sourceEnd: 0,
      }
    default:
      return NONE
  }
}

/** The output range + nature of the current step. */
const highlight = computed<OutputHighlight>(() => {
  const step = timeline.currentStep
  if (!step) return NONE
  const direct = highlightOf(step)
  if (direct !== NONE) return direct
  // Non-token step: highlight the output position it relates to.
  const steps = timeline.steps
  for (let i = timeline.current; i >= 0; i--) {
    const s = steps[i]
    if (!s) break
    const result = highlightOf(s)
    if (result !== NONE) return result
  }
  return NONE
})

function jump(stepIndex: number): void {
  timeline.goTo(stepIndex)
}
</script>

<template>
  <div data-testid="output-panel" class="flex h-full flex-col p-4">
    <p v-if="fileStore.isPng" class="shrink-0 px-1 pb-2 text-[11px] text-slate-500">
      For PNG this is the <span class="text-slate-300">filtered scanline stream</span> (the
      DEFLATE output, before unfiltering) — each scanline's filter byte is byte 0 of its
      highlighted range. Click a byte to jump to the scanline step that owns it.
    </p>
    <p v-else-if="fileStore.isWebp" class="shrink-0 px-1 pb-2 text-[11px] text-slate-500">
      For WebP this is the <span class="text-slate-300">entropy-decoded pixel stream</span> (the
      pre-transform residuals, before the inverse transforms rebuild the image) — BGRA, 4 bytes
      per pixel. Blue = freshly coded literals/cache hits, amber = LZ77-copied pixels. Click a
      byte to jump to its step.
    </p>
    <OutputView
      :output="output"
      :byte-is-match="fileStore.outputMeta?.byteIsMatch ?? null"
      :highlight-start="highlight.start"
      :highlight-end="highlight.end"
      :highlight-is-match="highlight.isMatch"
      :fresh-start="highlight.freshStart"
      :fresh-end="highlight.freshEnd"
      :source-start="highlight.sourceStart"
      :source-end="highlight.sourceEnd"
      :byte-step-index="fileStore.outputMeta?.byteStepIndex ?? null"
      @jump="jump"
    />
  </div>
</template>
