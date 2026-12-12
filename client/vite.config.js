import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '')
  const backend = env.VITE_DEV_SERVER_URL || 'http://localhost:5000'

  return {
    plugins: [react()],
    server: {
      proxy: {
        // Same-origin API calls in dev; nginx does the same in production.
        '/api': {
          target: backend,
          changeOrigin: true,
        },
        '/socket.io': {
          target: backend,
          changeOrigin: true,
          ws: true,
        },
      },
    },
  }
})
