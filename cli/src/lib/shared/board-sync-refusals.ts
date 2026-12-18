export function boardProtocolRefusal({ code, error }: { code?: string; error: string }, zh = false): string | undefined {
  if (code === 'task_finished') {
    return zh ? '此任务已结束，无法回写卡片或附件。'
      : 'This task has finished. Card and attachment changes cannot be written back.'
  }
  if (code === 'runner_outdated') {
    return zh ? '请重启 Runner 完成更新，然后继续任务。' : 'Restart the Runner to update it, then resume the task.'
  }
  if (code === 'asset_protocol_retired' || code === 'bad_request' && [
    'Upgrade your client to write the current task asset manifest.',
    'Use task paths and the current asset manifest.',
  ].includes(error)) {
    return zh ? 'Cloud 要求使用当前的任务附件清单协议。请更新 Runner 和 CLI，然后继续任务。'
      : 'Cloud requires the current task asset manifest protocol. Update the Runner and CLI, then resume the task.'
  }
  if (code === 'bad_request' && error === 'This board path has been retired.') {
    return zh ? '此看板路径已退役。请在运行电脑上备份旧文件并迁移到受支持的看板路径，然后继续任务。'
      : 'This board path has been retired. Back up the affected files, move them to supported board paths, then resume the task.'
  }
}
