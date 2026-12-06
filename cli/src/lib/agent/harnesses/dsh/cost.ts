import type { HarnessSetting, TokenUsage } from '../../types'
import { translating } from '../../language'
import type { TurnEnd } from '../shared/client'
import { obj } from '../shared/json'

const rateKeys = {
  input: 'inputRate',
  cacheCreation: 'cacheWriteRate',
  cacheRead: 'cacheReadRate',
  output: 'outputRate',
} as const satisfies Record<keyof TokenUsage, string>

const rateSetting = (key: string, label: string, help: string): HarnessSetting => ({ key, label, help, kind: 'text' })
const paired = 'Set both input and output rates to enable a custom estimate.'
const optional = 'Uses the input rate when left blank.'
export const dshRateSettings = [
  rateSetting(rateKeys.input, 'Input rate (USD per 1M tokens)', paired),
  rateSetting(rateKeys.output, 'Output rate (USD per 1M tokens)', paired),
  rateSetting(rateKeys.cacheRead, 'Cache read rate (USD per 1M tokens)', optional),
  rateSetting(rateKeys.cacheCreation, 'Cache write rate (USD per 1M tokens)', optional),
]

function rate(value: string | undefined): number | undefined {
  if (!value || !/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

export interface DshPricing {
  custom?: TokenUsage
  official: boolean
}

export function dshRuntimeRates(settings: Record<string, string>): TokenUsage | undefined {
  const input = rate(settings[rateKeys.input])
  const output = rate(settings[rateKeys.output])
  if (input === undefined || output === undefined) return
  const cacheRead = settings[rateKeys.cacheRead] ? rate(settings[rateKeys.cacheRead]) : input
  const cacheCreation = settings[rateKeys.cacheCreation] ? rate(settings[rateKeys.cacheCreation]) : input
  if (cacheRead !== undefined && cacheCreation !== undefined) return { input, output, cacheRead, cacheCreation }
}

// https://api-docs.deepseek.com/quick_start/pricing/ (2026-12-03), peak USD per million.
// The bridge aggregates the whole prompt, so individual requests' off-peak discounts are unknown.
const flash = { input: 0.3, cacheCreation: 0.3, cacheRead: 0.006, output: 1.2 }
const published = new Map<string, TokenUsage>([
  ['deepseek-flash', flash],
  ['deepseek-v4-flash', flash],
  ['deepseek-v4-flash-vision-exp', flash],
  ['deepseek-v4-pro', { input: 1.32, cacheCreation: 1.32, cacheRead: 0.044, output: 3.96 }],
])

const tokens = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined

type Spend = Pick<TurnEnd, 'usage' | 'costUsd' | 'costSource' | 'costIncomplete'>

export function dshSpend(raw: unknown, models: readonly string[], pricing: DshPricing, upstream: number | undefined): Spend {
  const counts = obj(raw)
  const total = tokens(counts.totalTokens)
  const input = tokens(counts.inputTokens)
  const output = tokens(counts.outputTokens)
  // DSH reports disjoint counts and omits zero cache counters.
  const read = counts.cachedReadTokens === undefined ? 0 : tokens(counts.cachedReadTokens)
  const written = counts.cachedWriteTokens === undefined ? counts.cacheCreationTokens : counts.cachedWriteTokens
  const write = written === undefined ? 0 : tokens(written)
  const usage = { input: input ?? 0, output: output ?? 0, cacheRead: read ?? 0, cacheCreation: write ?? 0 }
  const known = usage.input + usage.output + usage.cacheRead + usage.cacheCreation
  const measured = input !== undefined || output !== undefined || known > 0 || total === 0
  const attributable = measured && Number.isSafeInteger(known) && (total === undefined || known <= total)
  const incompleteTotals = counts.totalTokens === undefined ? input === undefined || output === undefined : total !== known
  const incomplete = read === undefined || write === undefined
    || incompleteTotals

  const estimate = (rates: TokenUsage | undefined, costSource: 'runtime_rate' | 'built_in_rate'): Spend | undefined => {
    if (!rates || !attributable) return
    const costUsd = (usage.input * rates.input + usage.output * rates.output
      + usage.cacheRead * rates.cacheRead + usage.cacheCreation * rates.cacheCreation) / 1_000_000
    if (Number.isFinite(costUsd)) return { usage, costUsd, costSource, ...(incomplete ? { costIncomplete: true } : {}) }
  }

  const custom = models.length && estimate(pricing.custom, 'runtime_rate')
  if (custom) return custom
  if (upstream !== undefined) return { usage: attributable ? usage : undefined, costUsd: upstream, costSource: 'upstream' }
  const modelRates = pricing.official ? models.map(model => published.get(model.toLowerCase())) : []
  const [first] = modelRates
  const list = first && modelRates.every(rates => rates === first) && estimate(first, 'built_in_rate')
  return list || { usage: attributable ? usage : undefined }
}

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 8 })

export function dshEstimateLine({ costUsd, costSource, costIncomplete }: Spend): string | undefined {
  if (costUsd === undefined || !costSource || costSource === 'upstream') return
  const zh = translating()
  const source = costSource === 'runtime_rate'
    ? (zh ? '自定义费率估算' : 'Runtime rate estimate')
    : (zh ? 'DeepSeek 高峰费率估算' : 'DeepSeek peak rate estimate')
  const amount = costUsd > 0 && costUsd < 0.00000001 ? '<$0.00000001' : dollars.format(costUsd)
  return `${source} · ${amount}${costIncomplete ? (zh ? ' · 用量不完整' : ' · Incomplete usage') : ''}\n`
}
