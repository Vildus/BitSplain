/**
 * Size / instrumentation limits.
 *
 * v1 decodes eagerly and keeps the whole step log in memory, so we guard
 * aggressively. The architecture (generator decoder, bit-anchored steps) is
 * ready for a streaming/virtualized follow-up that will lift these.
 */

/** Hard refusal point for the compressed input (10 MiB). */
export const MAX_COMPRESSED_BYTES = 10 * 1024 * 1024

/** Above this much *uncompressed* output, show a dismissible warning (1 MiB). */
export const WARN_UNCOMPRESSED_BYTES = 1024 * 1024

/** Bit-level "fine steps" are auto-enabled only below this compressed size (256 KiB). */
export const FINE_STEPS_AUTO_MAX_BYTES = 256 * 1024

/** Build the byte→step index only up to this output size (memory guard). */
export const BYTE_INDEX_MAX_OUTPUT = 4 * 1024 * 1024
