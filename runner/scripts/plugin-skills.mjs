import fs from 'node:fs'
import path from 'node:path'

// Complete files, selected by host. Edit shared/skills, never the generated copies.
export const SKILLS = {
  'claude-code': { 'discuss-goal': '', 'card-chat': '', wildcrane: '' },
  codex: { 'discuss-goal': '', 'card-chat': '', wildcrane: '' },
  cursor: { 'discuss-goal': 'cursor', 'card-chat': 'cursor', wildcrane: '' },
  'kimi-code': { 'discuss-goal': 'kimi-code', 'card-chat': '', wildcrane: '' },
  dsh: { 'discuss-goal': 'mcp', 'card-chat': 'mcp', wildcrane: '' },
  opencode: { 'discuss-goal': 'mcp', 'card-chat': 'mcp', wildcrane: '' },
  grok: { 'discuss-goal': 'mcp', 'card-chat': 'mcp', wildcrane: '' },
  antigravity: { 'discuss-goal': 'mcp', 'card-chat': 'mcp', wildcrane: '' },
}

export function copySkills(plugins) {
  for (const [host, skills] of Object.entries(SKILLS)) {
    const targetDir = path.join(plugins, host, 'skills')
    fs.rmSync(path.join(targetDir, 'tasks'), { recursive: true, force: true })
    for (const [skill, variant] of Object.entries(skills)) {
      const target = path.join(targetDir, skill)
      fs.mkdirSync(target, { recursive: true })
      fs.copyFileSync(path.join(plugins, 'shared', 'skills', skill, variant ? `variants/${variant}/SKILL.md` : 'SKILL.md'), path.join(target, 'SKILL.md'))
    }
  }
}
