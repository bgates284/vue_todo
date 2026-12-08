import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { streamApi } from './stream-api/node.js'

// STREAM (public/stream) needs its small server at /stream/api. On Netlify that is an edge function
// (netlify/edge-functions/stream-api.js); here the same code runs inside Vite's dev and preview servers.
const stream = {
  name: 'stream-api',
  configureServer(server) { server.middlewares.use(streamApi({ allowPrivate: true })) },
  configurePreviewServer(server) { server.middlewares.use(streamApi({ allowPrivate: true })) },
}

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [vue(), stream],
})
