import { defineConfig } from 'tsup';

// Bundles the shared workspace package into the output, so the production
// image only needs node_modules for third-party dependencies.
export default defineConfig({
  entry: ['src/server.ts', 'src/db/cli.ts'],
  format: ['esm'],
  target: 'node20',
  platform: 'node',
  outDir: 'dist',
  clean: true,
  sourcemap: true,
  noExternal: ['@logbook/shared'],
});
