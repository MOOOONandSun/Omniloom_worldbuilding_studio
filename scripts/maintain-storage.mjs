const args = process.argv.slice(2)
if (!args.length || (args.length === 1 && ['--help', '-h'].includes(args[0]))) {
  console.log([
    '织界本机数据库停服整理',
    '请先保存草稿，核实已有独立备份可恢复，再完全关闭织界和其他数据库连接。',
    'node scripts/maintain-storage.mjs --check          检查库和磁盘，生成当前状态的确认码',
    'node scripts/maintain-storage.mjs --apply <确认码>  创建并核验安全备份，再独占整理',
    '默认使用本机库。OMNILOOM_DB_PATH 仅接受本机 omniloom.sqlite 的绝对路径。',
    '整理不保证缩小文件。若发生中断，请保留数据库、日志、备份和维护标记，等待人工核验。',
  ].join('\n'))
} else if ((args.length === 1 && args[0] === '--check') ||
  (args.length === 2 && args[0] === '--apply' && /^[a-f0-9]{64}$/.test(args[1]))) {
  try {
    if (process.env.OMNILOOM_PUBLIC_MODE?.trim() || process.env.OMNILOOM_SPACES_DIR?.trim()) {
      throw new Error('仅允许在本机模式停服后整理，不支持公网或邀请空间。')
    }
    const { dirname } = await import('node:path')
    const { maintenancePath } = await import('../dist/server/storage/maintenance-lock.js')
    const { defaultDatabasePath } = await import('../dist/server/storage/index.js')
    const database = maintenancePath(process.env.OMNILOOM_DB_PATH ?? defaultDatabasePath)
    // Keep SQLite's temporary files on the database volume for this CLI process only.
    const directory = dirname(database)
    for (const key of ['TMP', 'TEMP', 'TMPDIR', 'SQLITE_TMPDIR']) process.env[key] = directory
    const { maintainStorage } = await import('../dist/server/storage/maintenance.js')
    console.log(JSON.stringify(maintainStorage(args[1])))
  } catch (error) {
    console.error(error?.code === 'ERR_MODULE_NOT_FOUND'
      ? '缺少服务端构建文件，请先编译当前版本后端。'
      : error instanceof Error ? error.message : '整理未完成，请先人工核验。')
    process.exitCode = 1
  }
} else {
  console.error('参数无效。请使用 --check 或 --apply <确认码>，使用 --help 查看说明。')
  process.exitCode = 1
}
