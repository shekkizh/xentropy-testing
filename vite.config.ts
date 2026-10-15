import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { resolve } from 'node:path';

// Separate bundles let static articles and the native workspace reuse the shell.
export default defineConfig({
  base: '/ui/',
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': resolve('frontend') } },
  build: {
    outDir: 'dist/ui', emptyOutDir: true, cssCodeSplit: false,
    rollupOptions: {
      input: { app: resolve('frontend/main.tsx'), site: resolve('frontend/site.tsx') },
      output: { entryFileNames: '[name].js', chunkFileNames: '[name]-[hash].js', assetFileNames: '[name][extname]' },
    },
  },
});
