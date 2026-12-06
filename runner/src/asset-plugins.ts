import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { officeExtension } from '../../preview-components/src/internal/document'
import type { AssetPlugin, AssetPlan } from '../../cli/src/lib/cloud/asset-plugin'
import { installedOffice, renderOfficePdf } from './document-preview'

const run = promisify(execFile)
const MiB = 1024 * 1024
const mediaInput = ['-protocol_whitelist','file,pipe','-format_whitelist',
  'mov,mp4,m4a,matroska,webm,mp3,wav,ogg,flac,aac,aiff,avi,mpeg,mpegts,image2,png_pipe,jpeg_pipe,gif,webp_pipe,bmp_pipe,tiff_pipe,avif,heif']
const ffmpeg = () => run('ffmpeg', ['-version'], { timeout: 5000 }).then(() => true, () => false)

function media(profile: string, content_type: string, ext: string, args: string[]): NonNullable<AssetPlugin['derivations']> {
  return { [profile]: {
    available: ffmpeg,
    async run({ sourcePath, signal }) {
      const file = path.join(path.dirname(sourcePath), 'derived' + ext)
      await run('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...mediaInput, '-i', sourcePath, ...args, file], { signal, maxBuffer: MiB })
      return { path: file, content_type }
    },
  } }
}

const derive = (profile: string, content_type: string, upload_original = false): AssetPlan => ({
  upload_original, default_variant: 'preview', variants: { preview: { profile, content_type } },
})

async function probeImageSize(file: string) {
  try {
    const { stdout } = await run('ffprobe', ['-v', 'error', ...mediaInput, '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height', '-of', 'json', file], { timeout: 5000 })
    const { width, height } = JSON.parse(stdout).streams[0] ?? {}
    if (Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0) return { width, height }
  } catch { /* The image can still have a regular preview when probing is unavailable. */ }
}

const image: AssetPlugin = {
  id: 'image',
  async plan({ path, content_type, size }) {
    if (!content_type.startsWith('image/')) return null
    const compatible = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml', 'image/avif'].includes(content_type)
    if (compatible && size <= 10 * MiB) return null
    const image_size = await probeImageSize(path)
    const plan = derive('image.webp.v1', 'image/webp')
    return image_size ? { ...plan, source_meta: { image_size } } : plan
  },
  derivations: media('image.webp.v1', 'image/webp', '.webp', ['-vf', "scale='min(1920,iw)':-1", '-frames:v', '1', '-c:v', 'libwebp', '-quality', '82']),
}

async function compatibleMedia(file: string, type: string) {
  if (!['video/mp4', 'video/webm', 'audio/mp4', 'audio/mpeg', 'audio/wav', 'audio/ogg'].includes(type)) return false
  try {
    const { stdout } = await run('ffprobe', ['-v','error',...mediaInput,'-show_entries','stream=codec_type,codec_name,pix_fmt,profile','-of','json',file], { timeout: 5000 })
    const streams = JSON.parse(stdout).streams as { codec_type: string; codec_name: string; pix_fmt?: string; profile?: string }[]
    return streams.length > 0 && streams.every(stream => {
      if (stream.codec_type === 'video') return type === 'video/webm' ? ['vp8','vp9','av1'].includes(stream.codec_name)
        : stream.codec_name === 'h264' && stream.pix_fmt === 'yuv420p'
      if (stream.codec_type !== 'audio') return true
      return type === 'video/webm' || type === 'audio/ogg' ? ['opus','vorbis'].includes(stream.codec_name)
        : ['aac','mp3','pcm_s16le','pcm_s24le'].includes(stream.codec_name)
    })
  } catch {
    return true
  }
}

const av: AssetPlugin = {
  id: 'media',
  async plan({ path, content_type, size }) {
    const audio = content_type.startsWith('audio/')
    if (!audio && !content_type.startsWith('video/')) return null
    if (size <= (audio ? 10 : 15) * MiB && await compatibleMedia(path, content_type)) return null
    return audio ? derive('audio.aac.v1', 'audio/mp4') : derive('video.mp4.v1', 'video/mp4')
  },
  derivations: {
    ...media('audio.aac.v1', 'audio/mp4', '.m4a', ['-vn','-c:a','aac','-b:a','96k','-movflags','+faststart']),
    ...media('video.mp4.v1', 'video/mp4', '.mp4', ['-map','0:v:0','-map','0:a:0?','-vf',
      "scale='trunc(min(960,iw)/2)*2':-2,fps='min(30,source_fps)'", '-pix_fmt','yuv420p','-c:v','libx264',
      '-preset','fast','-b:v','224k','-maxrate','240k','-bufsize','480k','-c:a','aac','-b:a','48k','-movflags','+faststart']),
  },
}

const office: AssetPlugin = {
  id: 'office',
  async plan({ path }) { return officeExtension(path) ? derive('office.pdf.v1','application/pdf',true) : null },
  derivations: {
    'office.pdf.v1': {
      available: () => run(installedOffice(), ['--version'], { timeout: 5000 }).then(() => true, () => false),
      async run({ sourcePath, content_type, signal }) {
        const ext = officeExtension(sourcePath) ?? (content_type.includes('presentation') ? '.pptx' : '.docx')
        const result = await renderOfficePdf(await readFile(sourcePath), ext)
        signal.throwIfAborted()
        const file = path.join(path.dirname(sourcePath), 'derived.pdf')
        await writeFile(file, result)
        return { path: file, content_type: 'application/pdf' }
      },
    },
  },
}

const plugins = new Map<string, AssetPlugin>()
const derivations = new Map<string, NonNullable<AssetPlugin['derivations']>[string]>()

export function registerAssetPlugin(plugin: AssetPlugin) {
  const profiles = Object.entries(plugin.derivations ?? {})
  if (plugins.has(plugin.id) || profiles.some(([profile]) => derivations.has(profile))) throw new Error('Duplicate asset plugin or derivation profile.')
  plugins.set(plugin.id, plugin)
  for (const [profile, handler] of profiles) derivations.set(profile, handler)
}
for (const plugin of [image, av, office]) registerAssetPlugin(plugin)

export async function planAsset(input: Parameters<NonNullable<AssetPlugin['plan']>>[0]) {
  for (const plugin of plugins.values()) {
    const plan = await plugin.plan?.(input)
    if (plan) return plan
  }
  return null
}

export async function availableAssetProfiles() {
  const profiles = await Promise.all([...derivations].map(async ([name, handler]) => await handler.available() ? name : null))
  return profiles.filter((name): name is string => name !== null)
}

export async function deriveAsset(profile: string, source: string, content_type: string, params: Record<string, unknown>, signal: AbortSignal) {
  const plugin = derivations.get(profile)
  if (!plugin) throw new Error('Unknown derivation profile.')
  return plugin.run({ sourcePath: source, content_type, params, signal })
}

export async function inAssetScratch<T>(work: (folder: string) => Promise<T>) {
  const folder = await mkdtemp(path.join(tmpdir(), 'wildcrane-asset-'))
  try { return await work(folder) }
  finally { await rm(folder, { recursive: true, force: true }) }
}
