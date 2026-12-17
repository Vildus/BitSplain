/**
 * The vitest config for the on-demand debugging harnesses (the MP3
 * shakeout). Deliberately OUTSIDE tests/ — the main suite's include
 * glob never touches these files; they run only via
 * `npm run mp3:shakeout` (see package.json).
 */
import { fileURLToPath, URL } from 'node:url'

import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('../../src', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['scripts/shakeout/mp3-shakeout.ts'],
    testTimeout: 600_000,
  },
})
