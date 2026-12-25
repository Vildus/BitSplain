<script setup lang="ts">
import { computed } from 'vue'

import type { HuffmanTableInfo } from '@/lib/huffman'

const props = defineProps<{
  table: HuffmanTableInfo
  /** Highlight the path of this code (binary string, MSB first). */
  highlightCode?: string
  /** Optional leaf-label formatter (defaults to the raw symbol). */
  formatSymbol?: (symbol: number) => string
  /** Render at natural width inside the horizontal scroller instead of
   *  shrinking the whole tree to the container (dense AAC codebooks). */
  scrollable?: boolean
}>()

const SPACING = 14
const LEVEL_HEIGHT = 34

interface Positioned {
  x: number
  y: number
  symbol?: number
  isLeaf: boolean
  /** Code prefix that reaches this node ('' for the root). */
  code: string
}

const layout = computed(() => {
  interface RawNode {
    children: [string, RawNode][]
    symbol?: number
  }
  const root: RawNode = { children: [] }
  // Insert every entry's code path; the layout below is order-independent.
  for (const entry of props.table.entries) {
    let node = root
    for (const bit of entry.codeBinary) {
      let child = node.children.find(([b]) => b === bit)?.[1]
      if (!child) {
        child = { children: [] }
        node.children.push([bit, child])
      }
      node = child
    }
    node.symbol = entry.symbol
  }
  // Children are inserted in entry order, which varies by format (zstd
  // tables list the shortest codes first — those start with '1'). Always
  // lay out bit 0 on the left and bit 1 on the right so the tree reads in
  // canonical order no matter how the entries were sorted.
  const sortChildren = (node: RawNode): void => {
    node.children.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    for (const [, child] of node.children) sortChildren(child)
  }
  sortChildren(root)

  // Two-pass layout: leaves get consecutive x positions left→right (in-order),
  // internal nodes sit at the midpoint of their children.
  const nodes: Positioned[] = []
  const edges: { x1: number; y1: number; x2: number; y2: number; code: string }[] = []
  let nextX = 0

  const placeNode = (node: RawNode, depth: number, code: string): number => {
    let x: number
    if (node.children.length === 0) {
      x = nextX++
    } else {
      const childXs = node.children.map(([bit, child]) => placeNode(child, depth + 1, code + bit))
      x = (Math.min(...childXs) + Math.max(...childXs)) / 2
    }
    nodePositions.set(node, { x, y: depth })
    return x
  }
  const nodePositions = new Map<RawNode, { x: number; y: number }>()
  placeNode(root, 0, '')
  const collect = (node: RawNode, depth: number, code: string): void => {
    const pos = nodePositions.get(node)!
    nodes.push({
      x: pos.x,
      y: depth,
      symbol: node.symbol,
      isLeaf: node.children.length === 0,
      code,
    })
    for (const [bit, child] of node.children) {
      const childPos = nodePositions.get(child)!
      edges.push({
        x1: pos.x,
        y1: depth,
        x2: childPos.x,
        y2: depth + 1,
        code: code + bit,
      })
      collect(child, depth + 1, code + bit)
    }
  }
  collect(root, 0, '')

  const leaves = nodes.filter((n) => n.isLeaf)
  const maxDepth = nodes.reduce((acc, n) => Math.max(acc, n.y), 0)
  const width = Math.max(nextX, 1) * SPACING
  const height = (maxDepth + 1) * LEVEL_HEIGHT + 10

  const highlightSet = new Set<string>()
  if (props.highlightCode) {
    for (let i = 1; i <= props.highlightCode.length; i++) {
      highlightSet.add(props.highlightCode.slice(0, i))
    }
  }

  return { nodes, leaves, edges, width, height, highlightSet, maxDepth }
})

const isHighlighted = (code: string): boolean => layout.value.highlightSet.has(code)
</script>

<template>
  <div
    data-testid="huffman-tree"
    class="overflow-x-auto rounded-lg border border-slate-800 bg-slate-950 p-2"
  >
    <svg
      :viewBox="`0 0 ${layout.width} ${layout.height}`"
      :style="{
        height: `${Math.min(320, Math.max(80, layout.height))}px`,
        width: scrollable ? `${layout.width}px` : undefined,
      }"
      :class="scrollable ? 'max-w-none' : 'w-full'"
      preserveAspectRatio="xMidYMid meet"
      role="img"
      aria-label="Huffman code tree"
    >
      <line
        v-for="(edge, i) in layout.edges"
        :key="`edge-${i}`"
        :x1="edge.x1 * SPACING + SPACING / 2"
        :y1="edge.y1 * LEVEL_HEIGHT + 10"
        :x2="edge.x2 * SPACING + SPACING / 2"
        :y2="edge.y2 * LEVEL_HEIGHT + 10"
        :stroke="isHighlighted(edge.code) ? '#38bdf8' : '#334155'"
        :stroke-width="isHighlighted(edge.code) ? 2.5 : 1"
      />
      <template v-for="node in layout.nodes" :key="`node-${node.code}-${node.symbol ?? 'i'}`">
        <circle
          v-if="!node.isLeaf"
          :cx="node.x * SPACING + SPACING / 2"
          :cy="node.y * LEVEL_HEIGHT + 10"
          r="2.5"
          :fill="isHighlighted(node.code) ? '#38bdf8' : '#475569'"
        />
        <g v-else>
          <rect
            :x="node.x * SPACING + 2"
            :y="node.y * LEVEL_HEIGHT + 4"
            width="10"
            height="10"
            rx="2"
            :fill="isHighlighted(node.code) ? '#0ea5e9' : '#1e293b'"
            :stroke="isHighlighted(node.code) ? '#7dd3fc' : '#334155'"
            stroke-width="0.5"
          />
          <text
            :x="node.x * SPACING + 7"
            :y="node.y * LEVEL_HEIGHT + 22"
            text-anchor="middle"
            font-size="8"
            :fill="isHighlighted(node.code) ? '#7dd3fc' : '#64748b'"
          >
            {{ props.formatSymbol ? props.formatSymbol(node.symbol!) : node.symbol }}
          </text>
        </g>
      </template>
    </svg>
    <p class="mt-1 text-center text-[10px] text-slate-600">
      tree of {{ table.entries.length }} codes · depth ≤ {{ layout.maxDepth }} ·
      {{ highlightCode ? `highlighted path: "${highlightCode}"` : 'leaf labels are symbols' }}
    </p>
  </div>
</template>
