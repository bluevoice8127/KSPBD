import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 5173,
  },
  define: {
    __API_URL__: JSON.stringify(process.env.VITE_API_URL ?? 'http://localhost:4000'),
    __WS_URL__: JSON.stringify(process.env.VITE_WS_URL ?? 'ws://localhost:4000'),
  },
});
