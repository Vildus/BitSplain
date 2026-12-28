/** Async component wrapper with a visible chunk-load failure state.
 *
 *  A format chunk is a network request like any other; if it fails the
 *  panel must say so instead of rendering an empty box. The retry is a
 *  full reload (the module map is immutable once a load failed), which
 *  also re-fetches the entry chunks from the HTTP cache where possible. */
import { defineAsyncComponent, defineComponent, h, type Component } from 'vue'

const ChunkError = defineComponent({
  name: 'AsyncChunkError',
  setup() {
    return () =>
      h(
        'div',
        {
          class:
            'm-4 rounded-lg border border-rose-800/70 bg-rose-950/30 p-4 text-sm text-rose-200',
          role: 'alert',
          'data-testid': 'async-chunk-error',
        },
        [
          h('p', { class: 'font-medium' }, 'This panel’s code could not be loaded.'),
          h(
            'p',
            { class: 'mt-1 text-xs text-rose-300/80' },
            'The decoder/UI chunk may have failed to download. Check the connection and reload.',
          ),
          h(
            'button',
            {
              type: 'button',
              class:
                'mt-3 rounded border border-rose-700 px-2 py-1 text-xs text-rose-100 hover:bg-rose-900/50',
              onClick: () => window.location.reload(),
            },
            'Reload',
          ),
        ],
      )
  },
})

export function lazyPanel(loader: () => Promise<{ default: Component }>): Component {
  return defineAsyncComponent({
    loader,
    errorComponent: ChunkError,
    timeout: 30_000,
  })
}