import { fileURLToPath, URL } from 'node:url'

import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.spec.ts'],
    exclude: ['tests/e2e/**', 'node_modules/**', 'dist/**'],
    // The corpus suites decode multi-hundred-KB fixtures byte-exactly;
    // 5 s (the default) is not enough for them on slower machines under
    // full-suite parallel worker load.
    testTimeout: 30_000,
    coverage: {
      provider: 'v8',
      include: ['src/lib/**', 'src/stores/**', 'src/formats/**', 'src/components/**'],
      exclude: ['src/components/**/*.vue'],
    },
  },
})
