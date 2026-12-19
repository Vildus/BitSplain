<script setup lang="ts">
import { computed } from 'vue'

import type { StepBitField } from '@/lib/steps'
import { bitFieldCellStyle, buildLocalColorMap } from '@/utils/bit-palette'
import { hex } from '@/utils/format'

const props = defineProps<{
  bytes: Uint8Array
  bitStart: number
  bitEnd: number
  /** Bit order within each byte: DEFLATE reads LSB-first, zstd MSB-first. */
  msbFirst?: boolean
  /** The stream is read BACKWARDS from its end (zstd's Huffman
   *  streams); forward MSB-first formats (FLAC, JPEG, MP3, MP4/AVC)
   * leave this off. */
  reverse?: boolean
  /** Caption override for range-coded streams (lzma/xz). */
  rangeCoder?: boolean
  /**
   * How step bit indices map to cells: 'lsb' (default) numbers bits by
   * value position within each byte; 'msb' numbers them by display cell
   * (FLAC's forward MSB-first bitstream). Both must pair with msbFirst
   * rendering of the same orientation.
   */
  numbering?: 'lsb' | 'msb'
  /** Per-field highlighting of the current step's bits, when annotated. */
  fields?: StepBitField[]
  /** Locally colored fields: colors separate meanings within this step. */
  localColors?: boolean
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
  if (props.reverse) {
    return 'this stream is read BACKWARDS from the end of its section — within each byte, bits are read MSB-first; the highlighted cells are this step\u2019s exact bits'
  }
  if (props.msbFirst) {
    return 'this stream is read forward, MSB-first within each byte (big-endian) — the highlighted cells are this step\u2019s exact bits'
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

/** The field that owns this bit, if the step carries annotations. */
function fieldAt(bitIndex: number): StepBitField | undefined {
  return props.fields?.find((f) => bitIndex >= f.bitStart && bitIndex < f.bitEnd)
}

/** group → color for locally colored steps (empty map otherwise). */
const localColorMap = computed(() =>
  props.localColors ? buildLocalColorMap(props.fields ?? []) : new Map<string, string>(),
)

function bitValue(byteOffset: number, bitInByte: number): number {
  // MSB-first reading takes bit 7 first; LSB-first takes bit 0 first.
  const position = props.msbFirst ? 7 - bitInByte : bitInByte
  return (props.bytes[byteOffset]! >>> position) & 1
}

/** Cell classes + inline styles: field-colored if annotated. */
function cellClass(bitIndex: number): string {
  if (fieldAt(bitIndex)) return 'rounded text-center font-bold ring-1'
  return isHighlighted(bitIndex)
    ? 'bg-sky-600 text-white ring-1 ring-sky-300 rounded text-center font-bold'
    : 'bg-slate-900 text-slate-400 rounded text-center font-bold'
}

function cellStyle(bitIndex: number): Record<string, string> | undefined {
  const field = fieldAt(bitIndex)
  return field ? bitFieldCellStyle(field, localColorMap.value) : undefined
}

function cellTitle(byteOffset: number, bitInByte: number, bitIndex: number): string {
  const field = fieldAt(bitIndex)
  const base = `bit ${bitIndex} (byte ${byteOffset}, position ${bitInByte})`
  return field ? `${base} — ${field.label}` : base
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
            :data-testid="`bit-cell-${absoluteBit(entry.offset, bitInByte)}`"
            class="h-6 w-6"
            :class="cellClass(absoluteBit(entry.offset, bitInByte))"
            :style="cellStyle(absoluteBit(entry.offset, bitInByte))"
            :title="cellTitle(entry.offset, bitInByte, absoluteBit(entry.offset, bitInByte))"
          >
            {{ bitValue(entry.offset, bitInByte) }}
          </td>
          <td class="pl-3 text-slate-500">0x{{ hex(entry.byte) }}</td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
