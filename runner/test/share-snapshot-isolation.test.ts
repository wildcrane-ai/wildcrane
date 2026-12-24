import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { buildShareSnapshot, performSnapshot, SHARE_FILE_MAX_BYTES, SnapshotBuildError, type SnapshotBuildDeps } from '../src/share-snapshots'
import { Previews } from '../../preview-components/src/internal/previews'

function setupTaskFixture(cardBody: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-share-snap-'))
  const projectDir = path.join(root, 'project')
  const outsideDir = path.join(root, 'outside')
  const boardDir = path.join(projectDir, '.akb', 'kanban')
  const assetsDir = path.join(projectDir, '.akb', 'state', 'assets', '12')
  const scratchDir = path.join(root, 'scratch')
  fs.mkdirSync(path.join(boardDir, 'todo'), { recursive: true })
  fs.mkdirSync(assetsDir, { recursive: true })
  fs.mkdirSync(outsideDir, { recursive: true })
  fs.mkdirSync(scratchDir, { recursive: true })
  fs.writeFileSync(path.join(boardDir, 'todo', '12-demo.md'), `---\ntitle: Demo\nstatus: waiting_review\n---\n\n${cardBody}\n`)
  return {
    root,
    projectDir,
    outsideDir,
    assetsDir,
    scratchDir,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  }
}

test('buildShareSnapshot rewrites project: refs in HTML/CSS bundles, transcodes videos, and includes project/... in preview_scope', async () => {
  const fx = setupTaskFixture([
    '<Asset bundle="asset:media/" label="Media Bundle" />',
    '<Asset src="asset:standalone/page.html" label="Standalone HTML" />',
    '<Asset src="asset:cards/view.tsx" label="TSX Mockup" />',
  ].join('\n\n'))

  try {
    fs.mkdirSync(path.join(fx.projectDir, 'raw footage'), { recursive: true })
    fs.mkdirSync(path.join(fx.projectDir, 'luts'), { recursive: true })
    fs.writeFileSync(path.join(fx.projectDir, 'raw footage', 'shot 1.mov'), Buffer.from('raw-mov-data'))
    fs.writeFileSync(path.join(fx.projectDir, 'raw footage', 'bg.png'), Buffer.from('png-bytes'))
    fs.writeFileSync(path.join(fx.projectDir, 'raw footage', 'voice.mp3'), Buffer.from('mp3-bytes'))
    fs.writeFileSync(path.join(fx.projectDir, 'luts', 'film.cube'), Buffer.from('TITLE "Film"\n'))

    fs.mkdirSync(path.join(fx.assetsDir, 'media'), { recursive: true })
    fs.writeFileSync(
      path.join(fx.assetsDir, 'media', 'index.html'),
      [
        '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body>',
        '<video src="project:raw footage/shot 1.mov#t=1" data-color-grading=\'{"lut":"project:luts/film.cube"}\'></video>',
        '<audio src="project:raw footage/voice.mp3"></audio>',
        '</body></html>',
      ].join('\n'),
    )
    fs.writeFileSync(
      path.join(fx.assetsDir, 'media', 'styles.css'),
      'body { background-image: url("project:raw footage/bg.png"); }\n',
    )

    fs.mkdirSync(path.join(fx.assetsDir, 'standalone'), { recursive: true })
    fs.writeFileSync(
      path.join(fx.assetsDir, 'standalone', 'page.html'),
      '<!doctype html><html><head><link rel="stylesheet" href="page.css"></head><body><img src="project:raw footage/bg.png"></body></html>',
    )
    fs.writeFileSync(
      path.join(fx.assetsDir, 'standalone', 'page.css'),
      '.hero { background: url(project:raw%20footage/bg.png); }',
    )

    fs.mkdirSync(path.join(fx.assetsDir, 'cards'), { recursive: true })
    fs.writeFileSync(
      path.join(fx.assetsDir, 'cards', 'view.tsx'),
      'export default function View() { return <img src="project:raw footage/bg.png" alt="bg" />; }\n',
    )

    let transcodeCalls = 0
    const deps: SnapshotBuildDeps = {
      checkMediaTools: async () => ({ ffmpeg: true, ffprobe: true }),
      probeMediaFile: async () => ({
        kind: 'video',
        duration: 5,
        size: 12,
        width: 1920,
        height: 1080,
        bitrate: 4_000_000,
        codec: { video: 'hevc', audio: 'aac' },
        pixFmt: 'yuv420p',
        formatNames: ['mov'],
        nativeCompatible: false,
        uncompressedAudio: false,
      }),
      transcodeVideoToMp4: async (_src, outFile) => {
        transcodeCalls++
        fs.writeFileSync(outFile, Buffer.from('transcoded-h264-mp4'))
      },
    }

    const built = await buildShareSnapshot({
      projectDir: fx.projectDir,
      taskNumber: 12,
      scratchDir: fx.scratchDir,
      deps,
    })

    // Non-native project video was transcoded once and stored as preview MP4.
    assert.equal(transcodeCalls, 1)
    const videoEntry = built.manifest['project/raw footage/shot 1.mov']
    assert.ok(videoEntry)
    assert.equal(videoEntry.default_variant, 'preview')
    assert.equal((videoEntry.source as { content_type: string }).content_type, 'video/mp4')

    // Bundle HTML & CSS were rewritten in-place (stored as original blob) and scope includes all project/... refs.
    const bundleEntry = built.manifest['files/media/index.html']
    assert.ok(bundleEntry)
    const bundleScope = (bundleEntry.preview_scope as { prefix: string; paths: string[] })
    assert.equal(bundleScope.prefix, 'files/media')
    assert.deepEqual(bundleScope.paths, [
      'files/media/index.html',
      'files/media/styles.css',
      'project/luts/film.cube',
      'project/raw footage/bg.png',
      'project/raw footage/shot 1.mov',
      'project/raw footage/voice.mp3',
    ])

    const blobByHash = new Map(built.blobs.map(b => [b.sha256, b]))
    const bundleHtmlSha = (bundleEntry.source as { sha256: string }).sha256
    const bundleHtml = blobByHash.get(bundleHtmlSha)?.bytes?.toString('utf8') ?? ''
    assert.equal(bundleHtml.includes('project:'), false)
    assert.equal(bundleHtml.includes('/project/raw%20footage/shot%201.mov#t=1'), true)
    assert.equal(bundleHtml.includes('/project/luts/film.cube'), true)
    assert.equal(bundleHtml.includes('/project/raw%20footage/voice.mp3'), true)

    const bundleCssSha = (built.manifest['files/media/styles.css']?.source as { sha256: string }).sha256
    const bundleCss = blobByHash.get(bundleCssSha)?.bytes?.toString('utf8') ?? ''
    assert.equal(bundleCss.includes('project:'), false)
    assert.equal(bundleCss.includes('/project/raw%20footage/bg.png'), true)

    // Standalone HTML & CSS include project/... in preview_scope without pulling other prefixes.
    const standaloneEntry = built.manifest['files/standalone/page.html']
    const standaloneScope = standaloneEntry?.preview_scope as { prefix: string; paths: string[] }
    assert.equal(standaloneScope.prefix, 'files/standalone')
    assert.deepEqual(standaloneScope.paths, [
      'files/standalone/page.css',
      'files/standalone/page.html',
      'project/raw footage/bg.png',
    ])

    // TSX compiled preview variant rewrites project: and includes project/... in preview_scope.
    const tsxEntry = built.manifest['files/cards/view.tsx']
    const tsxPreviewSha = ((tsxEntry?.variants as Record<string, { sha256: string }>).preview).sha256
    const tsxHtml = blobByHash.get(tsxPreviewSha)?.bytes?.toString('utf8') ?? ''
    assert.equal(tsxHtml.includes('project:'), false)
    assert.equal(tsxHtml.includes('/project/raw%20footage/bg.png'), true)
    assert.deepEqual((tsxEntry?.preview_scope as { paths: string[] }).paths, [
      'files/cards/view.tsx',
      'project/raw footage/bg.png',
    ])
  } finally {
    fx.cleanup()
  }
})

test('buildShareSnapshot aborts on blocked, traversal, symlink, missing, or oversized project: refs in bundles', async () => {
  const cases: Array<{ name: string; setup: (fx: ReturnType<typeof setupTaskFixture>) => void; html: string; expectedCode: string }> = [
    {
      name: 'blocked .env file',
      setup: (fx) => { fs.writeFileSync(path.join(fx.projectDir, '.env'), 'SECRET=1') },
      html: '<img src="project:.env">',
      expectedCode: 'invalid_project_asset',
    },
    {
      name: 'blocked .key in data-color-grading',
      setup: (fx) => { fs.writeFileSync(path.join(fx.projectDir, 'private.key'), 'KEY') },
      html: '<video data-color-grading=\'{"lut":"project:private.key"}\'></video>',
      expectedCode: 'invalid_project_asset',
    },
    {
      name: 'path traversal',
      setup: (fx) => { fs.writeFileSync(path.join(fx.outsideDir, 'secret.txt'), 'secret') },
      html: '<img src="project:../outside/secret.txt">',
      expectedCode: 'invalid_project_asset',
    },
    {
      name: 'symlink escape',
      setup: (fx) => {
        fs.writeFileSync(path.join(fx.outsideDir, 'secret.png'), 'secret')
        fs.symlinkSync(path.join(fx.outsideDir, 'secret.png'), path.join(fx.projectDir, 'link.png'))
      },
      html: '<img src="project:link.png">',
      expectedCode: 'invalid_project_asset',
    },
    {
      name: 'missing project file',
      setup: () => {},
      html: '<img src="project:raw/does-not-exist.png">',
      expectedCode: 'missing_project_asset',
    },
  ]

  for (const tc of cases) {
    const fx = setupTaskFixture('<Asset bundle="asset:media/" label="Bundle" />')
    try {
      tc.setup(fx)
      fs.mkdirSync(path.join(fx.assetsDir, 'media'), { recursive: true })
      fs.writeFileSync(path.join(fx.assetsDir, 'media', 'index.html'), `<!doctype html><html><body>${tc.html}</body></html>`)
      await assert.rejects(
        () => buildShareSnapshot({ projectDir: fx.projectDir, taskNumber: 12, scratchDir: fx.scratchDir }),
        (error: unknown) => error instanceof SnapshotBuildError && error.code === tc.expectedCode,
        `expected ${tc.expectedCode} for ${tc.name}`,
      )
    } finally {
      fx.cleanup()
    }
  }

  // Over-100 MiB project asset enforces share_too_large.
  const fx = setupTaskFixture('<Asset bundle="asset:media/" label="Bundle" />')
  try {
    const bigFile = path.join(fx.projectDir, 'huge.bin')
    const fd = fs.openSync(bigFile, 'w')
    fs.ftruncateSync(fd, SHARE_FILE_MAX_BYTES + 1)
    fs.closeSync(fd)
    fs.mkdirSync(path.join(fx.assetsDir, 'media'), { recursive: true })
    fs.writeFileSync(path.join(fx.assetsDir, 'media', 'index.html'), '<!doctype html><html><body><img src="project:huge.bin"></body></html>')
    await assert.rejects(
      () => buildShareSnapshot({ projectDir: fx.projectDir, taskNumber: 12, scratchDir: fx.scratchDir }),
      (error: unknown) => error instanceof SnapshotBuildError && error.code === 'share_too_large',
    )
  } finally {
    fx.cleanup()
  }
})

test('buildShareSnapshot rewrites Motion project: refs (preserving <style> query &) and allows 0-byte files', async () => {
  const fx = setupTaskFixture([
    '<Asset src="asset:motion/index.html" frame="motion" label="Motion" />',
    '<Asset bundle="asset:empty-bundle/" label="Bundle With Empty" />',
  ].join('\n\n'))

  try {
    fs.mkdirSync(path.join(fx.projectDir, 'brand'), { recursive: true })
    fs.writeFileSync(path.join(fx.projectDir, 'brand', 'logo.png'), Buffer.from('png-logo'))

    fs.mkdirSync(path.join(fx.assetsDir, 'motion', 'scenes'), { recursive: true })
    fs.writeFileSync(
      path.join(fx.assetsDir, 'motion', 'index.html'),
      `<!doctype html>
<html>
<head>
  <style>.hero { background-image: url("project:brand/logo.png?w=100&h=100"); }</style>
</head>
<body>
  <div id="root" data-composition-id="main" data-root="true" data-start="0" data-duration="2" data-width="1920" data-height="1080" data-fps="30">
    <img src="project:brand/logo.png?w=100&amp;h=100" />
    <div data-composition-id="intro" data-composition-src="scenes/intro.html" data-start="0" data-duration="1"></div>
  </div>
  <script>window.__timelines = window.__timelines || {}; window.__timelines.main = gsap.timeline({ paused: true }).to('#root', { opacity: 1, duration: 2 });</script>
</body>
</html>`,
    )
    fs.writeFileSync(
      path.join(fx.assetsDir, 'motion', 'scenes', 'intro.html'),
      `<!doctype html>
<html><body>
  <div id="intro" data-composition-id="intro" data-start="0" data-duration="1" data-width="1920" data-height="1080" data-fps="30">
    <img src="project:brand/logo.png" />
  </div>
  <script>window.__timelines = window.__timelines || {}; window.__timelines.intro = gsap.timeline({ paused: true }).to('#intro', { opacity: 1, duration: 1 });</script>
</body></html>`,
    )

    fs.mkdirSync(path.join(fx.assetsDir, 'empty-bundle'), { recursive: true })
    fs.writeFileSync(
      path.join(fx.assetsDir, 'empty-bundle', 'index.html'),
      '<!doctype html><html><head><link rel="stylesheet" href="empty.css"></head><body>ok</body></html>',
    )
    fs.writeFileSync(path.join(fx.assetsDir, 'empty-bundle', 'empty.css'), '')

    const built = await buildShareSnapshot({
      projectDir: fx.projectDir,
      taskNumber: 12,
      scratchDir: fx.scratchDir,
    })

    const blobByHash = new Map(built.blobs.map(b => [b.sha256, b]))
    const motionEntry = built.manifest['files/motion/index.html']
    assert.ok(motionEntry)
    const previewSha = (motionEntry.variants as Record<string, { sha256: string }>).preview.sha256
    const motionHtml = blobByHash.get(previewSha)?.bytes?.toString('utf8') ?? ''
    assert.equal(motionHtml.includes('project:'), false)
    assert.equal(motionHtml.includes('url("/project/brand/logo.png?w=100&h=100")'), true, motionHtml)
    assert.match(motionHtml, /<img[^>]+src="\/project\/brand\/logo\.png\?w=100(?:&amp;|&)h=100"/, motionHtml)
    assert.equal((motionEntry.preview_scope as { paths: string[] }).paths.includes('project/brand/logo.png'), true)

    const emptyCssEntry = built.manifest['files/empty-bundle/empty.css']
    assert.ok(emptyCssEntry)
    assert.equal((emptyCssEntry.source as { size: number }).size, 0)
    const emptySha = (emptyCssEntry.source as { sha256: string }).sha256
    assert.equal(emptySha, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    assert.equal(blobByHash.get(emptySha)?.size, 0)
  } finally {
    fx.cleanup()
  }
})

test('performSnapshot records failed state on non-retryable 4xx commit error to stop retry loops', async () => {
  const commitBodies: unknown[] = []
  const controller = new AbortController()
  const claim = {
    id: 'snp_01test000000000000000000',
    share_link_id: 'shr_01test000000000000000000',
    task_id: 'task_01test000000000000000000',
    project_id: 'prj_01test000000000000000000',
    task_number: 12,
    card_path: 'todo/12-demo.md',
    version: 1,
    lease_expires_at: new Date(Date.now() + 120_000).toISOString(),
  }

  await performSnapshot('machine-1', claim, controller, {
    findProjectDir: async () => '/tmp/demo',
    buildSnapshot: async () => ({
      card_body: '# Demo',
      preview_names: {},
      manifest: {},
      blobs: [],
      total_bytes: 0,
    }),
    commitShareSnapshot: async (_id, body) => {
      commitBodies.push(body)
      if (!('error' in body)) {
        return { ok: false, status: 400, code: 'bad_request', error: 'Invalid manifest.' }
      }
      return { ok: true, value: { snapshot: { id: claim.id, state: 'failed' } } }
    },
  })

  assert.equal(commitBodies.length, 2)
  assert.deepEqual(commitBodies[1], { error: { code: 'bad_request', message: 'Invalid manifest.' } })
})

test('buildShareSnapshot resolves relative subresources under project: HTML/Markdown and blocks sensitive relative escapes', async () => {
  const fx = setupTaskFixture([
    '<Asset src="project:docs/report.html" label="Project HTML" />',
    '<Asset src="project:docs/guide.md" label="Project Markdown" />',
  ].join('\n\n'))

  try {
    fs.mkdirSync(path.join(fx.projectDir, 'docs', 'img'), { recursive: true })
    fs.mkdirSync(path.join(fx.projectDir, 'shared'), { recursive: true })
    fs.writeFileSync(
      path.join(fx.projectDir, 'docs', 'report.html'),
      '<!doctype html><html><head><link rel="stylesheet" href="../shared/theme.css"></head><body><img src="img/chart.png"></body></html>',
    )
    fs.writeFileSync(
      path.join(fx.projectDir, 'shared', 'theme.css'),
      'body { background: url("bg.png"); }\n',
    )
    fs.writeFileSync(path.join(fx.projectDir, 'shared', 'bg.png'), Buffer.from('bg-png'))
    fs.writeFileSync(path.join(fx.projectDir, 'docs', 'img', 'chart.png'), Buffer.from('chart-png'))
    fs.writeFileSync(path.join(fx.projectDir, 'docs', 'guide.md'), '# Guide\n\n![Chart](img/chart.png)\n')

    const built = await buildShareSnapshot({
      projectDir: fx.projectDir,
      taskNumber: 12,
      scratchDir: fx.scratchDir,
    })

    const htmlEntry = built.manifest['project/docs/report.html']
    assert.ok(htmlEntry)
    assert.deepEqual((htmlEntry.preview_scope as { paths: string[] }).paths, [
      'project/docs/img/chart.png',
      'project/docs/report.html',
      'project/shared/bg.png',
      'project/shared/theme.css',
    ])
    assert.ok(built.manifest['project/docs/guide.md']?.source)
    assert.ok(built.manifest['project/docs/img/chart.png']?.source)
    assert.ok(built.manifest['project/shared/bg.png']?.source)

    // Relative escape into a blocked .env file must never enter manifest, preview_scope, or blobs.
    fs.writeFileSync(path.join(fx.projectDir, '.env'), 'SECRET=1')
    fs.writeFileSync(
      path.join(fx.projectDir, 'docs', 'report.html'),
      '<!doctype html><html><body><img src="../.env"></body></html>',
    )
    const blocked = await buildShareSnapshot({ projectDir: fx.projectDir, taskNumber: 12, scratchDir: fx.scratchDir })
    assert.equal(blocked.manifest['project/.env'], undefined)
    const blockedScope = (blocked.manifest['project/docs/report.html']?.preview_scope as { paths: string[] } | undefined)?.paths ?? []
    assert.equal(blockedScope.includes('project/.env'), false)
    assert.equal(blocked.blobs.some(b => b.file?.endsWith('.env')), false)
  } finally {
    fx.cleanup()
  }
})

test('offline snapshot overlay HTML project: audio and archived board relative paths resolve in Previews', async () => {
  const fx = setupTaskFixture([
    '<Asset src="asset:clip.mp4" overlay="asset:overlay.html" label="Video" />',
    '<Asset src="shared-note.md" label="Board Note" />',
    '<Asset src="../specs/ref.png" label="Board Spec" />',
  ].join('\n\n'))

  try {
    // Move the card into .archive/ to simulate an archived task.
    const boardDir = path.join(fx.projectDir, '.akb', 'kanban')
    fs.mkdirSync(path.join(boardDir, '.archive'), { recursive: true })
    fs.mkdirSync(path.join(boardDir, 'specs'), { recursive: true })
    fs.renameSync(path.join(boardDir, 'todo', '12-demo.md'), path.join(boardDir, '.archive', '12-demo.md'))
    fs.writeFileSync(path.join(boardDir, 'todo', 'shared-note.md'), '# Shared Note\n')
    fs.writeFileSync(path.join(boardDir, 'specs', 'ref.png'), Buffer.from('ref-png'))

    fs.mkdirSync(path.join(fx.projectDir, 'audio raw'), { recursive: true })
    const audioBytes = Buffer.from('fake-mp3-audio-bytes')
    fs.writeFileSync(path.join(fx.projectDir, 'audio raw', 'dub 01.mp3'), audioBytes)
    fs.writeFileSync(path.join(fx.assetsDir, 'clip.mp4'), Buffer.from('mp4-bytes'))
    fs.writeFileSync(
      path.join(fx.assetsDir, 'overlay.html'),
      '<!doctype html><html><body><audio src="project:audio raw/dub 01.mp3" data-overlay-start="0" data-overlay-end="3"></audio></body></html>',
    )

    const built = await buildShareSnapshot({
      projectDir: fx.projectDir,
      taskNumber: 12,
      cardPath: '.archive/12-demo.md',
      scratchDir: fx.scratchDir,
      deps: {
        checkMediaTools: async () => ({ ffmpeg: true, ffprobe: true }),
        probeMediaFile: async () => ({
          kind: 'video',
          duration: 3,
          size: 9,
          width: 640,
          height: 360,
          bitrate: 500_000,
          codec: { video: 'h264', audio: 'aac' },
          pixFmt: 'yuv420p',
          formatNames: ['mp4'],
          nativeCompatible: true,
          uncompressedAudio: false,
        }),
      },
    })

    // Archived task relative board paths align with cardAssetPath (`board/todo/...` and `board/specs/...`).
    assert.ok(built.manifest['board/todo/shared-note.md']?.source)
    assert.ok(built.manifest['board/specs/ref.png']?.source)
    assert.ok(built.manifest['project/audio raw/dub 01.mp3']?.source)

    const blobByHash = new Map(built.blobs.map(b => [b.sha256, b]))
    const readFile = async (url: string): Promise<Blob> => {
      const parsed = new URL(url, 'https://share.example')
      const assetPath = parsed.searchParams.get('path') ?? ''
      const entry = built.manifest[assetPath] as {
        source: { sha256: string; content_type: string }
        variants: Record<string, { sha256: string; content_type?: string }>
        default_variant?: string
      } | undefined
      assert.ok(entry, `missing manifest entry for ${assetPath}`)
      const variant = entry.variants[entry.default_variant ?? 'original']!
      const blob = blobByHash.get(variant.sha256)!
      const data = blob.bytes ?? fs.readFileSync(blob.file!)
      return new Blob([new Uint8Array(data)], { type: variant.content_type ?? entry.source.content_type })
    }

    const previews = new Previews(
      {
        card: {
          path: '.archive/12-demo.md',
          pathAssets: { revision: 1, entries: built.manifest as never },
        },
        artifacts: [],
      },
      {
        component: null,
        canSave: false,
        saved: () => {},
        assetRoute: 'https://share.example/v1/shared/tok',
      },
      {
        copy: {
          card: {
            mockup: { missing: () => '', undrawn: () => '', previewFailed: '' },
            compare: { nested: '' },
            save: { invalid: '', tooLarge: '', closed: '', refused: '', offline: '', failed: '' },
          },
        },
        locale: 'en',
        errorCode: () => '',
        saveVersion: async () => ({ version: 1 }),
        readFile,
        readYaml: () => null,
        readYamlDocument: () => ({ contents: null, errors: [], getIn: () => null, toJS: () => null }),
        accessAsset: async (url) => {
          const parsed = new URL(url, 'https://share.example')
          const assetPath = parsed.searchParams.get('path') ?? ''
          const entry = built.manifest[assetPath] as {
            source: { sha256: string; content_type: string; size: number }
            variants: Record<string, { sha256: string; content_type?: string; size?: number }>
            default_variant?: string
          }
          const v = entry.variants[entry.default_variant ?? 'original']!
          return {
            candidates: [{
              source: 'cloud',
              variant: entry.default_variant ?? 'original',
              state: 'ready',
              url,
              content_type: v.content_type ?? entry.source.content_type,
              size: v.size ?? entry.source.size,
            }],
          }
        },
      },
    )

    assert.ok(previews.refOfSrc('shared-note.md'))
    assert.ok(previews.refOfSrc('../specs/ref.png'))

    const loadOverlay = previews.videoOverlayOfSrc('asset:overlay.html')
    assert.ok(loadOverlay)
    const overlay = await loadOverlay()
    assert.ok(overlay)
    assert.equal(overlay.html.includes('/project/audio%20raw/dub%2001.mp3'), true)
    const reader = overlay.audioOfSrc('/project/audio%20raw/dub%2001.mp3')
    assert.ok(reader, 'expected videoOverlayOfSrc to resolve rewritten /project/... audio')
    const decoded = Buffer.from(await reader(new AbortController().signal))
    assert.deepEqual(decoded, audioBytes)
  } finally {
    fx.cleanup()
  }
})

test('buildShareSnapshot deduplicates repeated video/Office references, skips video transcode for audio-only mp4, and rejects oversized Office files cleanly', async () => {
  const fx = setupTaskFixture([
    '<Asset src="asset:page/index.html" label="Page" />',
    '<Asset src="project:raw/clip.mov" label="Direct Video" />',
    '<Asset src="project:docs/deck.pptx" label="Deck 1" />',
    '<Asset src="project:docs/deck.pptx#page=2" label="Deck 2" />',
    '<Asset src="project:raw/voice-only.mp4" label="Audio Only MP4" />',
  ].join('\n\n'))

  try {
    fs.mkdirSync(path.join(fx.assetsDir, 'page'), { recursive: true })
    fs.mkdirSync(path.join(fx.projectDir, 'raw'), { recursive: true })
    fs.mkdirSync(path.join(fx.projectDir, 'docs'), { recursive: true })
    fs.writeFileSync(
      path.join(fx.assetsDir, 'page', 'index.html'),
      '<!doctype html><html><body><video src="project:raw/clip.mov"></video></body></html>',
    )
    fs.writeFileSync(path.join(fx.projectDir, 'raw', 'clip.mov'), Buffer.from('raw-mov'))
    fs.writeFileSync(path.join(fx.projectDir, 'raw', 'voice-only.mp4'), Buffer.from('audio-only-mp4'))
    fs.writeFileSync(path.join(fx.projectDir, 'docs', 'deck.pptx'), Buffer.from('pptx-bytes'))

    let transcodeCalls = 0
    let officeCalls = 0
    const built = await buildShareSnapshot({
      projectDir: fx.projectDir,
      taskNumber: 12,
      scratchDir: fx.scratchDir,
      deps: {
        checkMediaTools: async () => ({ ffmpeg: true, ffprobe: true }),
        probeMediaFile: async (file) => file.endsWith('voice-only.mp4')
          ? {
              kind: 'audio',
              duration: 5,
              size: 14,
              width: 0,
              height: 0,
              bitrate: 128_000,
              codec: { video: null, audio: 'aac' },
              pixFmt: null,
              formatNames: ['mp4'],
              nativeCompatible: false,
              uncompressedAudio: false,
            }
          : {
              kind: 'video',
              duration: 5,
              size: 7,
              width: 1920,
              height: 1080,
              bitrate: 4_000_000,
              codec: { video: 'hevc', audio: 'aac' },
              pixFmt: 'yuv420p',
              formatNames: ['mov'],
              nativeCompatible: false,
              uncompressedAudio: false,
            },
        transcodeVideoToMp4: async (_src, outFile) => {
          transcodeCalls++
          // Simulate non-deterministic output bytes per invocation to prove deduplication prevents double blobs/billing.
          fs.writeFileSync(outFile, Buffer.from(`transcoded-${transcodeCalls}`))
        },
        officeAvailable: async () => true,
        renderOfficePdf: async () => {
          officeCalls++
          return Buffer.from(`%PDF-1.4-${officeCalls}`)
        },
      },
    })

    assert.equal(transcodeCalls, 1)
    assert.equal(officeCalls, 1)
    const uniqueBlobTotal = built.blobs.reduce((sum, b) => sum + b.size, 0)
    assert.equal(built.total_bytes, uniqueBlobTotal)
    assert.equal(built.manifest['project/raw/voice-only.mp4']?.default_variant, 'original')

    // Over-100 MiB Office document fails with share_too_large before reading whole file into memory.
    const bigDeck = path.join(fx.projectDir, 'docs', 'huge.pptx')
    const fd = fs.openSync(bigDeck, 'w')
    fs.ftruncateSync(fd, SHARE_FILE_MAX_BYTES + 1)
    fs.closeSync(fd)
    fs.writeFileSync(
      path.join(fx.projectDir, '.akb', 'kanban', 'todo', '12-demo.md'),
      '---\ntitle: Demo\nstatus: waiting_review\n---\n\n<Asset src="project:docs/huge.pptx" />\n',
    )
    let hugeOfficeInvoked = false
    await assert.rejects(
      () => buildShareSnapshot({
        projectDir: fx.projectDir,
        taskNumber: 12,
        scratchDir: fx.scratchDir,
        deps: {
          officeAvailable: async () => true,
          renderOfficePdf: async () => {
            hugeOfficeInvoked = true
            return Buffer.from('%PDF')
          },
        },
      }),
      (error: unknown) => error instanceof SnapshotBuildError && error.code === 'share_too_large',
    )
    assert.equal(hugeOfficeInvoked, false)
  } finally {
    fx.cleanup()
  }
})

test('performSnapshot short-circuits ready multipart parts, retries once on 409 reset, and avoids commitError on retryable upload failures', async () => {
  const blobHash = 'e'.repeat(64)
  const blobBytes = Buffer.alloc(12, 0x42)
  const makeClaim = () => ({
    id: 'snp_01mp00000000000000000000',
    share_link_id: 'shr_01mp00000000000000000000',
    task_id: 'task_01mp000000000000000000',
    project_id: 'prj_01mp000000000000000000',
    task_number: 12,
    card_path: 'todo/12-demo.md',
    version: 1,
    lease_expires_at: new Date(Date.now() + 120_000).toISOString(),
  })
  const builtSnapshot = {
    card_body: '# Demo',
    preview_names: {},
    manifest: {},
    blobs: [{ sha256: blobHash, size: blobBytes.byteLength, content_type: 'video/mp4', bytes: blobBytes }],
    total_bytes: blobBytes.byteLength,
  }
  const multipartMissing = {
    sha256: blobHash,
    state: 'missing' as const,
    upload: {
      method: 'POST' as const,
      url: `/v1/runner/share-snapshots/blobs/${blobHash}/complete`,
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
      parts: {
        count: 2,
        size: 6,
        url: `/v1/runner/share-snapshots/blobs/${blobHash}/parts/{part}`,
      },
    },
  }

  // 1. Part 1 returns ready -> skips part 2 and /complete, commits snapshot cleanly.
  const putUrls1: string[] = []
  let completeCalls1 = 0
  const commits1: unknown[] = []
  await performSnapshot('machine-1', makeClaim(), new AbortController(), {
    findProjectDir: async () => '/tmp/demo',
    buildSnapshot: async () => builtSnapshot,
    checkShareSnapshotBlobs: async () => ({ ok: true, value: { results: [multipartMissing] } }),
    putShareSnapshotBlob: async (url) => {
      putUrls1.push(url)
      return { ok: true, value: { sha256: blobHash, state: 'ready', size: blobBytes.byteLength } }
    },
    completeShareSnapshotBlob: async () => {
      completeCalls1++
      return { ok: true, value: { state: 'ready' } }
    },
    commitShareSnapshot: async (_id, body) => {
      commits1.push(body)
      return { ok: true, value: { snapshot: { id: 'snp_1', state: 'ready' } } }
    },
    retryDelaysMs: [0],
  })
  assert.deepEqual(putUrls1, [`/v1/runner/share-snapshots/blobs/${blobHash}/parts/1`])
  assert.equal(completeCalls1, 0)
  assert.equal(commits1.length, 1)
  assert.equal('error' in (commits1[0] as Record<string, unknown>), false)

  // 2. Complete returns 409 (reset) -> re-checks blob once and re-uploads parts + completes cleanly.
  let checkCalls2 = 0
  const putUrls2: string[] = []
  let completeCalls2 = 0
  const commits2: unknown[] = []
  await performSnapshot('machine-1', makeClaim(), new AbortController(), {
    findProjectDir: async () => '/tmp/demo',
    buildSnapshot: async () => builtSnapshot,
    checkShareSnapshotBlobs: async () => {
      checkCalls2++
      return { ok: true, value: { results: [multipartMissing] } }
    },
    putShareSnapshotBlob: async (url) => {
      putUrls2.push(url)
      return { ok: true, value: { part: 1, etag: '"e"' } }
    },
    completeShareSnapshotBlob: async () => {
      completeCalls2++
      if (completeCalls2 === 1) return { ok: false, status: 409, code: 'conflict', error: 'Multipart reset' }
      return { ok: true, value: { sha256: blobHash, state: 'ready', size: blobBytes.byteLength } }
    },
    commitShareSnapshot: async (_id, body) => {
      commits2.push(body)
      return { ok: true, value: { snapshot: { id: 'snp_1', state: 'ready' } } }
    },
    retryDelaysMs: [0],
  })
  assert.equal(checkCalls2, 2)
  assert.equal(putUrls2.length, 4)
  assert.equal(completeCalls2, 2)
  assert.equal(commits2.length, 1)
  assert.equal('error' in (commits2[0] as Record<string, unknown>), false)

  // 3. Retryable 503 during upload does NOT call commitError (stays reschedulable after lease expiry).
  const commits3: unknown[] = []
  await performSnapshot('machine-1', makeClaim(), new AbortController(), {
    findProjectDir: async () => '/tmp/demo',
    buildSnapshot: async () => builtSnapshot,
    checkShareSnapshotBlobs: async () => ({ ok: true, value: { results: [multipartMissing] } }),
    putShareSnapshotBlob: async () => ({ ok: false, status: 503, code: 'service_unavailable', error: 'R2 unavailable' }),
    completeShareSnapshotBlob: async () => ({ ok: true, value: { state: 'ready' } }),
    commitShareSnapshot: async (_id, body) => {
      commits3.push(body)
      return { ok: true, value: { snapshot: { id: 'snp_1', state: 'failed' } } }
    },
    retryDelaysMs: [0],
  })
  assert.equal(commits3.length, 0)
})

test('buildShareSnapshot recursively packs relative subresources of project: HTML/CSS for Native bundles and Motion previews', async () => {
  const fx = setupTaskFixture([
    '<Asset bundle="asset:app/" label="Native Bundle" />',
    '<Asset src="asset:motion/index.html" frame="motion" label="Motion Preview" />',
  ].join('\n\n'))

  try {
    fs.mkdirSync(path.join(fx.projectDir, 'styles'), { recursive: true })
    fs.mkdirSync(path.join(fx.projectDir, 'fonts'), { recursive: true })
    fs.mkdirSync(path.join(fx.projectDir, 'embed', 'img'), { recursive: true })
    fs.mkdirSync(path.join(fx.projectDir, 'embed', 'luts'), { recursive: true })
    fs.writeFileSync(path.join(fx.projectDir, '.env'), 'TOP_SECRET=1')
    fs.writeFileSync(path.join(fx.outsideDir, 'escape.png'), Buffer.from('outside-secret'))
    fs.symlinkSync(path.join(fx.outsideDir, 'escape.png'), path.join(fx.projectDir, 'styles', 'sym.png'))

    fs.writeFileSync(path.join(fx.projectDir, 'fonts', 'inter.woff2'), Buffer.from('woff2-data'))
    fs.writeFileSync(path.join(fx.projectDir, 'styles', 'bg.png'), Buffer.from('bg-data'))
    // Cycle between theme.css <-> base.css plus blocked/missing/symlink URLs that must be skipped silently.
    fs.writeFileSync(
      path.join(fx.projectDir, 'styles', 'theme.css'),
      [
        '@import "./base.css";',
        '@font-face { font-family: Inter; src: url("../fonts/inter.woff2?v=1#iefix"), url("../fonts/missing.woff2"); }',
        '.leak { background: url("../.env"), url("sym.png"), url("../../outside/escape.png"), url("../.akb/kanban/todo/12-demo.md"); }',
      ].join('\n'),
    )
    fs.writeFileSync(
      path.join(fx.projectDir, 'styles', 'base.css'),
      '@import "theme.css";\nbody { background: url("bg.png"); }\n',
    )

    fs.writeFileSync(path.join(fx.projectDir, 'embed', 'img', 'chart.png'), Buffer.from('chart-data'))
    fs.writeFileSync(path.join(fx.projectDir, 'embed', 'app.js'), 'console.log("ok")\n')
    fs.writeFileSync(path.join(fx.projectDir, 'embed', 'luts', 'look.cube'), 'TITLE "Look"\n')
    fs.writeFileSync(
      path.join(fx.projectDir, 'embed', 'panel.html'),
      [
        '<!doctype html><html><head><link rel="stylesheet" href="../styles/theme.css"></head><body>',
        '<img src="img/chart.png">',
        '<video data-color-grading=\'{"lut":"luts/look.cube"}\'></video>',
        '<script src="app.js"></script>',
        '</body></html>',
      ].join('\n'),
    )

    fs.mkdirSync(path.join(fx.assetsDir, 'app'), { recursive: true })
    fs.writeFileSync(
      path.join(fx.assetsDir, 'app', 'index.html'),
      '<!doctype html><html><head><link rel="stylesheet" href="project:styles/theme.css"></head><body><iframe src="project:embed/panel.html"></iframe></body></html>',
    )

    fs.mkdirSync(path.join(fx.assetsDir, 'motion'), { recursive: true })
    fs.writeFileSync(
      path.join(fx.assetsDir, 'motion', 'index.html'),
      `<!doctype html>
<html>
<head><link rel="stylesheet" href="project:styles/theme.css"></head>
<body>
  <div id="root" data-composition-id="main" data-root="true" data-start="0" data-duration="2" data-width="1920" data-height="1080" data-fps="30"></div>
  <script>window.__timelines = window.__timelines || {}; window.__timelines.main = gsap.timeline({ paused: true }).to('#root', { opacity: 1, duration: 2 });</script>
</body>
</html>`,
    )

    const built = await buildShareSnapshot({
      projectDir: fx.projectDir,
      taskNumber: 12,
      scratchDir: fx.scratchDir,
    })

    // All valid transitive relative subresources are packaged in manifest & preview_scope.
    const bundleScope = (built.manifest['files/app/index.html']?.preview_scope as { paths: string[] }).paths
    for (const expected of [
      'project/styles/theme.css',
      'project/styles/base.css',
      'project/styles/bg.png',
      'project/fonts/inter.woff2',
      'project/embed/panel.html',
      'project/embed/img/chart.png',
      'project/embed/app.js',
      'project/embed/luts/look.cube',
    ]) {
      assert.ok(built.manifest[expected]?.source, `missing manifest entry for ${expected}`)
      assert.equal(bundleScope.includes(expected), true, `missing ${expected} in bundle preview_scope`)
    }

    const motionScope = (built.manifest['files/motion/index.html']?.preview_scope as { paths: string[] }).paths
    for (const expected of [
      'project/styles/theme.css',
      'project/styles/base.css',
      'project/styles/bg.png',
      'project/fonts/inter.woff2',
    ]) {
      assert.equal(motionScope.includes(expected), true, `missing ${expected} in motion preview_scope`)
    }

    // Blocked, symlink, traversal, and .akb paths never leak into manifest, scope, or blobs.
    for (const forbidden of ['project/.env', 'project/styles/sym.png', 'project/.akb/kanban/todo/12-demo.md']) {
      assert.equal(built.manifest[forbidden], undefined)
      assert.equal(bundleScope.includes(forbidden), false)
      assert.equal(motionScope.includes(forbidden), false)
    }
    assert.equal(built.blobs.some(b => b.file?.endsWith('.env') || b.file?.endsWith('escape.png') || b.file?.endsWith('12-demo.md')), false)
  } finally {
    fx.cleanup()
  }
})
