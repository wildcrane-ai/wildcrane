import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { BoardError } from '../io'
import { runnerHome } from '../machine/runner'
import { cloudEndpoints } from './config'
import { isVoiceCatalog, VOICE_ID, voiceSampleDigest, type VoiceCatalog, type VoiceTier } from '../shared/voice-catalog'
import { cloudBytes, cloudError, cloudProblem, invalidResponse, readCloudJson } from './response'

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const PROBLEM = 'Cloud voice catalog is unavailable and there is no valid cached catalog.'

function cloudOrigin(): string {
  const url = new URL(cloudEndpoints().api)
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
    throw new BoardError('Use an HTTP or HTTPS Cloud origin.', { kind: 'invalid_cloud_origin' })
  }
  return url.origin
}

const cacheFor = (origin: string) => path.join(runnerHome(), 'cache', 'speech-samples', sha256(origin))

async function writeAtomic(file: string, bytes: string | Buffer): Promise<void> {
  const directory = path.dirname(file)
  await mkdir(directory, { recursive: true })
  const temp = path.join(directory, `.akb-voice-${randomUUID()}`)
  try {
    await writeFile(temp, bytes, { flag: 'wx', mode: 0o600 })
    await rename(temp, file)
  } finally {
    await rm(temp, { force: true }).catch(() => {})
  }
}

function publicRead(url: string): Promise<Response | null> {
  return fetch(url, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(5000) }).catch(() => null)
}

export async function voiceCatalog(origin = cloudOrigin()): Promise<VoiceCatalog> {
  const file = path.join(cacheFor(origin), 'catalog.json')
  const saved = await readFile(file, 'utf8').then(text => JSON.parse(text) as unknown).catch(() => null)
  const cached = isVoiceCatalog(saved, origin) ? saved : null
  if (cached) {
    const metadata = await stat(file).catch(() => null)
    if (metadata && Date.now() - metadata.mtimeMs < 60_000) return cached
  }

  const response = await publicRead(`${origin}/v1/speech/voices`)
  if (!response || response.status >= 500) {
    if (cached) return cached
    throw new BoardError(PROBLEM, { kind: 'voice_catalog_unavailable' })
  }
  const body = await readCloudJson(response)
  const error = cloudProblem(response, body)
  if (error) throw cloudError(error)
  if (!isVoiceCatalog(body, origin)) throw cloudError(invalidResponse('a valid voice catalog for this origin'))
  await writeAtomic(file, JSON.stringify(body) + '\n')
  return body
}

export async function voiceSample(id: string, tier: VoiceTier, out: string): Promise<void> {
  if (!VOICE_ID.test(id)) throw new BoardError(`Unknown hosted voice ID: ${id}.`, { kind: 'unknown_voice' })
  const origin = cloudOrigin()
  const catalog = await voiceCatalog(origin)
  const voice = catalog.voices.find(voice => voice.id.toLowerCase() === id.toLowerCase())
  if (!voice) throw new BoardError(`Unknown hosted voice ID: ${id}.`, { kind: 'unknown_voice' })
  const sample = voice.samples[tier]
  if (!sample) throw new BoardError(`No ${tier} sample is available for ${voice.name}.`, { kind: 'voice_sample_missing' })

  const digest = voiceSampleDigest(sample.url, origin)!
  const file = path.join(cacheFor(origin), `${digest}.mp3`)
  let bytes: Buffer | null = await readFile(file).catch(() => null)
  if (!bytes || sha256(bytes) !== digest) {
    const response = await publicRead(sample.url)
    if (!response || response.status >= 500) {
      throw new BoardError(`The ${tier} sample for ${voice.name} is unavailable and there is no valid cached copy.`, { kind: 'voice_sample_unavailable' })
    }
    if (!response.ok) throw cloudError(cloudProblem(response, await readCloudJson(response))!)
    if (response.headers.get('content-type')?.split(';')[0] !== 'audio/mpeg') {
      throw cloudError(invalidResponse('an MP3 sample'))
    }
    bytes = await cloudBytes(response, 'a complete MP3 sample')
    if (sha256(bytes) !== digest) throw cloudError(invalidResponse('an MP3 sample matching its SHA-256'))
    await writeAtomic(file, bytes)
  }
  if (path.resolve(file) !== out) await writeAtomic(out, bytes)
}
