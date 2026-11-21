/**
 * The MSB-first bit reader moved to a shared module — FLAC and bzip2 both
 * read their bitstreams most-significant-bit first within each byte.
 */
export { MsbBitReader } from '../msb-bit-reader'
