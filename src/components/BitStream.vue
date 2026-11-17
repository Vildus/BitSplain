<script setup lang="ts">
import { computed } from 'vue'

import { hex } from '@/utils/format'

const props = defineProps<{
  bytes: Uint8Array
  bitStart: number
  bitEnd: number
  /** Bit order within each byte: DEFLATE reads LSB-first, zstd MSB-first. */
  msbFirst?: boolean
  /** Caption override for range-coded streams (lzma/xz). */
  rangeCoder?: boolean
  /**
   * How step bit indices map to cells: 'lsb' (default) numbers bits by
   * value position within each byte; 'msb' numbers them by display cell
   * (FLAC's forward MSB-first bitstream). Both must pair with msbFirst
   * rendering of the same orientation.
   */
  numbering?: 'lsb' | 'msb'
}>()

const CONTEXT_BEFORE = 2
const CONTEXT_AFTER = 6

/** Bytes shown: a window around the current step's first bit. */
const windowStart = computed(() =>
  Math.max(0, Math.floor(props.bitStart / 8) - CONTEXT_BEFORE),
)

const windowBytes = computed(() => {
  const result: { offset: number; byte: number }[] = []
  for (let offset = windowStart.value; offset < props.bytes.length; offset++) {
    if (result.length >= CONTEXT_BEFORE + CONTEXT_AFTER) break
    result.push({ offset, byte: props.bytes[offset]! })
  }
  return result
})

const caption = computed(() => {
  if (props.rangeCoder) {
    return 'bytes feed the range coder — individual bits are not addressable; input is consumed only at renormalization'
  }
  if (props.msbFirst) {
    return 'this stream is read BACKWARDS from the end of its section — within each byte, bits are read MSB-first; the highlighted cells are this step\u2019s exact bits'
  }
  return 'bits are read LSB-first within each byte — highlighted bits belong to the current step'
})

/** The absolute bit a display cell shows (mirrored for MSB-first rendering). */
function absoluteBit(byteOffset: number, bitInByte: number): number {
  if (props.numbering === 'msb') return byteOffset * 8 + bitInByte
  return byteOffset * 8 + (props.msbFirst ? 7 - bitInByte : bitInByte)
}

function isHighlighted(bitIndex: number): boolean {
  return bitIndex >= props.bitStart && bitIndex < props.bitEnd
}

function bitValue(byteOffset: number, bitInByte: number): number {
  // MSB-first reading takes bit 7 first; LSB-first takes bit 0 first.
  const position = props.msbFirst ? 7 - bitInByte : bitInByte
  return (props.bytes[byteOffset]! >>> position) & 1
}
</script>

<template>
  <div data-testid="bit-stream" class="overflow-x-auto bg-slate-950 p-3 font-mono text-xs">
    <p class="mb-2 text-[10px] uppercase tracking-wider text-slate-600">
      {{ caption }}
      ({{ props.bitStart }}–{{ props.bitEnd }})
    </p>
    <table class="border-separate border-spacing-1">
      <tbody>
        <tr v-for="entry in windowBytes" :key="entry.offset" :data-testid="`bit-row-${entry.offset}`">
          <td class="pr-3 text-right text-slate-600">
            {{ entry.offset.toString(16).padStart(4, '0') }}
          </td>
          <td
            v-for="bitInByte in [...Array(8).keys()]"
            :key="bitInByte"
            class="h-6 w-6 rounded text-center font-bold"
            :class="
              isHighlighted(absoluteBit(entry.offset, bitInByte))
                ? 'bg-sky-600 text-white ring-1 ring-sky-300'
                : 'bg-slate-900 text-slate-400'
            "
            :title="`bit ${absoluteBit(entry.offset, bitInByte)} (byte ${entry.offset}, position ${bitInByte})`"
          >
            {{ bitValue(entry.offset, bitInByte) }}
          </td>
          <td class="pl-3 text-slate-500">0x{{ hex(entry.byte) }}</td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
