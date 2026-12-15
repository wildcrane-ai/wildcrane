import { spawnSync } from 'node:child_process'

/** Query only the recorded connection process, never its descendants or host environment. */
export function connectionIdentity(pid: number): string | undefined {
  const result = process.platform === 'win32'
    ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}").CreationDate.ToUniversalTime().ToString('o')`], { encoding: 'utf8', timeout: 2000, windowsHide: true })
    : spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 2000, env: { ...process.env, LC_ALL: 'C' } })
  return result.status === 0 ? result.stdout.trim() || undefined : undefined
}
