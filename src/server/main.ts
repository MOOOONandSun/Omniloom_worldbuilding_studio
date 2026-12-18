import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createApp } from './app.js'
import { apiOrigin, apiPort, host } from './local.js'
import { resolvePublicTestConfigFromEnv } from './public-spaces.js'
import { defaultDatabasePath } from './storage/index.js'

const clientDir = join(import.meta.dirname, '../client')
if (!existsSync(join(clientDir, 'index.html'))) {
  console.error('缺少织界构建文件，请先运行 npm.cmd --offline run build。')
  process.exit(1)
}

const publicTest = resolvePublicTestConfigFromEnv()
const app = createApp(publicTest
  ? { clientDir, publicTest }
  : { clientDir, databasePath: process.env.OMNILOOM_DB_PATH ?? defaultDatabasePath })
try {
  const address = await app.listen({ port: apiPort, host })
  console.log(`织界（Omniloom）已启动  ${address}/`)
  if (publicTest) {
    console.log(`公网测试模式已启用（${publicTest.mode}），已载入 ${publicTest.invites.length} 个独立邀请空间。`)
    console.log(`独立测试数据目录：${publicTest.spacesDir}`)
  }
  console.log('请保留此窗口。退出织界时按 Ctrl+C。')
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => void app.close())
  }
  const args = process.argv.slice(2)
  if (process.platform === 'win32' && args.includes('--open') && !args.includes('--no-open')) {
    const home = apiOrigin + '/'
    execFile('cmd.exe', ['/d', '/c', 'start', '', home], { windowsHide: true }, error => {
      if (error) console.error(`未能打开默认浏览器。请手动访问 ${home}`)
    })
  }
} catch (error) {
  console.error('启动失败，请检查数据库和本机端口。', error)
  await app.close()
  process.exitCode = 1
}
