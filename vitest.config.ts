import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      include: ['src/**/*.ts'],
      exclude: [
        // Type-only. v8 reports it as 0% because nothing survives compilation,
        // which is noise rather than a gap.
        'src/types.ts',
        'src/webhooks/events.ts',
        // Re-export barrels. Covered transitively by everything that imports them.
        'src/index.ts',
        'src/webhooks/index.ts',
        // `src/tts.ts` is deliberately NOT excluded. It sits around a third
        // covered because the synthesis path needs the Edge endpoint and an
        // ffmpeg binary, and mocking both would only test the mock. Leaving it
        // in keeps the number honest and marks the file to reach for first if
        // the suite ever grows an integration tier.
      ],
      /**
       * Deliberately below what the suite currently reaches, so the gate catches
       * a real regression instead of failing on every ordinary change. Raise it
       * when a number has held for a while, never to chase a round figure:
       * coverage bought by tests that assert nothing is worse than no coverage,
       * because it looks like safety.
       */
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 75,
        statements: 80,
      },
    },
  },
})
