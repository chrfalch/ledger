import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

/** Builds the task page into one self-contained index.html; a caller of Vite's build API can pass its own `build.outDir`. */
export default defineConfig({
  root: path('./web'),
  plugins: [react(), viteSingleFile()],
  build: { outDir: path('./dist/web'), emptyOutDir: true },
});
