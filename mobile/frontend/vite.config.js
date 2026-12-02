import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const API_TARGET = process.env.MOBILE_API_TARGET || 'http://localhost:5050';

export default defineConfig({
  base: '/m/',
  plugins: [react(), tailwindcss()],
  server: {
    port: 5175,
    proxy: {
      '/api': { target: API_TARGET, changeOrigin: true },
      '/socket.io': { target: API_TARGET, ws: true }
    }
  },
  build: {
    outDir: '../../release/mobile/web-build', emptyOutDir: true
  }
});
