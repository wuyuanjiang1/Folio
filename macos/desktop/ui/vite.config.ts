import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  // Both offline previews embed the application as a single script.
  build: { rollupOptions: { output: { inlineDynamicImports: true } } },
})
