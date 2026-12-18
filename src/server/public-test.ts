import { execFile, execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

if (!process.env.OMNILOOM_PORT?.trim()) {
  process.env.OMNILOOM_PORT = '4311'
}

const [{ createApp }, { apiPort, host, resolvePublicOrigin }, { defaultPublicSpacesDir, parseInviteCodes, parseInviteLines }] =
  await Promise.all([
    import('./app.js'),
    import('./local.js'),
    import('./public-spaces.js'),
  ])

const projectRoot = join(import.meta.dirname, '../..')
const clientDir = join(import.meta.dirname, '../client')
const tunnelUrlPattern = /https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com/i
const tunnelRegisteredPattern = /Registered tunnel connection/i
const registerWarnTimeoutMs = 12_000
const probeMaxAttempts = 12
const probeIntervalMs = 1_500
const probeRequestTimeoutMs = 3_000

function resolveTunnelProtocol(raw?: string): 'http2' | 'quic' | 'auto' {
  const value = raw?.trim().toLowerCase()
  if (value === 'http2' || value === 'quic' || value === 'auto') return value
  return 'http2'
}

function stripOptionalQuotes(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

function readTunnelConfigFile(filePath: string): { publicOrigin: string; tunnelToken: string } {
  if (!existsSync(filePath)) return { publicOrigin: '', tunnelToken: '' }
  let publicOrigin = ''
  let tunnelToken = ''
  for (const rawLine of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq === -1) continue
    const key = line.slice(0, eq).trim().toUpperCase()
    const value = stripOptionalQuotes(line.slice(eq + 1))
    if (key === 'PUBLIC_ORIGIN') publicOrigin = value
    if (key === 'TUNNEL_TOKEN') tunnelToken = value
  }
  return { publicOrigin, tunnelToken }
}

function findCloudflared(): string | null {
  try {
    const output = execFileSync('where.exe', ['cloudflared'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const first = output.split(/\r?\n/).map(line => line.trim()).find(Boolean)
    if (first && existsSync(first)) return first
  } catch {
    // Explorer PATH may be stale right after winget installation.
  }
  const candidates = [
    process.env['ProgramFiles(x86)'] ? join(process.env['ProgramFiles(x86)'], 'cloudflared', 'cloudflared.exe') : '',
    'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
    process.env.ProgramFiles ? join(process.env.ProgramFiles, 'cloudflared', 'cloudflared.exe') : '',
    'C:\\Program Files\\cloudflared\\cloudflared.exe',
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe') : '',
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

function ensureAndLoadInvites(invitesFile: string) {
  mkdirSync(dirname(invitesFile), { recursive: true })
  if (!existsSync(invitesFile)) {
    const codeA = randomBytes(6).toString('hex')
    const codeB = randomBytes(6).toString('hex')
    const lines = [
      '# 织界（Omniloom）公网测试邀请码清单',
      '# 格式：每行一条「昵称:邀请码」或纯「邀请码」（邀请码至少 4 位字符）',
      '# 以 # 开头的行为注释，空行会被忽略。每个邀请码对应独立 SQLite 空间，不触碰本地 data\\omniloom.sqlite。',
      `朋友A:${codeA}`,
      `朋友B:${codeB}`,
      '',
    ]
    writeFileSync(invitesFile, lines.join('\r\n'), 'utf8')
    console.log(`已首次自动生成高熵随机邀请码文件：${invitesFile}`)
  }

  const rawContent = readFileSync(invitesFile, 'utf8')
  const visibleLines = rawContent
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('#'))

  console.log(`当前公网测试邀请码清单（文件：${invitesFile}）：`)
  if (visibleLines.length === 0) {
    console.log('  （当前文件中没有有效邀请码，请编辑后重新启动）')
  } else {
    for (const line of visibleLines) console.log(`  ${line}`)
  }
  console.log('提示：可直接复制上方邀请码发给朋友；每个邀请码拥有独立隔离的测试空间。\n')

  const invites = parseInviteLines(rawContent)
  if (process.env.OMNILOOM_INVITE_CODES?.trim()) {
    invites.push(...parseInviteCodes(process.env.OMNILOOM_INVITE_CODES))
  }
  return invites
}

async function main() {
  if (!existsSync(join(clientDir, 'index.html'))) {
    console.error('缺少织界前端构建文件，请先运行 npm.cmd --offline run build。')
    process.exitCode = 1
    return
  }

  const invitesFile = process.env.OMNILOOM_INVITES_FILE?.trim() || join(projectRoot, 'data', 'public-invites.txt')
  const spacesDir = process.env.OMNILOOM_SPACES_DIR?.trim() || defaultPublicSpacesDir
  const invites = ensureAndLoadInvites(invitesFile)
  if (invites.length === 0) {
    console.error('公网测试模式至少需要配置一个不少于 4 位的有效邀请码。')
    process.exitCode = 1
    return
  }

  const cloudflaredPath = findCloudflared()
  if (!cloudflaredPath) {
    console.error('未找到 cloudflared。公网测试模式需要安装 Cloudflare Tunnel 客户端。')
    console.error('可在 PowerShell 中运行以下命令安装：')
    console.error('  winget install --id Cloudflare.cloudflared')
    console.error('安装完成后重新双击「启动公网测试.cmd」即可自动探测。')
    process.exitCode = 1
    return
  }

  const tunnelConfigFile = process.env.OMNILOOM_TUNNEL_CONFIG_FILE?.trim() || join(projectRoot, 'data', 'public-tunnel.txt')
  const fileTunnel = readTunnelConfigFile(tunnelConfigFile)
  const rawPublicOrigin = process.env.OMNILOOM_PUBLIC_ORIGIN?.trim() || fileTunnel.publicOrigin
  const tunnelToken = process.env.OMNILOOM_TUNNEL_TOKEN?.trim() || fileTunnel.tunnelToken
  const publicOrigin = resolvePublicOrigin(rawPublicOrigin)
  const isNamedTunnel = Boolean(publicOrigin && tunnelToken)
  if ((rawPublicOrigin || tunnelToken) && !isNamedTunnel) {
    console.warn('提示：未同时提供合法的 PUBLIC_ORIGIN（https://...）与非空 TUNNEL_TOKEN，已自动回退到免费临时 trycloudflare.com 模式。\n')
  }

  const sessionSecret = process.env.OMNILOOM_SESSION_SECRET?.trim() || undefined
  const app = createApp({
    clientDir,
    publicTest: isNamedTunnel
      ? {
          mode: 'custom',
          publicOrigin: publicOrigin!,
          trustCfConnectingIp: true,
          invites,
          spacesDir,
          sessionSecret,
        }
      : {
          mode: 'trycloudflare',
          publicOrigin,
          invites,
          spacesDir,
          sessionSecret,
        },
  })

  const tunnelProtocol = resolveTunnelProtocol(process.env.OMNILOOM_TUNNEL_PROTOCOL)
  const localUrl = `http://${host}:${apiPort}/`

  try {
    const address = await app.listen({ port: apiPort, host })
    console.log(`织界（Omniloom）公网测试服务已就绪  ${address}/`)
    console.log(`本机直连验证地址：${localUrl}（可先打开确认本机服务与邀请码正常）`)
    console.log(`已载入 ${invites.length} 个独立邀请空间，测试数据目录：${spacesDir}`)
    console.log(`已定位 cloudflared：${cloudflaredPath}（隧道协议：${tunnelProtocol}，IPv4）`)
    if (isNamedTunnel) {
      console.log('\n============================================================')
      console.log(`固定公网测试地址：${publicOrigin}`)
      console.log(`本机直连验证：${localUrl}`)
      console.log(`请将公网链接与 ${invitesFile} 中的邀请码一并发给朋友。`)
      console.log('正在连接 Cloudflare 固定域名隧道（Named Tunnel），待连接注册并探测就绪后将自动打开浏览器；按 Ctrl+C 退出。')
      console.log('============================================================\n')
    } else {
      console.log('正在建立 Cloudflare 临时隧道，待连接注册且公网域名探测就绪后将自动打开浏览器；按 Ctrl+C 退出。\n')
    }
  } catch (error) {
    console.error('公网测试服务启动失败，请检查端口占用或配置。', error)
    await app.close()
    process.exitCode = 1
    return
  }

  let shuttingDown = false
  let tunnelUrl: string | null = isNamedTunnel ? publicOrigin! : null
  let tunnelRegistered = false
  let probeStarted = false
  let buffer = ''
  let registerWarnTimer: NodeJS.Timeout | null = null
  let activeSleepTimer: NodeJS.Timeout | null = null
  let activeSleepResolve: (() => void) | null = null
  let activeProbeAbort: AbortController | null = null
  let appClosed = false

  const closeAppOnce = async () => {
    if (appClosed) return
    appClosed = true
    await app.close()
  }

  const cleanupTimersAndProbe = () => {
    if (registerWarnTimer) {
      clearTimeout(registerWarnTimer)
      registerWarnTimer = null
    }
    if (activeSleepTimer) {
      clearTimeout(activeSleepTimer)
      activeSleepTimer = null
    }
    if (activeSleepResolve) {
      const resolve = activeSleepResolve
      activeSleepResolve = null
      resolve()
    }
    if (activeProbeAbort) {
      activeProbeAbort.abort()
      activeProbeAbort = null
    }
  }

  const startRegisterWarnTimer = () => {
    if (tunnelRegistered || registerWarnTimer) return
    registerWarnTimer = setTimeout(() => {
      registerWarnTimer = null
      if (!tunnelRegistered && !shuttingDown) {
        console.warn('\n提示：12 秒内尚未检测到隧道注册成功（Registered tunnel connection），请检查当前网络、代理或隧道 Token 配置。')
        console.warn(`若暂时无法连通公网，可先访问本机 ${localUrl} 验证服务正常，或切换代理节点后重试。`)
      }
    }, registerWarnTimeoutMs)
  }

  const cancellableSleep = (ms: number) => new Promise<void>(resolve => {
    if (shuttingDown) {
      resolve()
      return
    }
    activeSleepResolve = resolve
    activeSleepTimer = setTimeout(() => {
      activeSleepTimer = null
      activeSleepResolve = null
      resolve()
    }, ms)
  })

  const probeAndOpen = async (url: string) => {
    if (probeStarted || shuttingDown) return
    probeStarted = true
    const healthUrl = `${url}/api/health`
    for (let attempt = 1; attempt <= probeMaxAttempts; attempt++) {
      if (shuttingDown) return
      const controller = new AbortController()
      activeProbeAbort = controller
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(probeRequestTimeoutMs)])
        const response = await fetch(healthUrl, { signal, cache: 'no-store' })
        await response.body?.cancel().catch(() => {})
        if (response.status === 200) {
          activeProbeAbort = null
          if (shuttingDown) return
          console.log(`\n公网测试地址已探测就绪（HTTP 200），正在自动打开默认浏览器：${url}`)
          execFile('cmd.exe', ['/d', '/c', 'start', '', url], { windowsHide: true }, error => {
            if (error) console.error(`未能自动打开浏览器，请手动访问：${url}`)
          })
          return
        }
      } catch {
        // DNS propagation or edge connection may still be warming up; retry until exhausted.
      } finally {
        if (activeProbeAbort === controller) activeProbeAbort = null
      }
      if (attempt < probeMaxAttempts && !shuttingDown) {
        await cancellableSleep(probeIntervalMs)
      }
    }
    if (!shuttingDown) {
      console.warn(`\n提示：公网域名暂未解析或当前网络/代理拦截了 ${url}。`)
      console.warn(`隧道仍保持运行：可直接复制 ${url} 到走代理的浏览器访问、稍等 10 秒刷新，或先访问本机 ${localUrl} 验证服务正常。`)
    }
  }

  const cloudflaredArgs = isNamedTunnel
    ? ['tunnel', '--protocol', tunnelProtocol, '--edge-ip-version', '4', 'run', '--token', tunnelToken]
    : ['tunnel', '--protocol', tunnelProtocol, '--edge-ip-version', '4', '--url', `http://${host}:${apiPort}`]

  const child = spawn(cloudflaredPath, cloudflaredArgs, { stdio: ['inherit', 'pipe', 'pipe'] })
  if (isNamedTunnel) startRegisterWarnTimer()

  const inspectChunk = (chunk: Buffer, output: NodeJS.WriteStream) => {
    output.write(chunk)
    if (shuttingDown || (tunnelUrl && tunnelRegistered)) return
    buffer = (buffer + chunk.toString('utf8')).slice(-4096)

    if (!tunnelUrl) {
      const match = buffer.match(tunnelUrlPattern)
      if (match) {
        tunnelUrl = match[0]
        console.log('\n============================================================')
        console.log(`公网测试地址：${tunnelUrl}`)
        console.log(`本机直连验证：${localUrl}`)
        console.log(`请将公网链接与 ${invitesFile} 中的邀请码一并发给朋友。`)
        console.log('正在等待 Cloudflare 隧道注册与公网域名生效，就绪后将自动打开浏览器...')
        console.log('============================================================\n')
        startRegisterWarnTimer()
      }
    }

    if (!tunnelRegistered && tunnelRegisteredPattern.test(buffer)) {
      tunnelRegistered = true
      if (registerWarnTimer) {
        clearTimeout(registerWarnTimer)
        registerWarnTimer = null
      }
      console.log('\nCloudflare 隧道连接已注册，正在探测公网域名解析与连通性...')
    }

    if (tunnelUrl && tunnelRegistered && !probeStarted) {
      void probeAndOpen(tunnelUrl)
    }
  }

  child.stdout?.on('data', chunk => inspectChunk(chunk as Buffer, process.stdout))
  child.stderr?.on('data', chunk => inspectChunk(chunk as Buffer, process.stderr))

  const handleShutdown = () => {
    if (shuttingDown) return
    shuttingDown = true
    cleanupTimersAndProbe()
    console.log('\n正在关闭 Cloudflare 隧道与织界公网测试服务...')
    if (!child.killed) child.kill()
    void closeAppOnce()
  }

  process.once('SIGINT', handleShutdown)
  process.once('SIGTERM', handleShutdown)

  await new Promise<void>(resolve => {
    child.once('error', async error => {
      shuttingDown = true
      cleanupTimersAndProbe()
      console.error('无法启动 cloudflared：', error.message)
      await closeAppOnce()
      process.exitCode = 1
      resolve()
    })
    child.once('exit', async (code, signal) => {
      const wasShuttingDown = shuttingDown
      shuttingDown = true
      cleanupTimersAndProbe()
      await closeAppOnce()
      if (!wasShuttingDown && (code !== 0 || signal !== null)) {
        console.error(`\nCloudflare 临时隧道异常退出（退出码：${code ?? '无'}，信号：${signal ?? '无'}）。请检查网络连接或代理设置后重试。`)
        process.exitCode = typeof code === 'number' && code !== 0 ? code : 1
      }
      resolve()
    })
  })
}

await main()
