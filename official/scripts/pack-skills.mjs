import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const source = fileURLToPath(new URL('../../shared/skills/', import.meta.url))

function packSkills(names, output) {
  if (!output) throw new Error('STUDIO_PACK_DIR is required')
  if (!names.length) throw new Error('Pass at least one shared skill name')
  const seen = new Set()
  for (const name of names) {
    if (name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
      throw new Error(`Invalid shared skill name: ${JSON.stringify(name)}`)
    }
    if (seen.has(name)) throw new Error(`Duplicate shared skill: ${name}`)
    seen.add(name)
    const skill = path.join(source, name)
    const definition = path.join(skill, 'SKILL.md')
    if (!fs.lstatSync(definition, { throwIfNoEntry: false })?.isFile()) throw new Error(`Shared skill ${name} is missing SKILL.md`)
    const target = path.join(output, 'skills', name)
    if (fs.lstatSync(target, { throwIfNoEntry: false })) throw new Error(`Shared skill ${name} conflicts with skills/${name}`)
    fs.cpSync(skill, target, { recursive: true, force: false, errorOnExist: true })
  }
}

try { packSkills(process.argv.slice(2), process.env.STUDIO_PACK_DIR) }
catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
