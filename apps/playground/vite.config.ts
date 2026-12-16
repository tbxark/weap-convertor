import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
export default defineConfig({
  base: './',
  plugins: [react()],
  worker: { format: 'es' },
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  server: { port: 5173 },
});
