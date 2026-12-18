import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { apiOrigin, devPort, host, isLocalRequest } from './src/server/local.js'

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'omniloom-local-only',
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (!isLocalRequest(req.headers, devPort)) {
            res.writeHead(403).end()
            return
          }
          next()
        })
      },
    },
  ],
  build: { outDir: 'dist/client' },
  server: {
    host,
    port: devPort,
    strictPort: true,
    cors: false,
    proxy: { '/api': { target: apiOrigin, changeOrigin: false } },
    fs: {
      deny: [
        '.env', '.env.*', '**/*.{crt,pem,key,pfx,p12,db,db-*,sqlite*}',
        '**/{.git,data,backups,attachments,secrets}/**', '**/.npmrc',
      ],
    },
  },
})
