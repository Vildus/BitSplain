<script setup lang="ts">
/** A small RGBA bitmap (the Playback tab's thumbnails, reference
 *  strips). The source pixels stay owned by the caller; the canvas
 *  is just a nearest/linear-scaled view. */
import { onMounted, ref, watch } from 'vue'

const props = defineProps<{
  pixels: Uint8Array
  width: number
  height: number
  /** Display height in CSS pixels (the canvas keeps its aspect). */
  heightCss?: number
}>()

const canvas = ref<HTMLCanvasElement | null>(null)

function draw(): void {
  const c = canvas.value
  if (!c || props.width <= 0 || props.height <= 0) return
  const ctx = c.getContext('2d')
  if (!ctx) return // jsdom / no canvas — the caller shows a fallback
  c.width = props.width
  c.height = props.height
  ctx.putImageData(
    new ImageData(new Uint8ClampedArray(props.pixels), props.width, props.height),
    0,
    0,
  )
}
onMounted(draw)
watch(() => [props.pixels, props.width, props.height], draw)
</script>

<template>
  <canvas
    ref="canvas"
    class="block rounded"
    :style="{ height: `${props.heightCss ?? 72}px`, width: 'auto', maxWidth: '100%' }"
  />
</template>