import { defineConfig } from 'vitest/config';

// Standalone Vitest config — pure-logic tests run in the node environment and
// do not need the app's Vite/React/Tailwind plugins.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.{js,jsx}'],
  },
});
