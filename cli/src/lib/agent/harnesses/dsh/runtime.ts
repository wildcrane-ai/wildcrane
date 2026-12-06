import fs from 'node:fs'
import path from 'node:path'

import { compareVersions } from '../../locate'
import { shimTarget } from '../../spawnable'

export function dshScriptDir(file: string): string | undefined {
  try {
    const shim = /\.cmd$/i.test(file) ? shimTarget(fs.readFileSync(file, 'utf8'), file) : undefined
    return path.dirname(fs.realpathSync(shim?.script ?? file))
  } catch {}
}

export function dshPathEntries(name: string, env: NodeJS.ProcessEnv, cwd: string): string[] {
  const names = process.platform === 'win32' && !path.extname(name) ? ['.exe', '.cmd'].map(ext => name + ext) : [name]
  return /[/\\]/.test(name) ? names.map(file => path.resolve(cwd, file)) : (env.PATH ?? '')
    .split(path.delimiter).filter(Boolean).flatMap(dir => names.map(file => path.resolve(cwd, dir, file)))
}

export function dshBridgeRuntime(binary: string, env: NodeJS.ProcessEnv, cwd: string) {
  const file = dshPathEntries(binary, env, cwd).find(candidate => fs.existsSync(candidate))
  let dir = file && dshScriptDir(file)
  while (dir) {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
      if (manifest.name !== '@openma/deepseek-harness-acp') break
      const standalone = typeof manifest.version === 'string' && (compareVersions(manifest.version, '0.4.43') ?? -1) >= 0
      const bundled = !standalone && (process.platform === 'win32' ? ['.cmd', '.exe'] : [''])
        .some(ext => fs.existsSync(path.join(dir!, 'node_modules', '.bin', 'dsh' + ext)))
      return { standalone, home: bundled ? dir : undefined }
    } catch {}
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return { standalone: false, home: undefined }
}

export function dshFound(binary: string, onPath: (name: string) => boolean, version?: string | null): boolean {
  const runtime = dshBridgeRuntime(binary, process.env, process.cwd())
  return runtime.standalone || !!runtime.home || !!process.env.DSH_PATH && fs.existsSync(process.env.DSH_PATH)
    || !!version && (compareVersions(version, '0.4.43') ?? -1) >= 0 || onPath('dsh')
}
