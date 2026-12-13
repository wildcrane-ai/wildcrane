import fs from 'node:fs'
import path from 'node:path'

// Complete files, selected by host. Edit shared/skills, never the generated copies.
export const SKILLS = {
  'claude-code': { 'discuss-goal': '', task: '', wildcrane: '' },
  codex: { 'discuss-goal': '', task: '', wildcrane: '' },
  cursor: { 'discuss-goal': 'cursor', task: 'cursor', wildcrane: '' },
  'kimi-code': { 'discuss-goal': 'kimi-code', task: '', wildcrane: '' },
  dsh: { 'discuss-goal': 'mcp', task: 'mcp', wildcrane: '' },
  opencode: { 'discuss-goal': 'mcp', task: 'mcp', wildcrane: '' },
  grok: { 'discuss-goal': 'mcp', task: 'mcp', wildcrane: '' },
  antigravity: { 'discuss-goal': 'mcp', task: 'mcp', wildcrane: '' },
}

export function copySkills(plugins) {
  for (const [host, skills] of Object.entries(SKILLS)) {
    const targetDir = path.join(plugins, host, 'skills')
    fs.rmSync(path.join(targetDir, 'tasks'), { recursive: true, force: true })
    fs.rmSync(path.join(targetDir, 'card-chat'), { recursive: true, force: true })
    for (const [skill, variant] of Object.entries(skills)) {
      const target = path.join(targetDir, skill)
      fs.mkdirSync(target, { recursive: true })
      fs.copyFileSync(path.join(plugins, 'shared', 'skills', skill, variant ? `variants/${variant}/SKILL.md` : 'SKILL.md'), path.join(target, 'SKILL.md'))
    }
  }
}
