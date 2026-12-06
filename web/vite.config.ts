import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// In development the API runs on :8080 and the simulators on :4000
// (scripts/dev-start.sh). In Docker, nginx does the same routing.
export default defineConfig({
  root: __dirname,
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:8080',
      '/sim': { target: 'http://localhost:4000', rewrite: (p) => p.replace(/^\/sim/, '') },
    },
  },
  build: { outDir: 'dist', emptyOutDir: true },
});
