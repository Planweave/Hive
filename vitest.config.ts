import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts', 'packages/adapters/planner/*.test.ts'],
    exclude: ['**/evidence/**', '**/dist/**', '**/node_modules/**'],
  },
})
