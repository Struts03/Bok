import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Integrationstesterna delar en testdatabas och körs därför i en fil åt gången.
    fileParallelism: false,
    testTimeout: 15000,
  },
});
