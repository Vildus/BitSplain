/** The Opus TOC configuration table (RFC 6716 Table 2).
 *
 *  Kept in its own dependency-free module: the loader, Overview and
 *  format probes need the TOC facts without pulling the packet/CELT
 *  decoder into the initial bundle. */
export function opusConfig(config: number): {
  mode: 'silk' | 'hybrid' | 'celt'
  bandwidth: 'NB' | 'MB' | 'WB' | 'SWB' | 'FB'
  frameDurationMs: number
} {
  if (config <= 3) return { mode: 'silk', bandwidth: 'NB', frameDurationMs: [10, 20, 40, 60][config]! }
  if (config <= 7) return { mode: 'silk', bandwidth: 'MB', frameDurationMs: [10, 20, 40, 60][config - 4]! }
  if (config <= 11) return { mode: 'silk', bandwidth: 'WB', frameDurationMs: [10, 20, 40, 60][config - 8]! }
  if (config <= 13) return { mode: 'hybrid', bandwidth: 'SWB', frameDurationMs: [10, 20][config - 12]! }
  if (config <= 15) return { mode: 'hybrid', bandwidth: 'FB', frameDurationMs: [10, 20][config - 14]! }
  if (config <= 19) return { mode: 'celt', bandwidth: 'NB', frameDurationMs: [2.5, 5, 10, 20][config - 16]! }
  if (config <= 23) return { mode: 'celt', bandwidth: 'WB', frameDurationMs: [2.5, 5, 10, 20][config - 20]! }
  if (config <= 27) return { mode: 'celt', bandwidth: 'SWB', frameDurationMs: [2.5, 5, 10, 20][config - 24]! }
  return { mode: 'celt', bandwidth: 'FB', frameDurationMs: [2.5, 5, 10, 20][config - 28]! }
}