/**
 * Size / instrumentation limits.
 *
 * The compressed-input refusal is OPT-IN: a format declares
 * `eagerLimit: true` only when opening it decodes the whole stream up
 * front. Formats that decode lazily (or only their container eagerly)
 * are unbounded by default, so a new lazy format can never be caught by
 * a forgotten allowlist entry.
 */

/** Hard refusal point for formats that opt into the eager limit (10 MiB). */
export const MAX_COMPRESSED_BYTES = 10 * 1024 * 1024

/** Above this size, show a dismissible note that decoding is lazy (64 MiB). */
export const LAZY_NOTE_BYTES = 64 * 1024 * 1024

/** Above this much *uncompressed* output, show a dismissible warning (1 MiB). */
export const WARN_UNCOMPRESSED_BYTES = 1024 * 1024

/** Build the byte→step index only up to this output size (memory guard). */
export const BYTE_INDEX_MAX_OUTPUT = 4 * 1024 * 1024
