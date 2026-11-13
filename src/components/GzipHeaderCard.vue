<script setup lang="ts">
import type { MemberModel } from '@/lib/model'
import { hexList } from '@/utils/format'

const props = defineProps<{ member: MemberModel }>()

interface FieldRow {
  name: string
  bytes: string
  value: string
  meaning: string
}

const rows: FieldRow[] = (() => {
  const h = props.member.header
  if (!h) return []
  const result: FieldRow[] = [
    { name: 'magic', bytes: '1F 8B', value: '1f 8b', meaning: 'gzip magic number' },
    { name: 'CM', bytes: hexList([h.cm]), value: String(h.cm), meaning: 'compression method (8 = DEFLATE)' },
    {
      name: 'FLG',
      bytes: hexList([h.flg]),
      value: `0x${h.flg.toString(16).padStart(2, '0')}`,
      meaning: Object.entries(h.flags)
        .filter(([, on]) => on)
        .map(([name]) => name.toUpperCase())
        .join(' ') || 'no optional fields',
    },
    {
      name: 'MTIME',
      bytes: hexList([
        h.mtime & 0xff,
        (h.mtime >> 8) & 0xff,
        (h.mtime >> 16) & 0xff,
        (h.mtime >>> 24) & 0xff,
      ]),
      value: String(h.mtime),
      meaning: h.mtime === 0 ? 'no timestamp' : new Date(h.mtime * 1000).toISOString(),
    },
    { name: 'XFL', bytes: hexList([h.xfl]), value: String(h.xfl), meaning: 'extra flags' },
    { name: 'OS', bytes: hexList([h.os]), value: String(h.os), meaning: 'operating system' },
  ]
  if (h.extra) {
    result.push({
      name: 'FEXTRA',
      bytes: `${hexList(h.extra.data.slice(0, 8))}${h.extra.data.length > 8 ? ' …' : ''}`,
      value: `XLEN ${h.extra.xlen}`,
      meaning: 'extra field',
    })
  }
  if (h.fileName !== undefined) {
    result.push({ name: 'FNAME', bytes: '—', value: h.fileName, meaning: 'original file name' })
  }
  if (h.comment !== undefined) {
    result.push({ name: 'FCOMMENT', bytes: '—', value: h.comment, meaning: 'comment' })
  }
  if (h.fhcrc !== undefined) {
    result.push({
      name: 'FHCRC',
      bytes: hexList([h.fhcrc & 0xff, (h.fhcrc >> 8) & 0xff]),
      value: `0x${h.fhcrc.toString(16).padStart(4, '0')}`,
      meaning: 'CRC-16 of the header',
    })
  }
  return result
})()
</script>

<template>
  <article
    data-testid="gzip-header-card"
    class="rounded-xl border border-slate-800 bg-slate-900/40 p-4"
  >
    <header class="mb-3 flex flex-wrap items-center justify-between gap-2">
      <h3 class="text-sm font-bold text-slate-200">
        Member #{{ member.index }} — gzip header
      </h3>
      <span class="text-[11px] text-slate-500">
        bytes {{ member.byteStart }}–{{ member.headerEndByte }}
      </span>
    </header>

    <div class="overflow-x-auto">
      <table class="w-full min-w-lg font-mono text-xs">
        <thead class="text-slate-500">
          <tr>
            <th class="px-3 py-1.5 text-left font-semibold">field</th>
            <th class="px-3 py-1.5 text-left font-semibold">raw bytes</th>
            <th class="px-3 py-1.5 text-left font-semibold">value</th>
            <th class="px-3 py-1.5 text-left font-semibold">meaning</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="row in rows"
            :key="row.name"
            :data-testid="`header-field-${row.name}`"
            class="border-t border-slate-800/60"
          >
            <td class="px-3 py-1 font-semibold text-fuchsia-300">{{ row.name }}</td>
            <td class="px-3 py-1 text-slate-500">{{ row.bytes }}</td>
            <td class="px-3 py-1 text-slate-300">{{ row.value }}</td>
            <td class="px-3 py-1 text-slate-400">{{ row.meaning }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <footer
      v-if="member.trailer"
      class="mt-3 flex flex-wrap items-center gap-3 text-xs"
      data-testid="trailer-status"
    >
      <span class="text-slate-500">
        trailer at bytes {{ member.trailer.byteStart }}–{{ member.trailer.byteStart + 8 }}:
      </span>
      <span
        class="rounded px-2 py-0.5 font-semibold"
        :class="member.trailer.crcOk ? 'bg-emerald-950 text-emerald-400' : 'bg-red-950 text-red-400'"
      >
        CRC-32 {{ member.trailer.crcOk ? '✓ verified' : '✗ MISMATCH' }}
      </span>
      <span
        class="rounded px-2 py-0.5 font-semibold"
        :class="member.trailer.isizeOk ? 'bg-emerald-950 text-emerald-400' : 'bg-red-950 text-red-400'"
      >
        ISIZE {{ member.trailer.isizeOk ? '✓ verified' : '✗ MISMATCH' }}
      </span>
    </footer>

    <p v-if="member.error" class="mt-3 rounded-lg bg-red-950/60 p-2 text-xs text-red-300">
      decode error: {{ member.error }}
    </p>
  </article>
</template>
