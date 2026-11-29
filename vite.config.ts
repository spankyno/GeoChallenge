import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
      output: {
        // Separar dependencias pesadas: el shell de la app carga rápido y el
        // navegador cachea maplibre/clerk/react entre despliegues.
        manualChunks(id: string) {
          if (!id.includes('node_modules')) return undefined
          if (id.includes('maplibre-gl')) return 'maplibre'
          if (/node_modules\/(react|react-dom|scheduler)\//.test(id)) return 'react'
          if (id.includes('@clerk')) return 'clerk'
          return undefined
        },
      },
    },
    // maplibre-gl pesa ~1 MB minificado: es su propio chunk y se carga bajo demanda
    chunkSizeWarningLimit: 1100,
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'functions/**/*.test.ts'],
  },
})
