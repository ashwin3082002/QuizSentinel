import { resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const apiProxyTarget = process.env.VITE_API_PROXY_TARGET ?? 'http://127.0.0.1:8080';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: [
      {
        find: '@quizsentinel/contracts',
        replacement: resolve(__dirname, '../../packages/contracts/src/index.ts'),
      },
      {
        find: '@quizsentinel/domain',
        replacement: resolve(__dirname, '../../packages/domain/src/index.ts'),
      },
      {
        find: '@quizsentinel/ui/tokens.css',
        replacement: resolve(__dirname, '../../packages/ui/src/tokens.css'),
      },
      {
        find: '@quizsentinel/ui',
        replacement: resolve(__dirname, '../../packages/ui/src/index.ts'),
      },
    ],
  },
  server: {
    host: '127.0.0.1',
    port: 4173,
    proxy: {
      '/api': {
        target: apiProxyTarget,
        changeOrigin: true,
        ws: true,
      },
    },
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
    proxy: {
      '/api': {
        target: apiProxyTarget,
        changeOrigin: true,
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
  },
});
