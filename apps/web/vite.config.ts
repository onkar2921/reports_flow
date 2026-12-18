import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// In development, the dashboard runs on :5173 and forwards API calls to the API on :3000.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:3000',
      '/local-files': 'http://localhost:3000',
    },
  },
});
