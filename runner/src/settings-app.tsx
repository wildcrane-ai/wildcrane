// The local settings page, bundled for the browser by scripts/settings-client.mjs and served as
// /settings-client.js. Its controls are the web app's shadcn components.
import { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { FiAlertTriangle, FiCheck, FiChevronDown, FiCopy, FiExternalLink, FiFolder, FiInfo, FiLock, FiMonitor, FiMoreHorizontal, FiRefreshCw, FiTrash2 } from 'react-icons/fi'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogTitle, AlertDialogTrigger } from './ui/alert-dialog'
import { Button, buttonVariants } from './ui/button'
import { CopyButton, CopyFeedback, useCopyText } from './ui/copy'
import { Dialog, DialogClose, DialogContent, DialogFooter, DialogTitle } from './ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from './ui/dropdown-menu'
import { Input } from './ui/input'
import { Label } from './ui/label'
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectSeparator, SelectTrigger, SelectValue } from './ui/select'
import { Switch } from './ui/switch'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './ui/tooltip'
import { cn } from './ui/utils'
import { BRAND, MARKS } from './settings-marks'
import css from './settings.css'
import installAgentEn from './prompts/install-agent.en.md'
import installAgentZh from './prompts/install-agent.zh.md'

const words = {
  zh: {
    updates: '版本更新', alpha: '接受 Alpha 版本更新', hint: 'Alpha 版本风险较高，不建议日常使用。', saving: '保存中…', saved: '已保存', saveFailed: '未能保存，更改未生效。',
    orcaTitle: 'Orca 活终端', orcaLabel: 'Orca 在线时将规划与执行派发到活终端', orcaHint: '命中当前项目目录的规划、执行与打回返工将委托给 Orca 活终端与独立 Worktree；离线或关闭时自动回退内置 Runner。',
    title: '本机设置', projects: '项目目录', add: '添加项目', new: '＋ 新建项目…', open: '打开', more: '更多操作', copyUrl: '复制云端链接', changeFolder: '更改本地目录', tools: 'AI 工具', recheck: '重新检测', out: '退出登录', connected: '已连接', offline: '云端暂时不可用，请重试。', empty: '还没有项目目录', remove: '解除绑定', removeAsk: '解除后，该项目的新任务将不再使用此文件夹。项目、任务和源文件保留。', cancel: '取消', confirm: '确认解除',
    target: '空间 / 项目', chooseTarget: '选择空间或项目', name: '项目名称', folder: '项目文件夹', noFolder: '尚未选择文件夹', folderHint: '绑定仅指定任务目录，不限制 AI 工具访问其他文件。', choose: '选择文件夹', current: '使用当前会话文件夹', change: '更换', create: '创建项目', bind: '绑定文件夹', clearAndCreate: '清空 .akb 并创建', clearAndBind: '清空 .akb 并绑定',
    originalBadge: '原项目', originalWorkspace: '原工作空间', noAccess: '无权限', occupiedHint: '请联系管理员邀请你加入，或点上方下拉框切到你的空间。',
    switchWorkspaceGroup: '切换到我的空间（提交时清空 .akb）', switchProjectGroup: '绑定其他已有项目（提交时清空 .akb）', workspaceGroup: '在以下空间新建项目', projectGroup: '绑定已有项目',
    resetWarnTitle: '与目录原项目不同，请谨慎操作', resetWarnClean: '提交后将断开原项目并清空此目录的 .akb（不影响你的项目文件）。', resetWarnDirty: '提交后将断开原项目并清空此目录的 .akb（不影响你的项目文件）。检测到未合并改动或未同步记录，清空后无法恢复。', resetConfirmLabel: '确认断开原项目并永久清空 .akb 中的未完成数据',
    resetBusyTitle: '有任务正在此目录运行，无法清空 .akb', resetBusyDetail: '请等待当前任务完成后再切换空间或项目，或取消操作。',
    signIn: '登录 WildCrane', signing: '等待浏览器完成登录…', signFailed: '登录未完成，请重试。', outTitle: '退出账号？', outAsk: '退出后，这台运行电脑上的任务将停止。', closed: '设置已断开', reopen: '请从 Claude Code、ZCode、Codex、Cursor、Orca、Kimi Code、OpenCode、Grok Build、Antigravity CLI、dsh 或终端重新打开 WildCrane 设置。', ready: '可用', notInstalled: '未安装', signedOut: '未登录', copyPrompt: '复制安装提示词', copied: '已复制到剪贴板', detecting: '检测中…', retry: '重试', noComputer: '未连接', copy: '复制位置', close: '关闭',
    errors: { missing: '文件夹不存在，请重新选择。', home: '不能选择主目录或包含主目录的文件夹。', disk: '不能选择整盘。', system: '不能选择系统目录。', folder_taken: '该文件夹已绑定其他项目，请更换。', folder_occupied: '该文件夹已被其他项目占用，请确认目标空间后重试。', dirty_confirmation_required: '目录存在未合并改动或未同步记录，请先勾选确认。', picker_unavailable: '无法打开系统文件夹选择窗口。可重试或使用当前会话文件夹。', busy: '任务、未同步内容或暂停交付正在占用目录，请稍后重试。', authorization_write: '本机授权保存失败，请重试。', authorization_busy: '其他会话正在保存授权，请重试。', not_found: '项目不可访问，请重新打开设置。', forbidden: '你没有此空间的创建权限。', offline: '云端暂时不可用，请重试。', signed_out: '账号已退出，请重新登录。', stopping: '任务仍在停止，请稍后重试。', failed: '操作失败，请重试。' } as Record<string, string>,
  },
  en: {
    updates: 'Updates', alpha: 'Receive Alpha updates', hint: 'Alpha versions carry higher risk. Not recommended for everyday use.', saving: 'Saving…', saved: 'Saved', saveFailed: 'Could not save. Your setting has not changed.',
    orcaTitle: 'Orca live terminals', orcaLabel: 'Dispatch planning and builds to Orca when online', orcaHint: 'Planning, implementation, and rework for matching projects run in Orca live terminals and worktrees; offline or off falls back to the built-in Runner.',
    title: 'Local settings', projects: 'Project folders', add: 'Add project', new: '+ New project…', open: 'Open', more: 'More actions', copyUrl: 'Copy cloud link', changeFolder: 'Change folder', tools: 'AI tools', recheck: 'Check again', out: 'Sign out', connected: 'Connected', offline: 'Cloud unavailable. Try again.', empty: 'No project folders yet', remove: 'Unbind', removeAsk: 'New tasks will stop using this folder. The project, tasks and source files stay.', cancel: 'Cancel', confirm: 'Unbind folder',
    target: 'Workspace / Project', chooseTarget: 'Choose workspace or project', name: 'Project name', folder: 'Project folder', noFolder: 'No folder selected', folderHint: 'Binding selects a task folder; it does not restrict AI tools from accessing other files.', choose: 'Choose folder', current: 'Use current session folder', change: 'Change', create: 'Create project', bind: 'Bind folder', clearAndCreate: 'Clear .akb & create', clearAndBind: 'Clear .akb & bind',
    originalBadge: 'Original', originalWorkspace: 'Original workspace', noAccess: 'No access', occupiedHint: 'Ask the admin to invite you, or pick your workspace above.',
    switchWorkspaceGroup: 'Switch to your workspace (clears .akb)', switchProjectGroup: 'Bind another project (clears .akb)', workspaceGroup: 'Create project in workspace', projectGroup: 'Bind existing project',
    resetWarnTitle: 'Different from the original project — proceed with care', resetWarnClean: 'Submitting disconnects the original project and clears .akb (your files stay safe).', resetWarnDirty: 'Submitting disconnects the original project and clears .akb (your files stay safe). Unmerged changes or unsynced records found and cannot be recovered.', resetConfirmLabel: 'Confirm disconnecting and permanently clearing unfinished .akb data',
    resetBusyTitle: 'A task is running in this folder — cannot clear .akb', resetBusyDetail: 'Wait for the running task to finish before switching workspaces or projects, or cancel.',
    signIn: 'Sign in to WildCrane', signing: 'Waiting for browser sign-in…', signFailed: 'Sign-in did not finish. Try again.', outTitle: 'Sign out?', outAsk: 'Tasks on this computer will stop.', closed: 'Settings disconnected', reopen: 'Reopen WildCrane settings from Claude Code, ZCode, Codex, Cursor, Orca, Kimi Code, OpenCode, Grok Build, Antigravity CLI, dsh or the terminal.', ready: 'Ready', notInstalled: 'Not installed', signedOut: 'Signed out', copyPrompt: 'Copy install prompt', copied: 'Copied to clipboard', detecting: 'Checking…', retry: 'Try again', noComputer: 'Disconnected', copy: 'Copy path', close: 'Close',
    errors: { missing: 'Folder not found. Choose again.', home: 'Choose a folder outside your home directory root.', disk: 'A whole disk cannot be a project.', system: 'Choose a folder outside system directories.', folder_taken: 'This folder belongs to another project. Choose another.', folder_occupied: 'This folder belongs to another project. Confirm your target workspace and try again.', dirty_confirmation_required: 'Unmerged changes or unsynced records found. Check the confirmation box first.', picker_unavailable: 'The system folder picker is unavailable. Try again or use the current session folder.', busy: 'A task, unsent work or paused delivery holds this folder. Try again later.', authorization_write: 'Could not save local permission. Try again.', authorization_busy: 'Another session is saving permissions. Try again.', not_found: 'Project unavailable. Reopen settings.', forbidden: 'You cannot create projects in this workspace.', offline: 'Cloud unavailable. Try again.', signed_out: 'Signed out. Sign in again.', stopping: 'Tasks are still stopping. Try again shortly.', failed: 'Something went wrong. Try again.' } as Record<string, string>,
  },
}
type Lang = keyof typeof words
type Words = (typeof words)[Lang]

const runnerErrors: Record<Lang, Record<string, string>> = {
  zh: {
    daily_write_budget_reached: '当前账号已达到每日写入上限，将自动重试。',
    runner_elsewhere: 'Runner 已连接到另一台电脑。',
    runner_outdated: '需要更新 Runner。',
    unreachable: '无法访问 WildCrane 云端。',
    service_unavailable: 'WildCrane 云端暂时不可用。',
    unauthenticated: '云端无法验证登录状态。',
    stopped: 'Runner 尚未连接或已停止。',
    refused: '云端拒绝了 Runner 连接。',
  },
  en: {
    daily_write_budget_reached: 'This account reached its daily write limit. The Runner will retry.',
    runner_elsewhere: 'The Runner is connected on another computer.',
    runner_outdated: 'Update the Runner to connect.',
    unreachable: 'WildCrane Cloud could not be reached.',
    service_unavailable: 'WildCrane Cloud is temporarily unavailable.',
    unauthenticated: 'Cloud could not verify your sign-in.',
    stopped: 'The Runner has yet to connect or has stopped.',
    refused: 'Cloud refused the Runner connection.',
  },
}

interface Project { project: string; name: string; path?: string; managed?: boolean; general?: boolean; workspace?: string; workspace_name?: string; url?: string; missing?: boolean }
type OccupiedInfo =
  | { access: 'granted'; project: string; name: string; workspace: string; workspace_name: string; dirty: boolean; busy: boolean }
  | { access: 'none'; dirty: boolean; busy: boolean }
interface PickedFolder { name: string; path: string; occupied: OccupiedInfo | null }
interface State {
  machine?: string; signedIn?: boolean; signing?: { failed: string | null; url: string | null }
  account?: { id?: string; name?: string; email?: string }; connected?: boolean; connectionError?: string; error?: string
  projects?: Project[]; elsewhere?: Project[]; workspaces?: { id: string; name: string; role?: string | null; scope?: 'workspace' | 'project' }[]
  context?: { project?: string; path?: string }; acceptAlphaUpdates?: boolean; orcaDispatch?: 'auto' | 'off'
}
interface Tool { name: string; label: string; state: string; version?: string | null }

const ABOUT: Record<string, Record<Lang, string>> = { dsh: { zh: '（DeepSeek 的编程 Agent）', en: " (DeepSeek's coding agent)" } }
/** What an AI tool on this computer is asked to do: which agent, and the check that proves it. */
function installPrompt(lang: Lang, tool: Tool, akb: string): string {
  const check = `${/\s/.test(akb) ? `"${akb}"` : akb} agent check ${tool.name}`
  const about = ABOUT[tool.name]?.[lang] ?? ''
  const template = lang === 'zh' ? installAgentZh : installAgentEn
  return template.trim()
    .replaceAll('{{tool}}', () => tool.label + about)
    .replaceAll('{{check}}', () => check)
}
/** After a prompt is copied, its agent is checked this often, for this long. */
const WAIT_EVERY_MS = 5_000
const WAIT_FOR_MS = 15 * 60_000
type Result = Record<string, any> & { error?: string }

let csrf = ''
let onExpired = () => {}
/** The Runner version serving this page; a newer one took over when it changes. */
let version: string | null = null
async function api(action: string, body: Record<string, unknown> = {}): Promise<Result> {
  const response = await fetch('/api/' + action, { method: 'POST', headers: { 'content-type': 'application/json', 'x-settings-csrf': csrf }, body: JSON.stringify(body) })
  const served = response.headers.get('x-settings-version')
  if (version && served && served !== version) { location.reload(); throw Error('reloading') }
  version ??= served
  if (response.status === 403) { onExpired(); throw Error('expired') }
  return response.json()
}

const SECTION = 'rounded-[12px] border border-nb-ink/12 bg-nb-paper'
const H2 = 'text-[14px] font-[700]'
const ERROR = 'whitespace-pre-line text-[12px] text-nb-accent-deep'
const byWorkspace = (list: Project[] = []) => {
  const groups = new Map<string, Project[]>()
  for (const p of list) groups.set(p.workspace_name ?? '', [...(groups.get(p.workspace_name ?? '') ?? []), p])
  return groups
}

function App() {
  const [lang, setLang] = useState<Lang>(navigator.language.startsWith('zh') ? 'zh' : 'en')
  const t = words[lang]
  const message = (code?: string) => t.errors[code ?? ''] ?? t.errors.failed
  const [state, setState] = useState<State>({})
  const [tools, setTools] = useState<Tool[] | null>(null)
  const [akb, setAkb] = useState('akb')
  const waits = useRef(new Map<string, ReturnType<typeof setInterval>>())
  const [disconnected, setDisconnected] = useState(false)
  const [pageError, setPageError] = useState('')
  const [updateStatus, setUpdateStatus] = useState('')
  const [updateWanted, setUpdateWanted] = useState(false)
  const [orcaStatus, setOrcaStatus] = useState('')
  const [orcaWanted, setOrcaWanted] = useState<'auto' | 'off'>('auto')
  const [dialog, setDialog] = useState<{ project: Project | null } | null>(null)
  const [open, setOpen] = useState(0)
  const stateRef = useRef(state)
  stateRef.current = state
  const live = useRef({ refreshing: false, disconnected: false, saving: false, open: 0, dialog: false, tools: null as Tool[] | null, failures: 0 })
  live.current = { ...live.current, disconnected, saving: updateStatus === 'saving' || orcaStatus === 'saving', open, dialog: !!dialog, tools }
  onExpired = () => setDisconnected(true)
  const opened = (value: boolean) => setOpen((n) => n + (value ? 1 : -1))

  const checkTools = useCallback(async (retry = false) => {
    setTools(null)
    try {
      const found = await api('connections', { retry })
      if (found.error) setPageError(message(found.error))
      else { setTools(found.connections); if (found.akb) setAkb(found.akb) }
    } catch { setPageError(t.offline) }
  }, [t])

  const refresh = useCallback(async (retry = false) => {
    const now = live.current
    if (now.refreshing || now.disconnected || now.saving) return
    now.refreshing = true
    try {
      const next = (await api('state', { retry })) as State
      const prev = stateRef.current
      let tools = live.current.tools
      if (next.error && next.account?.id === prev.account?.id) stateRef.current = { ...prev, ...next }
      else {
        if (next.account?.id !== prev.account?.id) { tools = null; setTools(null) }
        stateRef.current = next
      }
      setState(stateRef.current)
      live.current.failures = 0
      if (stateRef.current.signedIn && !tools) void checkTools()
    } catch (e) {
      // A newer Runner takes the page over in a moment: ride that out, not a page that went away.
      if (e instanceof TypeError && ++live.current.failures < 5) return
      if (!(e instanceof Error && e.message === 'reloading')) setDisconnected(true)
    } finally { live.current.refreshing = false }
  }, [checkTools])

  useEffect(() => {
    void (async () => {
      const ticket = location.hash.slice(1)
      history.replaceState(null, '', '/')
      try {
        if (!ticket) {
          csrf = sessionStorage.getItem('wc_settings_csrf') || ''
          if (!csrf) throw Error('expired')
          return await refresh()
        }
        const response = await fetch('/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket }) })
        const session = await response.json()
        if (!response.ok) throw Error('expired')
        csrf = session.csrf
        sessionStorage.setItem('wc_settings_csrf', csrf)
        await refresh()
        const context = stateRef.current.context?.project
        const project = (stateRef.current.elsewhere ?? []).find((p) => p.project === context)
          ?? (stateRef.current.projects ?? []).find((p) => p.project === context && !p.general)
        if (project) setDialog({ project })
      } catch { setDisconnected(true) }
    })()
    // Refresh pauses while a menu, popover or dialog is open so it never redraws one away.
    const timer = setInterval(() => {
      const now = live.current
      const signing = stateRef.current.signing
      if ((document.visibilityState === 'visible' || (signing && !signing.failed)) && !now.open && !now.dialog && !busy.current) void refresh()
    }, 3000)
    const visible = () => document.visibilityState === 'visible' && void refresh()
    document.addEventListener('visibilitychange', visible)
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', visible) }
  }, [])

  useEffect(() => { document.documentElement.lang = lang }, [lang])
  useEffect(() => () => { for (const timer of waits.current.values()) clearInterval(timer) }, [])

  /** Check the agent after its install prompt was copied. */
  function promptCopied(tool: Tool) {
    if (waits.current.has(tool.name)) return
    const until = Date.now() + WAIT_FOR_MS
    const timer = setInterval(async () => {
      if (Date.now() > until) { clearInterval(timer); waits.current.delete(tool.name); return }
      try {
        const found = await api('connections', { name: tool.name })
        const now = (found.connections as Tool[] | undefined)?.[0]
        if (!now || now.state === 'notInstalled') return
        clearInterval(timer)
        waits.current.delete(tool.name)
        setTools((list) => list?.map((one) => (one.name === now.name ? now : one)) ?? list)
      } catch {}
    }, WAIT_EVERY_MS)
    waits.current.set(tool.name, timer)
  }

  async function saveUpdates(value: boolean) {
    if (updateStatus === 'saving') return
    setUpdateWanted(value)
    setUpdateStatus('saving')
    try {
      const result = await api('updates', { acceptAlphaUpdates: value })
      if (typeof result.acceptAlphaUpdates === 'boolean') setState((s) => (stateRef.current = { ...s, acceptAlphaUpdates: result.acceptAlphaUpdates }))
      setUpdateStatus(result.error ? 'failed' : 'saved')
    } catch { setUpdateStatus('failed') }
  }

  async function saveOrca(value: 'auto' | 'off') {
    if (orcaStatus === 'saving') return
    setOrcaWanted(value)
    setOrcaStatus('saving')
    try {
      const result = await api('orcaDispatch', { orcaDispatch: value })
      if (result.orcaDispatch === 'auto' || result.orcaDispatch === 'off') {
        setState((s) => (stateRef.current = { ...s, orcaDispatch: result.orcaDispatch }))
      }
      setOrcaStatus(result.error ? 'failed' : 'saved')
    } catch { setOrcaStatus('failed') }
  }

  const header = (
    <header className="flex h-14 items-center justify-between border-b border-nb-ink/10 bg-nb-paper px-8 max-sm:px-4">
      <div className="flex items-center gap-1.5" dangerouslySetInnerHTML={{ __html: BRAND }} />
      <Select value={lang} onValueChange={(v) => setLang(v as Lang)} onOpenChange={opened}>
        <SelectTrigger aria-label="语言 / Language" className="h-7 w-auto border-0 px-2 font-[600] hover:bg-nb-ink/[0.06]">
          <SelectValue />
        </SelectTrigger>
        <SelectContent align="end">
          <SelectItem value="zh">简体中文</SelectItem>
          <SelectItem value="en">English</SelectItem>
        </SelectContent>
      </Select>
    </header>
  )
  const page = (body: React.ReactNode) => (
    <div className="min-h-screen bg-nb-cream font-sans text-[13px] leading-normal text-nb-ink">
      {header}
      <main className="mx-auto max-w-[800px] px-8 pb-12 pt-10 max-sm:px-5 max-sm:pt-7">{body}</main>
    </div>
  )
  if (disconnected) return page(<><h1 className="text-[22px] font-[800] tracking-[-0.02em]">{t.closed}</h1><p className="mt-1 text-nb-ink-soft">{t.reopen}</p></>)

  const title = (
    <div className="mb-7 flex items-baseline gap-3">
      <h1 className="text-[22px] font-[800] tracking-[-0.02em]">{t.title}</h1>
      <span className="text-[12.5px] text-nb-ink-soft">{state.machine ?? ''}</span>
    </div>
  )

  const orcaSection = (
    <section className="mt-8">
      <h2 className={cn(H2, 'mb-3')}>{t.orcaTitle}</h2>
      <div className={cn(SECTION, 'flex items-start gap-3 p-4')}>
        <Switch
          id="orca-dispatch"
          className="mt-0.5"
          aria-describedby="orca-hint"
          checked={(orcaStatus === 'saving' ? orcaWanted : (state.orcaDispatch ?? 'auto')) === 'auto'}
          disabled={orcaStatus === 'saving'}
          onCheckedChange={(v) => void saveOrca(v ? 'auto' : 'off')}
        />
        <div>
          <Label htmlFor="orca-dispatch" className="cursor-pointer text-[13px]">{t.orcaLabel}</Label>
          <p id="orca-hint" className="mt-0.5 text-[12px] text-nb-ink-soft">{t.orcaHint}</p>
          {orcaStatus && (
            <p role={orcaStatus === 'failed' ? 'alert' : 'status'} className={cn('mt-2 text-[12px]', orcaStatus === 'failed' ? 'text-nb-accent-deep' : 'text-nb-ink-soft')}>
              {orcaStatus === 'failed' ? t.saveFailed : t[orcaStatus as 'saving' | 'saved']}
              {orcaStatus === 'failed' && <Button variant="link" size="inline" className="ml-2.5 text-[12px]" onClick={() => void saveOrca(orcaWanted)}>{t.retry}</Button>}
            </p>
          )}
        </div>
      </div>
    </section>
  )

  const updates = (
    <section className="mt-8">
      <h2 className={cn(H2, 'mb-3')}>{t.updates}</h2>
      <div className={cn(SECTION, 'flex items-start gap-3 p-4')}>
        <Switch
          id="alpha"
          className="mt-0.5"
          aria-describedby="alpha-hint"
          checked={updateStatus === 'saving' ? updateWanted : state.acceptAlphaUpdates === true}
          disabled={updateStatus === 'saving'}
          onCheckedChange={(v) => void saveUpdates(v)}
        />
        <div>
          <Label htmlFor="alpha" className="cursor-pointer text-[13px]">{t.alpha}</Label>
          <p id="alpha-hint" className="mt-0.5 text-[12px] text-nb-ink-soft">{t.hint}</p>
          {updateStatus && (
            <p role={updateStatus === 'failed' ? 'alert' : 'status'} className={cn('mt-2 text-[12px]', updateStatus === 'failed' ? 'text-nb-accent-deep' : 'text-nb-ink-soft')}>
              {updateStatus === 'failed' ? t.saveFailed : t[updateStatus as 'saving' | 'saved']}
              {updateStatus === 'failed' && <Button variant="link" size="inline" className="ml-2.5 text-[12px]" onClick={() => void saveUpdates(updateWanted)}>{t.retry}</Button>}
            </p>
          )}
        </div>
      </div>
    </section>
  )

  if (!state.signedIn) {
    const signInAction = async (action: 'signIn' | 'cancelSignIn') => {
      setPageError('')
      try {
        const { signing } = await api(action)
        if (!stateRef.current.signedIn) {
          stateRef.current = { ...stateRef.current, signing }
          setState(stateRef.current)
        }
        await refresh()
      } catch { setPageError(t.offline) }
    }
    return page(<>
      {title}
      <section className="mt-8">
        {state.signing && !state.signing.failed ? <>
          <p role="status">{t.signing}</p>
          <div className="mt-2.5 flex items-center gap-3">
            {state.signing.url && <a className="underline" href={state.signing.url} rel="noreferrer" target="_blank">{t.signIn}</a>}
            <Button variant="link" size="inline" onClick={() => void signInAction('cancelSignIn')}>{t.cancel}</Button>
          </div>
        </> : <>
          {state.signing?.failed && state.signing.failed !== 'cancelled' && <p className={cn(ERROR, 'mb-3')}>{t.signFailed}</p>}
          <Button variant="accent" onClick={() => void signInAction('signIn')}>{t.signIn}</Button>
        </>}
        {pageError && <p className={cn(ERROR, 'mt-3')}>{pageError}</p>}
      </section>
      {orcaSection}

    {updates}
    </>)
  }

  const account = state.account ?? {}
  const named = account.name && account.name !== account.email
  return page(<>
    {title}
    <section className={cn(SECTION, 'p-4')}>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="truncate text-[14px] font-[700]">{named ? account.name : account.email}</span>
            {named && account.email && <span className="truncate text-[12.5px] text-nb-ink-soft">{account.email}</span>}
          </div>
          <div className="mt-1.5 flex items-center gap-1.5 text-[12px] text-nb-ink-soft">
            <span className={cn('size-1.5 rounded-full', state.connected ? 'bg-nb-mint' : 'bg-nb-ink/25')} />
            <FiMonitor size={12} /> {state.connected ? t.connected : t.noComputer}
          </div>
          {!state.connected && <p className="mt-1 text-[12px] text-nb-ink-soft" role="status">
            {runnerErrors[lang][state.connectionError ?? 'stopped'] ?? runnerErrors[lang].refused}
          </p>}
        </div>
        <SignOut t={t} state={state} message={message} onOpenChange={opened} onDone={async () => { setTools(null); await refresh() }} />
      </div>
    </section>

    {(state.error || pageError) && (
      <div className={cn(ERROR, 'mt-4 flex items-center gap-2.5')}>
        <span>{pageError || message(state.error)}</span>
        <Button variant="link" size="inline" className="text-[12px]" onClick={() => { setPageError(''); void refresh(true) }}>{t.retry}</Button>
      </div>
    )}

    <section className="mt-8">
      <div className="mb-3 flex items-center justify-between">
        <h2 className={H2}>{t.projects}</h2>
        <DropdownMenu modal={false} onOpenChange={opened}>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="sm" className="text-nb-accent-deep">{t.add} <FiChevronDown size={12} /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-[260px]">
            {[...byWorkspace(state.elsewhere)].map(([name, projects]) => (
              <div key={name} role="group">
                <DropdownMenuLabel>{name}</DropdownMenuLabel>
                {projects.map((p) => (
                  <DropdownMenuItem key={p.project} onSelect={() => setDialog({ project: p })}><span className="truncate">{p.name}</span></DropdownMenuItem>
                ))}
              </div>
            ))}
            {!!state.elsewhere?.length && <DropdownMenuSeparator />}
            <DropdownMenuItem className="text-nb-accent-deep" onSelect={() => setDialog({ project: null })}>{t.new}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {!state.projects?.length && <p className="py-4 text-nb-ink-soft">{t.empty}</p>}
      <div className="flex flex-col gap-2">
        {[...byWorkspace(state.projects).values()].flat().map((p) => (
          <ProjectRow key={p.project} p={p} t={t} lang={lang} message={message} onOpenChange={opened} onChangeFolder={(proj) => setDialog({ project: proj })} onRemoved={refresh} />
        ))}
      </div>
    </section>

    <section className="mt-8">
      <div className="mb-3 flex items-center justify-between">
        <h2 className={H2}>{t.tools}</h2>
        <Button variant="ghost" size="sm" onClick={() => void checkTools(true)}><FiRefreshCw size={12} /> {t.recheck}</Button>
      </div>
      <div className={cn(SECTION, 'px-4')}>
        {!tools && <p className="py-3 text-nb-ink-soft">{t.detecting}</p>}
        {tools?.map((tool, i) => (
          <div key={tool.name} className={cn('flex items-center gap-3 py-3', i > 0 && 'border-t border-nb-ink/10')}>
            <span className="inline-flex size-5 shrink-0 [&>svg]:size-full" dangerouslySetInnerHTML={{ __html: MARKS[tool.name] ?? '' }} />
            <span className="min-w-0 flex-1 truncate text-[13px] font-[700]">{tool.label}</span>
            {tool.version && (
              <span
                title={tool.version}
                className="min-w-0 shrink truncate whitespace-nowrap text-right text-[12px] font-[500] tabular-nums text-nb-ink-soft/75"
              >
                {tool.version}
              </span>
            )}
            {tool.state !== 'notInstalled'
              ? <span className={cn('shrink-0 whitespace-nowrap text-right text-[12px]', lang === 'en' ? 'min-w-[66px]' : 'min-w-[40px]', tool.state === 'ready' ? 'text-nb-mint-ink' : 'text-nb-ink-soft')}>{(t as Record<string, unknown>)[tool.state] as string ?? tool.state}</span>
              : <CopyButton text={installPrompt(lang, tool, akb)} scope={state?.account?.id} lang={lang} label={t.copyPrompt} showLabel className={buttonVariants({ variant: 'link', size: 'inline', className: 'shrink-0 whitespace-nowrap text-[12.5px]' })} onCopied={() => promptCopied(tool)} />}
          </div>
        ))}
      </div>
    </section>

    {orcaSection}

    {updates}

    {dialog && (
      <ProjectDialog
        key={dialog.project?.project ?? 'new'}
        project={dialog.project}
        state={state}
        t={t}
        message={message}
        onClose={() => { setDialog(null); void api('cancel').catch(() => {}) }}
        onDone={async () => { setDialog(null); void api('cancel').catch(() => {}); await refresh() }}
      />
    )}
  </>)
}

// One request at a time, as the page always allowed.
const busy = { current: false }
async function once(run: () => Promise<void>) {
  if (busy.current) return
  busy.current = true
  try { await run() } finally { busy.current = false }
}

function SignOut({ t, state, message, onOpenChange, onDone }: { t: Words; state: State; message: (c?: string) => string; onOpenChange: (open: boolean) => void; onDone: () => Promise<void> }) {
  const [open, setOpen] = useState(false)
  const [error, setError] = useState('')
  const change = (value: boolean) => { setOpen(value); setError(''); onOpenChange(value); if (!value) void api('cancel').catch(() => {}) }
  return (
    <AlertDialog open={open} onOpenChange={change}>
      <AlertDialogTrigger asChild><Button variant="ghost" size="sm">{t.out}</Button></AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogTitle>{t.outTitle}</AlertDialogTitle>
        <p className="mt-3 text-[13px]">{[state.account?.email || state.account?.name, state.machine].filter(Boolean).join(' · ')}</p>
        <AlertDialogDescription>{t.outAsk}</AlertDialogDescription>
        {error && <p className={cn(ERROR, 'mt-3')}>{error}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel>{t.cancel}</AlertDialogCancel>
          <AlertDialogAction onClick={(e) => {
            e.preventDefault()
            void once(async () => {
              try {
                const r = await api('signOut')
                if (r.error) setError(message(r.error))
                else { change(false); await onDone() }
              } catch { setError(t.offline) }
            })
          }}>{t.out}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function ProjectRow({ p, t, lang, message, onOpenChange, onChangeFolder, onRemoved }: { p: Project; t: Words; lang: Lang; message: (c?: string) => string; onOpenChange: (open: boolean) => void; onChangeFolder: (p: Project) => void; onRemoved: () => Promise<void> }) {
  const [confirmRemove, setConfirmRemove] = useState(false)
  const confirmRef = useRef(false)
  const menuRef = useRef(false)
  const [error, setError] = useState('')
  const moreRef = useRef<HTMLButtonElement>(null)
  const urlCopy = useCopyText(p.url, p.project)

  const setConfirm = (value: boolean) => {
    if (confirmRef.current === value) return
    confirmRef.current = value
    setConfirmRemove(value)
    setError('')
    onOpenChange(value)
  }
  const setMenuOpen = (value: boolean) => {
    if (menuRef.current === value) return
    menuRef.current = value
    onOpenChange(value)
  }
  useEffect(() => () => {
    if (menuRef.current) { menuRef.current = false; onOpenChange(false) }
    if (confirmRef.current) { confirmRef.current = false; onOpenChange(false) }
  }, [])

  return (
    <div className={cn(SECTION, 'flex items-center gap-3 px-4 py-3.5')}>
      <FiFolder size={16} className="shrink-0 text-nb-ink-soft" aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          {p.url ? (
            <a href={p.url} target="_blank" rel="noreferrer" title={p.url} className="truncate text-[13px] font-[700] text-nb-ink hover:underline">
              {p.name}
            </a>
          ) : (
            <span className="truncate text-[13px] font-[700]">{p.name}</span>
          )}
          {p.workspace_name && <span className="truncate text-[12.5px] text-nb-ink-soft">{p.workspace_name}</span>}
        </div>
        <div className="mt-0.5 flex min-w-0 items-center gap-1 text-[12px] text-nb-ink-soft">
          <span className="truncate" title={p.path}>{p.path}</span>
          <CopyButton text={p.path} scope={p.project} lang={lang} label={t.copy} className={cn(buttonVariants({ variant: 'ghost', size: 'icon' }), 'text-nb-ink-soft/80 hover:text-nb-ink')} />
        </div>
        {p.missing && <p className={cn(ERROR, 'mt-1')}>{message('missing')}</p>}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {p.url && (
          <a
            href={p.url}
            target="_blank"
            rel="noreferrer"
            title={p.url}
            className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-[8px] border border-nb-ink/15 bg-nb-paper px-2.5 text-[12px] font-[600] text-nb-ink transition-colors hover:border-nb-ink/30 hover:bg-nb-ink/[0.04]"
          >
            <span>{t.open}</span>
            <FiExternalLink size={11.5} className="shrink-0 text-nb-ink-soft" aria-hidden />
          </a>
        )}
        <DropdownMenu modal={false} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            <button
              ref={moreRef}
              type="button"
              aria-label={t.more}
              title={urlCopy.status === 'success' ? t.copied : t.more}
              className={cn(buttonVariants({ variant: 'ghost', size: 'icon' }), 'size-7 text-nb-ink-soft hover:text-nb-ink')}
            >
              {urlCopy.status === 'success'
                ? <FiCheck size={15} className="text-nb-mint-ink" aria-hidden />
                : <FiMoreHorizontal size={15} aria-hidden />}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {p.url && (
              <>
                <DropdownMenuItem onSelect={() => { void urlCopy.copy() }}>
                  <FiCopy size={13} className="shrink-0 text-nb-ink-soft" aria-hidden />
                  <span>{t.copyUrl}</span>
                </DropdownMenuItem>
                {!p.general && <DropdownMenuSeparator />}
              </>
            )}
            {!p.general && (
              <>
                <DropdownMenuItem onSelect={() => onChangeFolder(p)}>
                  <FiFolder size={13} className="shrink-0 text-nb-ink-soft" aria-hidden />
                  <span>{t.changeFolder}</span>
                </DropdownMenuItem>
                <DropdownMenuItem className="text-nb-accent-deep" onSelect={() => setConfirm(true)}>
                  <FiTrash2 size={13} className="shrink-0" aria-hidden />
                  <span>{t.remove}</span>
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <CopyFeedback status={urlCopy.status} anchor={moreRef} lang={lang} />
      <AlertDialog open={confirmRemove} onOpenChange={setConfirm}>
        <AlertDialogContent>
          <AlertDialogTitle>{t.remove}</AlertDialogTitle>
          <p className="mt-3 text-[13px]">{[p.name, p.workspace_name].filter(Boolean).join(' · ')}</p>
          <AlertDialogDescription>{t.removeAsk}</AlertDialogDescription>
          {error && <p className={cn(ERROR, 'mt-3')}>{error}</p>}
          <AlertDialogFooter>
            <AlertDialogCancel>{t.cancel}</AlertDialogCancel>
            <AlertDialogAction onClick={(e) => {
              e.preventDefault()
              void once(async () => {
                try {
                  const result = await api('remove', { project: p.project })
                  if (result.error) setError(message(result.error))
                  else { setConfirm(false); await onRemoved() }
                } catch { setError(t.offline) }
              })
            }}>{t.confirm}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

const OCCUPIED_NONE = '__occupied_none__'
const projectLabel = (p: { name: string; workspace_name?: string }) => (p.workspace_name ? `${p.workspace_name} / ${p.name}` : p.name)

function ProjectDialog({ project, state, t, message, onClose, onDone }: { project: Project | null; state: State; t: Words; message: (c?: string) => string; onClose: () => void; onDone: () => Promise<void> }) {
  const writableWorkspaces = (state.workspaces ?? []).filter((ws) => ws.scope !== 'project' && ws.role != null && ws.role !== 'viewer')
  const context = [...(state.projects ?? []), ...(state.elsewhere ?? [])].find((p) => p.project === state.context?.project)
  const defaultWorkspace = writableWorkspaces.some((ws) => ws.id === context?.workspace)
    ? `workspace:${context!.workspace}`
    : writableWorkspaces.length === 1
      ? `workspace:${writableWorkspaces[0].id}`
      : ''
  const defaultTarget = project ? `project:${project.project}` : defaultWorkspace

  const [target, setTarget] = useState(defaultTarget)
  const [name, setName] = useState('')
  const [edited, setEdited] = useState(false)
  const [picked, setPicked] = useState<PickedFolder | null>(null)
  const [confirmDirty, setConfirmDirty] = useState(false)
  const [error, setError] = useState('')
  const [working, setWorking] = useState(false)
  const retry = useRef<string | undefined>(undefined)

  const occupied = picked?.occupied ?? null
  const originalProject = occupied?.access === 'granted' ? occupied : null
  const allOtherProjects = [
    ...(project && !(state.elsewhere ?? []).some((p) => p.project === project.project) ? [project] : []),
    ...(state.elsewhere ?? []),
  ]
  const otherProjects = allOtherProjects.filter((p) => p.project !== originalProject?.project)

  const isBlocked = target === OCCUPIED_NONE
  const isWorkspace = target.startsWith('workspace:')
  const targetProjectId = target.startsWith('project:') ? target.slice('project:'.length) : undefined
  const targetWorkspaceId = isWorkspace ? target.slice('workspace:'.length) : undefined
  const isOriginalSelected = Boolean(originalProject && targetProjectId === originalProject.project)
  const needsReset = Boolean(occupied && target && !isBlocked && !isOriginalSelected)

  const applyOccupied = (next: OccupiedInfo | null) => {
    setConfirmDirty(false)
    if (next?.access === 'granted') setTarget(`project:${next.project}`)
    else if (next?.access === 'none') setTarget(OCCUPIED_NONE)
    else if (target === OCCUPIED_NONE || (targetProjectId && !allOtherProjects.some((p) => p.project === targetProjectId))) {
      setTarget(defaultTarget)
    }
  }

  const run = (work: () => Promise<void>) => once(async () => { setWorking(true); try { await work() } finally { setWorking(false) } })
  const pick = (current: boolean) => run(async () => {
    setError('')
    try {
      const result = await api('pick', { current })
      if (result.error) setError(message(result.error))
      else if (!result.cancelled) {
        const next: PickedFolder = { name: result.name, path: result.path, occupied: result.occupied ?? null }
        setPicked(next)
        retry.current = undefined
        if (!edited) setName(result.name)
        applyOccupied(next.occupied)
      }
    } catch { setError(t.offline) }
  })

  const selectTarget = (value: string) => {
    setTarget(value)
    setConfirmDirty(false)
    setError('')
    retry.current = undefined
    if (value.startsWith('workspace:') && !edited && picked) setName(picked.name)
  }

  const submit = () => run(async () => {
    setError('')
    try {
      const result = await api('bind', {
        project: targetProjectId ?? retry.current,
        name: isWorkspace ? name : undefined,
        workspace: targetWorkspaceId,
        ...(needsReset ? { reset: true, confirmDirty } : {}),
      })
      if (isWorkspace && result.project) retry.current = result.project
      if (result.error) {
        if (result.error === 'folder_occupied' && result.occupied !== undefined) {
          const next = result.occupied as OccupiedInfo | null
          setPicked((prev) => (prev ? { ...prev, occupied: next } : prev))
          applyOccupied(next)
        } else if (result.error === 'dirty_confirmation_required') {
          setPicked((prev) => (prev?.occupied ? { ...prev, occupied: { ...prev.occupied, dirty: true, busy: false } } : prev))
          setConfirmDirty(false)
        } else if (result.error === 'busy' && needsReset) {
          setPicked((prev) => (prev?.occupied ? { ...prev, occupied: { ...prev.occupied, busy: true } } : prev))
        }
        setError(message(result.error))
      } else {
        await onDone()
      }
    } catch { setError(t.offline) }
  })

  const triggerDisplay = () => {
    if (!target) return <SelectValue placeholder={t.chooseTarget} />
    if (isBlocked) {
      return (
        <>
          <span className="flex min-w-0 items-center gap-1.5 text-nb-ink">
            <FiLock size={12.5} className="shrink-0 text-nb-ink-soft" aria-hidden />
            <span className="truncate font-[600]">{t.originalWorkspace}</span>
          </span>
          <span className="shrink-0 rounded-[5px] bg-nb-peach-soft px-1.5 py-0.5 text-[11px] font-[600] text-nb-peach-ink">
            {t.noAccess}
          </span>
        </>
      )
    }
    if (isOriginalSelected && originalProject) {
      return (
        <>
          <span className="truncate font-[600]">{projectLabel(originalProject)}</span>
          <span className="shrink-0 rounded-[5px] bg-nb-wash px-1.5 py-0.5 text-[11px] font-[600] text-nb-ink-soft">
            {t.originalBadge}
          </span>
        </>
      )
    }
    if (isWorkspace) {
      const ws = writableWorkspaces.find((w) => w.id === targetWorkspaceId)
      return <span className="truncate">{ws?.name ?? ''}</span>
    }
    const existing = otherProjects.find((p) => p.project === targetProjectId)
    return <span className="truncate">{existing ? projectLabel(existing) : ''}</span>
  }

  const submitLabel = isBlocked
    ? t.bind
    : isWorkspace
      ? needsReset ? t.clearAndCreate : t.create
      : needsReset ? t.clearAndBind : t.bind

  const submitDisabled =
    !picked ||
    working ||
    !target ||
    isBlocked ||
    (isWorkspace && !name.trim()) ||
    (needsReset && Boolean(occupied?.busy || (occupied?.dirty && !confirmDirty)))

  const label = 'mb-1.5 mt-4'
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent closeLabel={t.close} aria-describedby={undefined}>
        <DialogTitle>{project?.path ? t.changeFolder : t.add}</DialogTitle>

        <Label className={label}>
          {t.folder}
          <Tooltip>
            <TooltipTrigger asChild><span tabIndex={0} aria-label={t.folderHint} className="inline-flex text-nb-ink-soft"><FiInfo size={12} /></span></TooltipTrigger>
            <TooltipContent>{t.folderHint}</TooltipContent>
          </Tooltip>
        </Label>
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1">
            {picked ? (
              <>
                <div className="truncate text-[13px] font-[700]">{picked.name}</div>
                <div className="break-all text-[12px] text-nb-ink-soft">{picked.path}</div>
              </>
            ) : (
              <span className="text-[12.5px] text-nb-ink-soft">{t.noFolder}</span>
            )}
          </div>
          <Button size="sm" className="h-8 px-2.5 text-[12.5px]" disabled={working} onClick={() => void pick(false)}>
            {picked ? t.change : t.choose}
          </Button>
        </div>
        {state.context?.path && (
          <Button variant="link" size="inline" className="mt-2.5" disabled={working} onClick={() => void pick(true)}>
            {t.current}
          </Button>
        )}

        <Label className={label} id="target-label">{t.target}</Label>
        <Select value={target} onValueChange={selectTarget}>
          <SelectTrigger aria-labelledby="target-label">
            {triggerDisplay()}
          </SelectTrigger>
          <SelectContent>
            {occupied?.access === 'none' && (
              <SelectItem
                value={OCCUPIED_NONE}
                disabled
                leading={<FiLock size={11.5} className="shrink-0" aria-hidden />}
                aside={t.noAccess}
              >
                {t.originalWorkspace}
              </SelectItem>
            )}
            {originalProject && (
              <SelectItem value={`project:${originalProject.project}`} aside={t.originalBadge}>
                {projectLabel(originalProject)}
              </SelectItem>
            )}
            {occupied && (writableWorkspaces.length > 0 || otherProjects.length > 0) && <SelectSeparator />}
            {writableWorkspaces.length > 0 && (
              <SelectGroup>
                <SelectLabel>{occupied ? t.switchWorkspaceGroup : t.workspaceGroup}</SelectLabel>
                {writableWorkspaces.map((ws) => (
                  <SelectItem key={ws.id} value={`workspace:${ws.id}`}>{ws.name}</SelectItem>
                ))}
              </SelectGroup>
            )}
            {writableWorkspaces.length > 0 && otherProjects.length > 0 && <SelectSeparator />}
            {otherProjects.length > 0 && (
              <SelectGroup>
                <SelectLabel>{occupied ? t.switchProjectGroup : t.projectGroup}</SelectLabel>
                {otherProjects.map((p) => (
                  <SelectItem key={p.project} value={`project:${p.project}`}>{projectLabel(p)}</SelectItem>
                ))}
              </SelectGroup>
            )}
          </SelectContent>
        </Select>
        {isBlocked && <p className="mt-1.5 text-[12px] leading-relaxed text-nb-ink-soft">{t.occupiedHint}</p>}

        {isWorkspace && (
          <>
            <Label className={label} htmlFor="project-name">{t.name}</Label>
            <Input
              id="project-name"
              maxLength={200}
              value={name}
              onChange={(e) => { setEdited(true); setName(e.target.value); retry.current = undefined }}
            />
          </>
        )}

        {needsReset && occupied && (
          occupied.busy ? (
            <div className="mt-4 rounded-[10px] border border-nb-crimson/30 bg-nb-crimson/[0.05] px-3 py-2.5">
              <div className="flex items-start gap-2">
                <span className="inline-flex h-[18px] w-4 shrink-0 items-center justify-center text-nb-crimson">
                  <FiAlertTriangle size={14} aria-hidden />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-[12px] font-[700] leading-[18px] text-nb-ink">{t.resetBusyTitle}</p>
                  <p className="mt-1 text-[12px] leading-relaxed text-nb-ink-soft">{t.resetBusyDetail}</p>
                </div>
              </div>
            </div>
          ) : (
            <div
              className={cn(
                'mt-4 rounded-[10px] border px-3 py-2.5',
                occupied.dirty
                  ? 'border-nb-crimson/30 bg-nb-crimson/[0.05]'
                  : 'border-nb-peach/45 bg-nb-peach-soft/60',
              )}
            >
              <div className="flex items-start gap-2">
                <span
                  className={cn(
                    'inline-flex h-[18px] w-4 shrink-0 items-center justify-center',
                    occupied.dirty ? 'text-nb-crimson' : 'text-nb-peach-ink',
                  )}
                >
                  <FiAlertTriangle size={14} aria-hidden />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-[12px] font-[700] leading-[18px] text-nb-ink">{t.resetWarnTitle}</p>
                  <p className="mt-1 text-[12px] leading-relaxed text-nb-ink-soft">
                    {occupied.dirty ? t.resetWarnDirty : t.resetWarnClean}
                  </p>
                </div>
              </div>
              {occupied.dirty && (
                <label className="mt-2.5 flex cursor-pointer items-start gap-2 text-[12px] font-[600] leading-[18px] text-nb-crimson">
                  <span className="inline-flex h-[18px] w-4 shrink-0 items-center justify-center">
                    <input
                      type="checkbox"
                      checked={confirmDirty}
                      onChange={(e) => setConfirmDirty(e.target.checked)}
                      className="peer sr-only"
                    />
                    <span
                      aria-hidden
                      className={cn(
                        'inline-flex size-4 items-center justify-center rounded-[4px] border-[1.5px] border-nb-crimson transition-colors peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-nb-accent',
                        confirmDirty ? 'bg-nb-crimson text-white' : 'bg-nb-paper text-transparent',
                      )}
                    >
                      <FiCheck size={11} strokeWidth={3} />
                    </span>
                  </span>
                  <span>{t.resetConfirmLabel}</span>
                </label>
              )}
            </div>
          )
        )}

        {error && <p className={cn(ERROR, 'mt-3')}>{error}</p>}
        <DialogFooter>
          <DialogClose asChild><Button>{t.cancel}</Button></DialogClose>
          <Button variant="accent" disabled={submitDisabled} onClick={() => void submit()}>
            {submitLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

const style = document.createElement('style')
style.textContent = css
document.head.append(style)
// Keyboard focus shows the ring; a click hides it (as web/src/main.tsx does).
addEventListener('pointerdown', () => document.documentElement.setAttribute('data-pointer', ''), true)
addEventListener('keydown', (e) => !e.metaKey && !e.ctrlKey && !e.altKey && document.documentElement.removeAttribute('data-pointer'), true)
createRoot(document.querySelector('#app')!).render(<TooltipProvider delayDuration={300}><App /></TooltipProvider>)
