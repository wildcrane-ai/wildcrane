// What a harness entry has to get right, checked once when the list loads.
//
// Everything here is a mistake in an entry beside this file, never something a user can
// cause: the list is written in this folder and built in, so the person adding a harness is
// the only one who can ever see these. Better a loud failure the moment it's added than a
// setting that quietly overwrites an override, or a picker promising a number the runs
// panel shows a blank for.

import { MODEL_KEY, type Harness } from './types'

// The one key a harness's own block already uses: `command`, the hand-written override for
// its binary and flags. A setting saves beside it, so a setting by that name would fight
// with it.
const RESERVED_SETTING_KEYS = ['command']

export function checkHarnesses(harnesses: Harness[]): void {
  for (const harness of harnesses) {
    if (harness.capabilities.loginProbe !== !!harness.login) {
      throw new Error(`harness "${harness.name}": login probe declaration does not match its implementation`)
    }
    if (harness.capabilities.reports.includes('cost') !== !!harness.capabilities.costSources?.length) {
      throw new Error(`harness "${harness.name}": cost reporting needs at least one declared source`)
    }
    const probe = harness.login
    if (probe) {
      if (!probe.args.length) throw new Error(`harness "${harness.name}": its login probe runs no arguments`)
      if (!probe.login.trim()) throw new Error(`harness "${harness.name}": its login probe names no command that logs the user back in`)
      if (probe.ready('') || probe.loggedOut('')) {
        throw new Error(`harness "${harness.name}": its login probe reads empty output as an answer — a probe that couldn't run has to say nothing`)
      }
    }
    // Model ids with no box to offer them in. The ids reach the settings through the key
    // `model` (agent/resolve.ts), so a connector that reads a list and spells its box
    // something else would read that file on every settings read and show nobody the answer.
    if (harness.discoverModels && !harness.settings.some((setting) => setting.key === MODEL_KEY)) {
      throw new Error(`harness "${harness.name}": it reads a model list but declares no "${MODEL_KEY}" setting to offer it in`)
    }
    const seen = new Set<string>()
    const seenEnv = new Set<string>()
    for (const setting of harness.settings) {
      const { key } = setting
      if (RESERVED_SETTING_KEYS.includes(key)) {
        throw new Error(`harness "${harness.name}": a setting can't be called "${key}" — that key is the harness block's own`)
      }
      if (seen.has(key)) throw new Error(`harness "${harness.name}": two settings share the key "${key}"`)
      seen.add(key)
      // A secret reaches the run as an environment variable and nothing else: it has to name
      // the variable, that name has to be its own, and it can carry no flag — a key on a
      // command line is a key in every process list on the machine. `envAs` renames it on
      // the way out, so the name a run sees is checked alongside the file's: two secrets
      // landing on one variable is one of them overwriting the other.
      if (setting.kind !== 'secret') continue
      if (!setting.env) throw new Error(`harness "${harness.name}": the secret "${key}" names no environment variable`)
      if (setting.flags?.length) throw new Error(`harness "${harness.name}": the secret "${key}" can't take a flag — a secret reaches the run as ${setting.envAs ?? setting.env}`)
      for (const name of new Set([setting.env, setting.envAs ?? setting.env])) {
        if (seenEnv.has(name)) throw new Error(`harness "${harness.name}": two secrets share the variable "${name}"`)
        seenEnv.add(name)
      }
    }
    // The provider list, checked the same way and for the same reason. A provider that needs
    // a setting the harness never declared would draw an empty box, and a default that names
    // no provider would leave a run with no pick at all.
    const providers = harness.settings.filter((s) => s.kind === 'provider')
    if (providers.length > 1) {
      throw new Error(`harness "${harness.name}": a connector declares one provider list, not ${providers.length}`)
    }
    const list = providers[0]
    if (!list) continue
    if (!list.providers?.length) throw new Error(`harness "${harness.name}": the provider setting "${list.key}" offers no providers`)
    const ids = new Set<string>()
    for (const provider of list.providers) {
      if (ids.has(provider.id)) throw new Error(`harness "${harness.name}": two providers share the id "${provider.id}"`)
      ids.add(provider.id)
      for (const need of [...provider.needs, ...(provider.preferWhenSet ?? [])]) {
        if (!seen.has(need)) throw new Error(`harness "${harness.name}": the provider "${provider.id}" needs a setting "${need}" it never declared`)
      }
      for (const required of provider.requires ?? []) {
        if (!provider.needs.includes(required)) throw new Error(`harness "${harness.name}": the provider "${provider.id}" requires "${required}" without needing it`)
      }
      for (const key of Object.keys(provider.envAs ?? {})) {
        if (!provider.needs.includes(key)) throw new Error(`harness "${harness.name}": the provider "${provider.id}" renames the variable of "${key}" without needing it`)
      }
    }
    if (list.defaultProvider && !ids.has(list.defaultProvider)) {
      throw new Error(`harness "${harness.name}": the default provider "${list.defaultProvider}" isn't on the list`)
    }
  }
}
