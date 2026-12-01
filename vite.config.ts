import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({ optimizeDeps: { entries: ['index.html'] }, plugins: [react(), {
  name: 'manager-browser-preview',
  configureServer(server) {
    server.middlewares.use('/file-preview.json', async (req, res) => {
      const { filePreviewRequest } = await import('./server/file-preview')
      await filePreviewRequest(req, res)
    })
    server.middlewares.use('/workspace-agents.json', async (req, res) => {
      const { workspaceAgentsRequest } = await import('./server/workspace-agents-http')
      await workspaceAgentsRequest(req, res)
    })
  },
}] })
