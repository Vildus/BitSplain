<script setup lang="ts">
import { computed, ref } from 'vue'

import { AAC_SPECTRAL_VECTOR_CODES } from '@/lib/aac/tables'
import { aacSpectralTuplePreview } from '@/lib/aac/aac-codebook-labels'
import { DIST_BASE, DIST_EXTRA, LENGTH_BASE, LENGTH_EXTRA } from '@/lib/deflate/constants'
import type { HuffmanTableInfo } from '@/lib/huffman'
import { literalMeaning } from '@/utils/format'

const props = defineProps<{
  table: HuffmanTableInfo
  /** Which alphabet this table decodes — controls the "meaning" column. */
  alphabet:
    | 'litlen'
    | 'dist'
    | 'cl'
    | 'webp-green'
    | 'webp-literal'
    | 'webp-dist'
    | 'jpeg-dc'
    | 'jpeg-ac'
    | 'avc-token'
    | 'avc-total-zeros'
    | 'avc-run-before'
    | 'aac-spectral'
    | 'aac-scalefactor'
  /** AAC spectral codebook number (1–11) for the vector/tuple meaning. */
  codebook?: number
  /** Custom per-symbol meaning (Vorbis codebooks, whose entries are VQ vectors). */
  symbolMeaning?: (symbol: number) => string
  highlightSymbol?: number
}>()

const filter = ref('')
/** Row order: by code (length, then code value) or by symbol. */
const sort = ref<'canonical' | 'symbol'>('canonical')

const entries = computed(() => {
  const query = filter.value.trim()
  let list = [...props.table.entries]
  if (sort.value === 'symbol') {
    list.sort((a, b) => a.symbol - b.symbol)
  } else {
    // Canonical order is code order: shorter codes first, then the
    // numeric code value. Same-length codes are equal-width binary
    // strings, so lexical order is numeric order.
    list.sort((a, b) => a.codeLength - b.codeLength || (a.codeBinary < b.codeBinary ? -1 : a.codeBinary > b.codeBinary ? 1 : 0))
  }
  if (!query) return list
  return list.filter((e) => String(e.symbol).includes(query))
})

/** VP8L prefix-coding of a value: <4 → literal, else offset + extra bits. */
function vp8lPrefixMeaning(code: number): string {
  if (code < 4) return `value ${code + 1}`
  const extraBits = (code - 2) >> 1
  const offset = (2 + (code & 1)) << extraBits
  const base = offset + 1
  return `values ${base.toLocaleString()}–${(base + (1 << extraBits) - 1).toLocaleString()} (+${extraBits} extra bit${extraBits === 1 ? '' : 's'})`
}

/** JPEG references symbols in hex (0xA5); the rest stay decimal. */
function symbolText(symbol: number): string {
  return props.alphabet === 'jpeg-dc' || props.alphabet === 'jpeg-ac'
    ? `0x${symbol.toString(16).padStart(2, '0').toUpperCase()}`
    : String(symbol)
}

function meaning(symbol: number): string {
  if (props.symbolMeaning) return props.symbolMeaning(symbol)
  if (props.alphabet === 'litlen') {
    if (symbol < 256) return `literal ${literalMeaning(symbol)}`
    if (symbol === 256) return 'end of block'
    const idx = symbol - 257
    if (idx < LENGTH_BASE.length) {
      const extra = LENGTH_EXTRA[idx]!
      return `match length ${LENGTH_BASE[idx]}${extra ? ` +${extra} extra bits` : ''}`
    }
    return 'invalid'
  }
  if (props.alphabet === 'dist') {
    if (symbol < DIST_BASE.length) {
      const extra = DIST_EXTRA[symbol]!
      return `distance ${DIST_BASE[symbol]}${extra ? ` +${extra} extra bits` : ''}`
    }
    return 'invalid'
  }
  if (props.alphabet === 'webp-green') {
    if (symbol < 256) return `literal green ${symbol}`
    if (symbol < 256 + 24) return `copy length code ${symbol - 256}: ${vp8lPrefixMeaning(symbol - 256)} pixels`
    return `color cache slot ${symbol - 280}`
  }
  if (props.alphabet === 'webp-literal') {
    return `literal value ${symbol}`
  }
  if (props.alphabet === 'webp-dist') {
    return `distance code ${symbol}: ${vp8lPrefixMeaning(symbol)}`
  }
  if (props.alphabet === 'jpeg-dc') {
    // The DC symbol IS the magnitude category of the block's
    // differential DC coefficient.
    return symbol === 0
      ? 'DC difference 0 (no extra bits)'
      : `DC difference category ${symbol} (${symbol} extra bits, ±${(1 << (symbol - 1))}–${(1 << symbol) - 1})`
  }
  if (props.alphabet === 'jpeg-ac') {
    // (run << 4) | size: a run of zeros, then one coefficient —
    // except size 0 with run 1..14, the EOBn of progressive scans:
    // "end-of-band run", the next (1<<run)+extra blocks have an
    // all-zero band.
    if (symbol === 0x00) return 'EOB — end of block'
    if (symbol === 0xf0) return 'ZRL — run of 16 zeros'
    const run = symbol >> 4
    const size = symbol & 0xf
    if (size === 0)
      return `EOB${run} — end-of-band run: the next 1–${1 << run} blocks have an all-zero band (progressive)`
    return `run of ${run} zero${run === 1 ? '' : 's'}, then a size-${size} value (${size} extra bits)`
  }
  if (props.alphabet === 'avc-token') {
    // symbol = (totalCoeff << 2) | trailingOnes.
    const t1s = symbol & 3
    const total = symbol >> 2
    return `${t1s} trailing ±1${t1s === 1 ? '' : 's'}, ${total} non-zero coefficient${total === 1 ? '' : 's'}`
  }
  if (props.alphabet === 'avc-total-zeros') {
    return `${symbol} zero${symbol === 1 ? '' : 's'} in the block — the run_befores distribute them`
  }
  if (props.alphabet === 'avc-run-before') {
    return `${symbol} zero${symbol === 1 ? '' : 's'} before the next coefficient in scan order`
  }
  if (props.alphabet === 'aac-spectral') {
    // The codeword decodes to a codebook index; that index maps to a
    // vector code, which unpacks into the quantized tuple.
    const cb = props.codebook ?? 1
    const vector = AAC_SPECTRAL_VECTOR_CODES[cb - 1]?.[symbol] ?? 0
    return `vector ${vector} → ${aacSpectralTuplePreview(cb, vector)}`
  }
  if (props.alphabet === 'aac-scalefactor') {
    const delta = symbol - 60
    return `scalefactor Δ ${delta >= 0 ? '+' : ''}${delta}`
  }
  if (symbol < 16) return `write code length ${symbol}`
  if (symbol === 16) return 'copy previous length ×3–6'
  if (symbol === 17) return 'repeat zero ×3–10'
  return 'repeat zero ×11–138'
}
</script>

<template>
  <div data-testid="huffman-table" class="flex flex-col gap-2">
    <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
      <p class="text-slate-400">
        <span class="font-bold">{{ table.alphabet }}</span> ·
        {{ table.symbolCount }} codes ·
        <span :class="table.complete ? 'text-emerald-400' : 'text-amber-400'">
          {{ table.complete ? 'complete' : 'incomplete' }}{{ table.empty ? ' (empty)' : '' }}
        </span>
      </p>
      <input
        v-model="filter"
        type="search"
        placeholder="filter by symbol…"
        class="w-36 rounded border border-slate-700 bg-slate-800 px-2 py-1 text-xs text-slate-200 placeholder:text-slate-600"
        aria-label="Filter symbols"
      />
      <div class="flex items-center gap-1" role="group" aria-label="Sort order">
        <button
          type="button"
          class="rounded px-1.5 py-0.5 text-[10px]"
          :class="sort === 'canonical' ? 'bg-sky-600 text-white' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'"
          data-testid="huffman-sort-canonical"
          title="Rows in code order: by code length, then code value"
          @click="sort = 'canonical'"
        >
          by code
        </button>
        <button
          type="button"
          class="rounded px-1.5 py-0.5 text-[10px]"
          :class="sort === 'symbol' ? 'bg-sky-600 text-white' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'"
          data-testid="huffman-sort-symbol"
          title="Rows ordered by symbol number"
          @click="sort = 'symbol'"
        >
          by symbol
        </button>
      </div>
    </div>

    <div class="max-h-72 overflow-y-auto rounded-lg border border-slate-800">
      <table class="w-full font-mono text-xs">
        <thead class="sticky top-0 bg-slate-900 text-slate-500">
          <tr>
            <th class="px-3 py-1.5 text-left font-semibold">symbol</th>
            <th class="px-3 py-1.5 text-left font-semibold">code (MSB first)</th>
            <th class="px-3 py-1.5 text-left font-semibold">len</th>
            <th class="px-3 py-1.5 text-left font-semibold">meaning</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="entry in entries"
            :key="entry.symbol"
            :data-testid="`huffman-row-${entry.symbol}`"
            :data-current-code="entry.symbol === highlightSymbol ? 'true' : undefined"
            class="border-t border-slate-800/60"
            :class="entry.symbol === highlightSymbol ? 'bg-sky-900/60' : 'hover:bg-slate-900'"
          >
            <td class="px-3 py-1 text-slate-300">{{ symbolText(entry.symbol) }}</td>
            <td class="px-3 py-1 font-bold tracking-widest text-sky-300">
              {{ entry.codeBinary }}
            </td>
            <td class="px-3 py-1 text-slate-500">{{ entry.codeLength }}</td>
            <td class="px-3 py-1 text-slate-400">{{ meaning(entry.symbol) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
