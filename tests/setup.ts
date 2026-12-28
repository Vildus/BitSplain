// Shared test setup. Global mocks for jsdom-missing APIs
// (e.g. canvas measurements) can be added here.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export {}

// Canvas-based inspectors observe their container for repaint. jsdom has
// no layout, so a no-op observer is enough for component tests; e2e does
// the real measurement and painting.
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  } as typeof ResizeObserver
}

/**
 * The app fetches its samples from public/samples/ (static assets). In the
 * Node test runtime there is no server, so route those requests to disk.
 */
const realFetch = globalThis.fetch.bind(globalThis)
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url =
    typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const match = /\/samples\/([^/?#]+)$/.exec(url)
  if (match) {
    const bytes = readFileSync(
      join(process.cwd(), 'public', 'samples', decodeURIComponent(match[1]!)),
    )
    return new Response(bytes, {
      status: 200,
      headers: { 'content-type': 'application/octet-stream' },
    })
  }
  return realFetch(input, init)
}) as typeof fetch
