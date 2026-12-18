import { createServer, type ViteDevServer } from 'vite'
import { createApp } from '../src/server/app.js'
import { apiPort, devOrigin, host } from '../src/server/local.js'
import { defaultDatabasePath } from '../src/server/storage/index.js'

const app = createApp({
  development: true,
  databasePath: process.env.OMNILOOM_DB_PATH ?? defaultDatabasePath,
})
let vite: ViteDevServer | undefined

async function stop() {
  await Promise.all([vite?.close(), app.close()])
}

try {
  await app.listen({ host, port: apiPort })
  vite = await createServer()
  await vite.listen()
  console.log(`织界（Omniloom）开发版已启动  ${devOrigin}  ·  Ctrl+C 停止`)
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => void stop())
  }
} catch (error) {
  console.error('开发服务启动失败，请检查数据库、依赖和端口。', error)
  await stop()
  process.exitCode = 1
}
