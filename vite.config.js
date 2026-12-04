import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'path';
import { readFileSync } from 'fs';

const pkg = JSON.parse(readFileSync(path.join(__dirname, 'package.json'), 'utf8'));

export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version)
  },
  root: path.join(__dirname, 'desktop/frontend'),
  publicDir: path.join(__dirname, 'desktop/frontend/public'),
  build: {
    outDir: path.join(__dirname, 'release/desktop/build/client'),
    emptyOutDir: true
  },
  server: {
    port: 3000,
    proxy: {
      '/api': {
        target: 'http://localhost:5050',
        changeOrigin: true,
        cookieDomainRewrite: 'localhost'
      },
      '/data': {
        target: 'http://localhost:5050',
        changeOrigin: true,
        cookieDomainRewrite: 'localhost'
      },
      '/socket.io': {
        target: 'http://localhost:5050',
        ws: true,
        changeOrigin: true
      }
    }
  }
});
