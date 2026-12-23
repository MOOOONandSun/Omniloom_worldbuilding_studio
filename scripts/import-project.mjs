import { lstat, realpath } from 'node:fs/promises'
import { openAsBlob } from 'node:fs'
import { request } from 'node:http'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'

const usage = '用法：node scripts/import-project.mjs [--check] "本机单世界 JSON 文件路径"\n加 --check 只演练校验，不导入。省略该选项会正式导入。\n请先启动织界本机服务。默认端口 4310，可通过 OMNILOOM_PORT 指定。'
const checkOnly = process.argv[2] === '--check'
const previewPath = '/api/projects/import/preview'
const generationHeader = 'x-omniloom-generation'
const maxBytes = 128 * 1024 * 1024
const defaultData = fileURLToPath(new URL('../data/', import.meta.url))

function isWithin(parent, child) {
  const location = relative(parent, child)
  return location === '' || (!isAbsolute(location) && location !== '..' && !location.startsWith('..' + sep))
}

async function loadFile(argument) {
  const path = resolve(argument)
  if (isWithin(defaultData, path)) throw Error('请选择保存在项目数据目录之外的单世界 JSON 文件。')
  const info = await lstat(path)
  if (!info.isFile()) throw Error('请选择普通 JSON 文件，不能使用目录或符号链接。')
  const canonical = await realpath(path)
  if (isWithin(defaultData, canonical)) throw Error('请选择保存在项目数据目录之外的单世界 JSON 文件。')
  if (info.size > maxBytes) throw Error('文件超过 128 MiB，请使用整库备份恢复。')
  const blob = await openAsBlob(canonical, { type: 'application/json' })
  if (blob.size !== info.size) throw Error('文件已变化，请核对文件后重新运行。')
  return new File([blob], basename(canonical), { type: 'application/json' })
}

// Connect directly to loopback without using a proxy or following redirects.
function localRequest(port, path, { file, generation, discard = false } = {}) {
  return new Promise((resolveRequest, reject) => {
    const headers = file ? {
      'content-type': 'application/json',
      'content-length': file.size,
      'x-omniloom-write': '1',
      [generationHeader]: generation,
    } : {}
    const req = request({ hostname: '127.0.0.1', port, path, agent: false,
      method: file ? 'POST' : 'GET', headers }, async res => {
      try {
        if (path === previewPath && [404, 405].includes(res.statusCode)) {
          res.resume()
          throw Error('本机服务不支持导入演练，请升级织界后重试。')
        }
        if (res.statusCode >= 300 && res.statusCode < 400) {
          res.resume()
          throw Error('服务返回跳转，已停止请求。请检查本机织界端口。')
        }
        const success = res.statusCode >= 200 && res.statusCode < 300
        let data = null
        if (discard && success) {
          for await (const _chunk of res) { /* Only the generation header is needed. */ }
        } else {
          const chunks = []
          let bytes = 0
          for await (const chunk of res) {
            bytes += chunk.length
            if (bytes > 1024 * 1024) throw Error('服务响应异常，请检查是否连接织界。')
            chunks.push(chunk)
          }
          try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
          catch { throw Error('服务未返回有效 JSON，请检查是否连接织界。') }
        }
        if (!success) throw Error(typeof data?.message === 'string' ? data.message : '服务拒绝请求，请检查织界状态。')
        resolveRequest({ status: res.statusCode, headers: res.headers, data })
      } catch (error) {
        req.destroy()
        reject(error)
      }
    })
    req.on('error', reject)
    req.setTimeout(600_000, () => req.destroy(Error(checkOnly ? '演练响应超时。' : '服务响应超时。请先在织界核对导入结果，再决定是否重试。')))
    if (file) {
      const stream = Readable.fromWeb(file.stream())
      stream.on('error', error => req.destroy(error))
      req.on('close', () => stream.destroy())
      stream.pipe(req)
    } else req.end()
  })
}

async function main() {
  const args = process.argv.slice(2)
  if (args.length === 0 || (args.length === 1 && ['--help', '-h'].includes(args[0]))) {
    console.log(usage)
    return
  }
  if (checkOnly) args.shift()
  if (args.length !== 1 || args[0].startsWith('-')) throw Error(usage)
  const file = await loadFile(args[0])
  const rawPort = process.env.OMNILOOM_PORT ?? '4310'
  const port = Number(rawPort)
  if (!/^\d{1,5}$/.test(rawPort) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw Error('OMNILOOM_PORT 必须为 1 至 65535 的本机端口。')
  }
  const health = (await localRequest(port, '/api/health')).data
  if (health?.service !== 'omniloom' || health.status !== 'ok') throw Error('该端口未提供正常的织界服务。')
  const session = (await localRequest(port, '/api/session')).data
  if (session?.publicMode !== false || session.authenticated !== true) throw Error('导入仅适用于织界本机模式，请退出公网测试模式。')
  const projects = await localRequest(port, '/api/projects', { discard: true })
  const generation = projects.headers[generationHeader]
  if (typeof generation !== 'string' || !generation) throw Error('缺少数据库代次，请启动支持单世界导入的本机服务。')
  const result = await localRequest(port, checkOnly ? previewPath : '/api/projects/import', { file, generation })
  if (checkOnly) {
    const { name, version, sourceSchemaVersion, schemaVersion, counts } = result.data ?? {}
    if (result.status !== 200 || typeof name !== 'string' ||
        ![version, sourceSchemaVersion, schemaVersion].every(Number.isSafeInteger) ||
        counts?.worlds !== 1 || !Object.values(counts).every(n => Number.isSafeInteger(n) && n >= 0)) {
      throw Error('无法确认演练结果，请检查本机服务版本。')
    }
    const rows = Object.values(counts).reduce((sum, n) => sum + n, 0)
    console.log('演练通过，未导入。世界观 ' + JSON.stringify(name) + '，JSON v' + version +
      '，数据库版本 ' + sourceSchemaVersion + ' → ' + schemaVersion + '，共 ' + rows + ' 条业务记录。')
    return
  }
  if (result.status !== 201 || typeof result.data?.projectId !== 'string') {
    throw Error('导入结果无法确认，请在项目列表核对后再继续。')
  }
  const count = Object.values(result.data.counts ?? {}).reduce((sum, n) => sum + (typeof n === 'number' ? n : 0), 0)
  console.log('导入成功。项目编号 ' + result.data.projectId + '，记录共 ' + count + ' 条。请刷新织界项目总览。')
}

main().catch(error => {
  const message = {
    ECONNREFUSED: '无法连接本机服务，请先启动织界并检查端口。',
    ENOENT: '找不到指定文件，请核对本机文件路径。',
    EACCES: '无法读取指定文件，请检查文件权限。',
  }[error?.code] ?? (error instanceof Error ? error.message : '操作失败，请检查本机服务和文件。')
  console.error((checkOnly ? '演练失败，未导入。' : '导入失败。') + message)
  process.exitCode = 1
})
