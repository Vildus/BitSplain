/**
 * fileStore: owns the loaded file, its bytes, and the decoded FileModel.
 *
 * Decoding is synchronous (v1 decodes eagerly); the loading status still goes
 * through a microtask so the UI can render a loading state.
 */
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

import { detectFormat } from '@/formats/registry'
import type { FileModel, OutputMeta } from '@/lib/model'
import { buildOutputMeta, decodeAll } from '@/lib/model'
import {
  FINE_STEPS_AUTO_MAX_BYTES,
  MAX_COMPRESSED_BYTES,
  WARN_UNCOMPRESSED_BYTES,
} from '@/lib/limits'
import { getSample, getSampleBytes } from '@/samples'

export type LoadStatus = 'idle' | 'loading' | 'ready' | 'error'

/** Re-decoding with fine steps above this compressed size is refused. */
const FINE_STEPS_HARD_MAX = 2 * 1024 * 1024

export const useFileStore = defineStore('file', () => {
  const status = ref<LoadStatus>('idle')
  const fileName = ref('')
  const bytes = ref<Uint8Array | null>(null)
  const model = ref<FileModel | null>(null)
  const error = ref<string | null>(null)
  /** Dismissible "this file is big" warning. */
  const warning = ref<string | null>(null)
  const fineSteps = ref(false)

  const outputMeta = computed<OutputMeta | null>(() =>
    model.value ? buildOutputMeta(model.value) : null,
  )

  const canToggleFineSteps = computed(() => {
    if (!bytes.value) return false
    return bytes.value.length <= FINE_STEPS_HARD_MAX
  })

  function clearWarning(): void {
    warning.value = null
  }

  function loadBytes(input: Uint8Array, name: string): void {
    status.value = 'loading'
    error.value = null
    warning.value = null
    model.value = null
    fileName.value = name

    if (input.length === 0) {
      status.value = 'error'
      error.value = 'The file is empty — nothing to decode.'
      return
    }
    if (input.length > MAX_COMPRESSED_BYTES) {
      status.value = 'error'
      error.value = `File is too large for this visualizer (${(input.length / (1024 * 1024)).toFixed(1)} MiB compressed). The current limit is 10 MiB — streaming decode is planned.`
      return
    }

    const format = detectFormat(input)
    if (!format) {
      status.value = 'error'
      error.value = `This does not look like a supported compressed file (expected a gzip member: magic 1f 8b 08). Detected first bytes: ${[...input.slice(0, 4)].map((b) => b.toString(16).padStart(2, '0')).join(' ')}`
      return
    }

    const useFineSteps = input.length <= FINE_STEPS_AUTO_MAX_BYTES
    const decoded = format.decode(input, name, { fineSteps: useFineSteps })
    bytes.value = input
    model.value = decoded
    fineSteps.value = decoded.fineSteps

    if (decoded.output.length > WARN_UNCOMPRESSED_BYTES) {
      warning.value = `Large file: ${decoded.output.length.toLocaleString()} bytes of output produce a very long step log — the UI may feel sluggish. You can dismiss this warning.`
    }

    status.value = 'ready'
  }

  async function loadFile(file: File): Promise<void> {
    const buffer = await file.arrayBuffer()
    loadBytes(new Uint8Array(buffer), file.name)
  }

  /** Load one of the built-in samples (embedded in the bundle). */
  function loadSample(id: string): void {
    const sample = getSample(id)
    if (!sample) {
      status.value = 'error'
      error.value = `Unknown sample "${id}"`
      return
    }
    const bytes = getSampleBytes(id)
    if (!bytes) {
      status.value = 'error'
      error.value = `Sample "${sample.title}" has no embedded data — run \`npm run samples\`.`
      return
    }
    loadBytes(bytes, sample.fileName)
  }

  /** Toggle bit-level steps; re-decodes from the stored bytes. */
  function setFineSteps(enabled: boolean): void {
    if (!bytes.value || !model.value) return
    if (enabled && !canToggleFineSteps.value) return
    if (enabled === fineSteps.value) return
    const decoded = decodeAll(bytes.value, fileName.value, { fineSteps: enabled })
    model.value = decoded
    fineSteps.value = enabled
  }

  function reset(): void {
    status.value = 'idle'
    fileName.value = ''
    bytes.value = null
    model.value = null
    error.value = null
    warning.value = null
  }

  return {
    status,
    fileName,
    bytes,
    model,
    error,
    warning,
    fineSteps,
    outputMeta,
    canToggleFineSteps,
    loadBytes,
    loadFile,
    loadSample,
    setFineSteps,
    clearWarning,
    reset,
  }
})
