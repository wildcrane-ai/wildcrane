import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { audioClock, cli, ffmpeg, loadPlan, probeMedia, projected, samplesPerMs, writeJson } from './rough-cut.mjs'

function milliseconds({ start, end }) {
  const startMs = Math.round(start / samplesPerMs)
  return { start_ms: startMs, end_ms: Math.max(startMs + 1, Math.round(end / samplesPerMs)) }
}

function retainedText(segment, kept) {
  let cursor = 0
  const offsets = segment.words.map(word => {
    const start = segment.text.indexOf(word.text, cursor)
    if (start < 0) return null
    cursor = start + word.text.length
    return { start, end: cursor }
  })
  const aligned = offsets.every(Boolean)
  let text = ''
  for (const [position, { index, text: word }] of kept.entries()) {
    if (position === 0) {
      if (aligned && index === 0) text += segment.text.slice(0, offsets[0].start)
    } else {
      const previous = kept[position - 1]
      const gap = aligned ? segment.text.slice(offsets[previous.index].end, offsets[index].start) : ''
      if (aligned && index === previous.index + 1) text += gap
      else if (/\s/.test(gap) || /[\p{Script=Latin}\p{N}]$/u.test(previous.text) && /^[\p{Script=Latin}\p{N}]/u.test(word)) {
        text += ' '
      }
    }
    text += word
  }
  const last = kept.at(-1).index
  if (aligned && last === offsets.length - 1) text += segment.text.slice(offsets[last].end)
  return text.trim()
}

function editedTranscript({ transcript, segments, segmentText, map }, filename) {
  const edited = []
  for (const segment of segments) {
    const interval = projected(segment, map.spans)
    if (!interval) continue
    const kept = []
    for (const [index, word] of segment.words.entries()) {
      const time = projected(word, map.spans)
      if (time) kept.push({ index, text: word.text, time })
    }
    const changedWords = kept.length < segment.words.length
    let text = segment.text
    if (Object.hasOwn(segmentText, segment.id)) text = segmentText[segment.id]
    else if (changedWords) text = kept.length ? retainedText(segment, kept) : ''
    if (!text.trim()) continue

    if (changedWords && kept.length) {
      if (kept[0].index !== 0) interval.start = kept[0].time.start
      if (kept.at(-1).index !== segment.words.length - 1) interval.end = kept.at(-1).time.end
    }
    edited.push({ id: segment.id, text, ...milliseconds(interval),
      ...(kept.length ? { words: kept.map(word => ({ text: word.text, ...milliseconds(word.time) })) } : {}) })
  }
  edited.sort((a, b) => a.start_ms - b.start_ms)
  return { language: transcript.language, source: { media: filename }, segments: edited }
}

function vttTime(ms) {
  const pad = (number, width = 2) => String(number).padStart(width, '0')
  return pad(Math.floor(ms / 3_600_000)) + ':' + pad(Math.floor(ms / 60_000) % 60)
    + ':' + pad(Math.floor(ms / 1000) % 60) + '.' + pad(ms % 1000, 3)
}

function webvtt(segments) {
  const cues = segments.map(segment => {
    const id = /[\r\n]|-->/u.test(segment.id) ? '' : segment.id + '\n'
    const text = segment.text.replace(/\s*[\r\n]+\s*/g, ' ')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    return id + vttTime(segment.start_ms) + ' --> ' + vttTime(segment.end_ms) + '\n' + text + '\n\n'
  })
  return 'WEBVTT\n\n' + cues.join('')
}

async function cutAudio({ source, media, map }, scratch, normalize) {
  const file = path.join(scratch, 'joined.wav')
  const graphFile = path.join(scratch, 'audio-filter.txt')
  const { audio, duration } = media
  const { spans } = map
  const clock = [audioClock(audio)]
  if (audio.start) clock.push('adelay=' + audio.start + 'S:all=1')
  clock.push('apad=whole_len=' + duration)
  if (normalize) clock.push('highpass=f=80', 'acompressor=threshold=0.125:ratio=2:attack=10:release=100')
  if (spans.length > 1) clock.push('asplit=' + spans.length)

  const inputs = spans.map((_, i) => '[a' + i + ']')
  const outputs = spans.map((_, i) => '[cut' + i + ']')
  const graph = ['[0:' + audio.index + ']' + clock.join(',') + inputs.join('')]
  for (const [i, { source: [start, end] }] of spans.entries()) {
    const length = end - start
    const fade = Math.min(240, Math.floor(length / 2))
    const filters = ['atrim=start_sample=' + start + ':end_sample=' + end, 'asetpts=N/SR/TB']
    if (fade && start > 0) filters.push('afade=t=in:ns=' + fade)
    if (fade && end < duration) filters.push('afade=t=out:ss=' + (length - fade) + ':ns=' + fade)
    graph.push(inputs[i] + filters.join(',') + outputs[i])
  }
  const join = spans.length > 1 ? 'concat=n=' + spans.length + ':v=0:a=1,' : ''
  graph.push(outputs.join('') + join + 'asetpts=N/SR/TB[out]')
  await writeFile(graphFile, graph.join(';\n'))
  await ffmpeg(['-i', source, '-filter_complex_script', graphFile, '-map', '[out]',
    '-c:a', 'pcm_s24le', '-rf64', 'auto', file])
  return file
}

async function normalizeAudio(input, scratch, samples) {
  const filter = 'loudnorm=I=-16:TP=-1.5:LRA=11'
  const { stderr } = await ffmpeg(['-i', input, '-af', filter + ':print_format=json', '-f', 'null', '-'], 'info')
  const stats = JSON.parse(stderr.slice(stderr.lastIndexOf('{'), stderr.lastIndexOf('}') + 1))
  // Loudness is undefined for silence and clips shorter than the analysis window.
  if (!Number.isFinite(Number(stats.input_i))) return input
  const measured = ':measured_I=' + stats.input_i + ':measured_TP=' + stats.input_tp
    + ':measured_LRA=' + stats.input_lra + ':measured_thresh=' + stats.input_thresh
  const offset = Number.isFinite(Number(stats.target_offset)) ? ':offset=' + stats.target_offset : ''
  const clock = ',aresample=48000,apad=whole_len=' + samples + ',atrim=end_sample=' + samples
  const file = path.join(scratch, 'normalized.wav')
  await ffmpeg(['-i', input, '-af', filter + measured + offset + clock,
    '-c:a', 'pcm_s24le', '-rf64', 'auto', file])
  return file
}

async function cutVideo({ source, media, cuts, map }, audio, output, scratch) {
  const { video } = media
  const graphFile = path.join(scratch, 'video-filter.txt')
  const input = '[0:' + video.index + ']'
  const clock = 'settb=1/48000,setpts=PTS-STARTPTS+' + video.start
  const selection = map.spans.map(({ source: [start, end] }) => 'gte(pts,' + start + ')*lt(pts,' + end + ')').join('+')
  const shift = cuts.map(({ start, end }) => '-gte(PTS,' + end + ')*' + (end - start)).join('')
  const outputFormat = ',pad=ceil(iw/2)*2:ceil(ih/2)*2,format=yuv420p[v]'
  const videoRange = projected(video, map.spans)
  const encode = async (filter, packetDuration) => {
    await writeFile(graphFile, input + filter + outputFormat)
    await ffmpeg(['-y', '-i', source, '-i', audio, '-filter_complex_script', graphFile, '-map', '[v]', '-map', '1:a:0',
      '-map_metadata', '-1', '-map_chapters', '-1', '-c:v', 'libx264', '-preset', 'fast', '-bf', '0',
      '-fps_mode:v', 'passthrough', '-enc_time_base:v', '1:48000',
      '-bsf:v', "setts=duration='" + packetDuration + "'",
      '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart',
      '-movie_timescale', '48000', '-video_track_timescale', '48000', output])
  }
  if (videoRange) {
    await encode(clock + ",select='" + selection + "',setpts='PTS" + shift + "'",
      'min(DURATION,max(1,' + videoRange.end + '-PTS))')
    if ((await probeMedia(output)).video) return
  }
  // A span can contain audio only, or be too short to land on a video frame.
  await encode(clock + ',trim=end_frame=1,setpts=0,drawbox=color=black:t=fill', String(map.edited_duration_samples))
}

async function requireNewPath(file) {
  if (await lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })) throw new Error('Choose a new output directory: ' + file)
}

await cli('node scripts/apply-cut.mjs --plan <rough-cut.json> --transcript <akb.json> --out-dir <new-dir> [--no-normalize]',
  ['plan', 'transcript', 'out-dir'], { 'no-normalize': 'boolean' }, async options => {
    const output = path.resolve(options['out-dir'])
    await requireNewPath(output)
    const data = await loadPlan(options.plan, options.transcript)
    const parent = path.dirname(output)
    await mkdir(parent, { recursive: true })
    const stage = await mkdtemp(path.join(parent, '.speech-rough-cut-'))
    try {
      const scratch = path.join(stage, 'scratch')
      await mkdir(scratch)
      const normalize = !options['no-normalize']
      const joined = await cutAudio(data, scratch, normalize)
      const audio = normalize ? await normalizeAudio(joined, scratch, data.map.edited_duration_samples) : joined
      const filename = data.media.video ? 'edited.mp4' : 'edited.wav'
      const edited = path.join(stage, filename)
      if (data.media.video) await cutVideo(data, audio, edited, scratch)
      else await rename(audio, edited)
      const transcript = editedTranscript(data, filename)
      await Promise.all([
        writeJson(path.join(stage, 'time-map.json'), data.map),
        writeJson(path.join(stage, 'edited.transcript.json'), transcript),
        writeFile(path.join(stage, 'edited.vtt'), webvtt(transcript.segments)),
      ])
      await rm(scratch, { recursive: true, force: true })
      await requireNewPath(output)
      await rename(stage, output)
    } finally {
      await rm(stage, { recursive: true, force: true })
    }
  })
