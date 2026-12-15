export type VoiceTier = 'standard' | 'premium'
export type VoiceLanguage = 'zh' | 'en' | 'multilingual'
export type VoiceGender = 'female' | 'male' | 'neutral'
export type VoiceDescription = { en: string; zh: string }

export type VoiceSample = { url: string; language: 'zh' | 'en'; durationSeconds: number }
export type CatalogVoice = {
  id: string
  name: string
  language: VoiceLanguage
  styleTags: string[]
  tiers: VoiceTier[]
  samples: { standard: VoiceSample; premium?: VoiceSample }
  gender?: VoiceGender
  description?: VoiceDescription
}
export type VoiceCatalog = { voices: CatalogVoice[] }

export const VOICE_ID = /^[!-~](?:[ -~]*[!-~])?$/
const SAMPLE_PATH = /^\/v1\/speech\/samples\/([a-f0-9]{64})\.mp3$/
const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const hasText = (value: unknown) => typeof value === 'string' && !!value.trim()

export function voiceSampleDigest(url: string, origin: string): string | undefined {
  return url.startsWith(origin) ? SAMPLE_PATH.exec(url.slice(origin.length))?.[1] : undefined
}

function validSample(sample: unknown, origin: string, language: VoiceSample['language']) {
  return isRecord(sample) && typeof sample.url === 'string' && !!voiceSampleDigest(sample.url, origin) &&
    sample.language === language && typeof sample.durationSeconds === 'number' &&
    sample.durationSeconds >= 5 && sample.durationSeconds <= 8
}

export function isVoiceCatalog(value: unknown, origin: string): value is VoiceCatalog {
  if (!isRecord(value) || !Array.isArray(value.voices) || !value.voices.length) return false
  const ids = new Set<string>()
  for (const voice of value.voices) {
    if (!isRecord(voice) || typeof voice.id !== 'string' || !VOICE_ID.test(voice.id) ||
      !hasText(voice.name) || (voice.language !== 'zh' && voice.language !== 'en' && voice.language !== 'multilingual') ||
      !Array.isArray(voice.styleTags) || !voice.styleTags.length || !voice.styleTags.every(hasText) ||
      !Array.isArray(voice.tiers) || !voice.tiers.includes('standard') ||
      voice.tiers.some(t => t !== 'standard' && t !== 'premium') || !isRecord(voice.samples)) return false
    const { description, gender } = voice
    if (gender !== undefined && gender !== 'female' && gender !== 'male' && gender !== 'neutral') return false
    if (description !== undefined && (!isRecord(description) || !hasText(description.en) || !hasText(description.zh))) return false

    const id = voice.id.toLowerCase()
    if (ids.has(id)) return false
    ids.add(id)
    const language = voice.language === 'zh' ? 'zh' : 'en'
    if (!validSample(voice.samples.standard, origin, language)) return false
    if (voice.samples.premium !== undefined &&
      (!voice.tiers.includes('premium') || !validSample(voice.samples.premium, origin, language))) return false
  }
  return true
}
