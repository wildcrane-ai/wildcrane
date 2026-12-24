// Persistent WebSocket multiplexing tunnel client to Cloud's RunnerTunnel DO (#2091).
// Serves remote read-only file requests with 64 KiB chunking, per-stream sliding-window
// backpressure, and immediate fd cleanup on CANCEL or disconnect.

import { randomUUID } from 'node:crypto'
import type { ReadStream } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import type { Readable } from 'node:stream'
import { promisify } from 'node:util'
import {
  brotliCompress,
  constants as zlibConstants,
  createBrotliCompress,
  createGzip,
  gzip,
} from 'node:zlib'

import {
  classifyTunnelLane,
  decodeFrame,
  decodeJsonPayload,
  decodeWindowUpdate,
  encodeFrame,
  encodeJsonFrame,
  FRAME_CANCEL,
  FRAME_DATA,
  FRAME_END,
  FRAME_ERROR,
  FRAME_HEADERS,
  FRAME_OPEN,
  FRAME_WINDOW_UPDATE,
  isCompressibleContentType,
  isGatewayScope,
  isGatewayView,
  isValidGatewayRelPath,
  isValidGatewayRoot,
  mergeVaryHeader,
  negotiateContentEncoding,
  TUNNEL_ALLOWED_RESPONSE_HEADERS,
  TUNNEL_CHUNK_SIZE,
  TUNNEL_COMPRESS_MIN_BYTES,
  TUNNEL_INITIAL_WINDOW,
  type GatewayView,
  type TunnelLane,
  type TunnelOpenPayload,
} from '../../shared/gateway-protocol'
import * as api from './api'
import { openGatewayFile } from './gateway-fs'

const brotliCompressAsync = promisify(brotliCompress)
const gzipAsync = promisify(gzip)

const PING_MS = 30_000
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000]
const MAX_CONCURRENT_STREAMS = 128
const SMALL_STREAM_PRIORITY_BYTES = 256 * 1024
const BULK_BUFFERED_HIGH_WATER = 4 * 1024 * 1024
const TUNNEL_CHANNEL_SPECS: ReadonlyArray<{ lane: TunnelLane; slot: number }> = [
  { lane: 'control', slot: 0 },
  { lane: 'bulk', slot: 0 },
  { lane: 'bulk', slot: 1 },
]

function weakenEtag(etag: string | undefined): string | undefined {
  if (!etag) return undefined
  return etag.startsWith('W/') ? etag : `W/${etag}`
}

async function compressBuffer(bytes: Buffer, encoding: 'br' | 'gzip'): Promise<Buffer> {
  if (encoding === 'br') {
    return await brotliCompressAsync(bytes, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
        [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: bytes.byteLength,
      },
    })
  }
  return await gzipAsync(bytes, { level: 6 })
}

interface ActiveStream {
  streamId: number
  window: number
  priority: 0 | 1
  closed: boolean
  headersSent: boolean
  abort: AbortController
  handle?: FileHandle
  readStream?: ReadStream
  outStream?: Readable
  pending: Uint8Array[]
  eof: boolean
  flush: () => void
  cancel: () => void
}

export interface Tunnel {
  close(): void
}

export interface TunnelSessionOptions {
  projectDirs?: () => string[]
}

/** Attach the binary multiplexing protocol to an open WebSocket (also used in tests). */
export function attachTunnelSession(ws: WebSocket, options: TunnelSessionOptions = {}): {
  handleMessage: (data: ArrayBuffer | Uint8Array) => void
  cleanup: () => void
} {
  const streams = new Map<number, ActiveStream>()
  let pumpScheduled = false
  let pumpTimer: ReturnType<typeof setTimeout> | null = null
  let rrCursor = 0

  const safeSend = (frame: Uint8Array): boolean => {
    if (ws.readyState !== WebSocket.OPEN) return false
    try {
      ws.send(frame)
      return true
    } catch {
      return false
    }
  }

  const cleanup = () => {
    if (pumpTimer) {
      clearTimeout(pumpTimer)
      pumpTimer = null
    }
    pumpScheduled = false
    for (const stream of [...streams.values()]) stream.cancel()
    streams.clear()
  }

  const syncStreamFlow = (state: ActiveStream) => {
    if (state.closed) return
    if (state.eof && state.pending.length === 0) {
      safeSend(encodeFrame(state.streamId, FRAME_END))
      state.cancel()
      return
    }
    const activeStream = state.outStream ?? state.readStream
    if (activeStream) {
      if (state.window > 0 && state.pending.length === 0) activeStream.resume()
      else activeStream.pause()
    }
  }

  const sendOneChunk = (state: ActiveStream): boolean => {
    if (state.closed || state.pending.length === 0 || state.window <= 0) return false
    const head = state.pending[0]!
    const take = Math.min(head.byteLength, TUNNEL_CHUNK_SIZE, state.window)
    const slice = take === head.byteLength ? state.pending.shift()! : head.subarray(0, take)
    if (take < head.byteLength) state.pending[0] = head.subarray(take)
    state.window -= slice.byteLength
    if (!safeSend(encodeFrame(state.streamId, FRAME_DATA, slice))) {
      state.cancel()
      return false
    }
    syncStreamFlow(state)
    return true
  }

  const drainStreams = () => {
    pumpScheduled = false
    if (pumpTimer) {
      clearTimeout(pumpTimer)
      pumpTimer = null
    }
    if (ws.readyState !== WebSocket.OPEN) return

    let sentAny = true
    let chunksThisTick = 0
    while (sentAny && chunksThisTick < 64) {
      sentAny = false
      const highReady: ActiveStream[] = []
      const bulkReady: ActiveStream[] = []
      for (const s of streams.values()) {
        if (s.closed || !s.headersSent) continue
        if (s.pending.length > 0 && s.window > 0) {
          if (s.priority === 0) highReady.push(s)
          else bulkReady.push(s)
        } else if (s.eof && s.pending.length === 0) {
          syncStreamFlow(s)
        }
      }

      if (highReady.length > 0) {
        for (const s of highReady) {
          if (sendOneChunk(s)) {
            sentAny = true
            chunksThisTick++
          }
        }
        continue
      }

      if (bulkReady.length > 0) {
        const buffered = typeof ws.bufferedAmount === 'number' ? ws.bufferedAmount : 0
        if (buffered > BULK_BUFFERED_HIGH_WATER) {
          pumpTimer = setTimeout(drainStreams, 10)
          pumpTimer.unref?.()
          return
        }
        const start = rrCursor % bulkReady.length
        rrCursor = (start + 1) % bulkReady.length
        for (let i = 0; i < bulkReady.length; i++) {
          const s = bulkReady[(start + i) % bulkReady.length]!
          if (sendOneChunk(s)) {
            sentAny = true
            chunksThisTick++
            break
          }
        }
      }
    }

    // Reschedule if more data remains ready to send.
    for (const s of streams.values()) {
      if (!s.closed && s.headersSent && ((s.pending.length > 0 && s.window > 0) || (s.eof && s.pending.length === 0))) {
        scheduleFlush()
        return
      }
    }
  }

  const scheduleFlush = () => {
    if (pumpScheduled || pumpTimer) return
    pumpScheduled = true
    queueMicrotask(drainStreams)
  }

  const sendError = (streamId: number, status: number, code: string, message: string) => {
    safeSend(encodeJsonFrame(streamId, FRAME_ERROR, { status, code, message }))
  }

  const handleOpen = async (streamId: number, payload: TunnelOpenPayload | null) => {
    if (!payload
      || (payload.method !== 'GET' && payload.method !== 'HEAD')
      || typeof payload.project !== 'string'
      || typeof payload.task !== 'string'
      || !Number.isSafeInteger(payload.task_number)
      || !isGatewayScope(payload.scope)
      || typeof payload.path !== 'string'
      || !isValidGatewayRelPath(payload.path)) {
      return sendError(streamId, 400, 'bad_request', 'Invalid tunnel open request.')
    }
    let view: GatewayView | undefined
    if (payload.view !== undefined) {
      if (!isGatewayView(payload.view)) {
        return sendError(streamId, 400, 'bad_request', 'Invalid gateway view parameter.')
      }
      view = payload.view
    }
    let seg: number | undefined
    if (view === 'hls-segment') {
      if (typeof payload.seg !== 'number' || !Number.isSafeInteger(payload.seg) || payload.seg < 0) {
        return sendError(streamId, 400, 'bad_request', 'Invalid HLS segment index.')
      }
      seg = payload.seg
    }
    let rev: number | null = null
    if (payload.rev !== undefined && payload.rev !== null) {
      if (typeof payload.rev !== 'number' || !Number.isSafeInteger(payload.rev) || payload.rev < 0) {
        return sendError(streamId, 400, 'bad_request', 'Invalid revision parameter.')
      }
      rev = payload.rev
    }
    const isSandbox = payload.sandbox === true
    const motion = isSandbox && !view && payload.motion === true
    const rawRoot = motion && payload.root !== undefined && payload.root !== null ? payload.root : null
    if (rawRoot !== null && (typeof rawRoot !== 'string' || !isValidGatewayRoot(rawRoot) || ((payload.scope === 'project' || payload.scope === 'board') && rawRoot === '.'))) {
      return sendError(streamId, 400, 'bad_request', 'Invalid motion root parameter.')
    }
    if (streams.size >= MAX_CONCURRENT_STREAMS) {
      return sendError(streamId, 503, 'too_many_streams', 'Runner tunnel is busy.')
    }
    if (streams.has(streamId)) {
      return sendError(streamId, 400, 'duplicate_stream', 'Duplicate stream id.')
    }

    const initialWindow = typeof payload.window === 'number' && Number.isSafeInteger(payload.window) && payload.window > 0
      ? Math.min(payload.window, 16 * 1024 * 1024)
      : TUNNEL_INITIAL_WINDOW

    const lane = classifyTunnelLane(payload)
    const abort = new AbortController()
    const state: ActiveStream = {
      streamId,
      window: initialWindow,
      priority: lane === 'control' ? 0 : 1,
      closed: false,
      headersSent: false,
      abort,
      pending: [],
      eof: false,
      flush: () => {},
      cancel: () => {
        if (state.closed) return
        state.closed = true
        abort.abort()
        streams.delete(streamId)
        state.pending.length = 0
        if (state.outStream && state.outStream !== state.readStream) state.outStream.destroy()
        state.readStream?.destroy()
        const h = state.handle
        state.handle = undefined
        if (h) void h.close().catch(() => {})
      },
    }
    streams.set(streamId, state)

    try {
      const result = await openGatewayFile({
        method: payload.method,
        project: payload.project,
        task: payload.task,
        taskNumber: payload.task_number,
        scope: payload.scope,
        relPath: payload.path,
        sandbox: isSandbox,
        motion,
        root: rawRoot,
        versionParam: payload.v ?? null,
        view,
        seg,
        rev,
        transport: payload.transport === 'local' ? 'local' : 'tunnel',
        signal: abort.signal,
        headers: {
          range: payload.headers?.range ?? null,
          'if-range': payload.headers?.['if-range'] ?? null,
          'if-none-match': payload.headers?.['if-none-match'] ?? null,
        },
        projectDirs: options.projectDirs,
      })

      if (state.closed) {
        if (result.ok && result.file) await result.file.close().catch(() => {})
        return
      }

      if (!result.ok) {
        if (result.retryAfter !== undefined) {
          const body = Buffer.from(JSON.stringify({ error: { code: result.code, message: result.message } }), 'utf8')
          const headers: Record<string, string> = {
            'content-type': 'application/json; charset=utf-8',
            'content-length': String(body.byteLength),
            'cache-control': 'private, no-store',
            'retry-after': String(result.retryAfter),
          }
          state.headersSent = true
          if (safeSend(encodeJsonFrame(streamId, FRAME_HEADERS, { status: result.status, headers }))) {
            if (payload.method !== 'HEAD') safeSend(encodeFrame(streamId, FRAME_DATA, body))
            safeSend(encodeFrame(streamId, FRAME_END))
          }
          state.cancel()
          return
        }
        state.cancel()
        sendError(streamId, result.status, result.code, result.message)
        return
      }

      // Bind the open descriptor immediately so any early exit or thrown error closes it via state.cancel().
      if (result.file) state.handle = result.file

      const filteredHeaders: Record<string, string> = {}
      for (const [name, value] of Object.entries(result.headers)) {
        const lower = name.toLowerCase()
        if (TUNNEL_ALLOWED_RESPONSE_HEADERS.has(lower)) filteredHeaders[lower] = value
      }

      const contentType = filteredHeaders['content-type'] ?? ''
      const contentLength = result.bytes
        ? result.bytes.byteLength
        : Number(filteredHeaders['content-length'] ?? 0)
      const shouldCompress = result.hasBody
        && result.status === 200
        && !result.range
        && !filteredHeaders['content-encoding']
        && contentLength >= TUNNEL_COMPRESS_MIN_BYTES
        && isCompressibleContentType(contentType)
      const encoding = shouldCompress
        ? negotiateContentEncoding(payload.headers?.['accept-encoding'])
        : null

      let bodyBytes = result.bytes
      let streamEncoding: 'br' | 'gzip' | null = null
      if (encoding && bodyBytes) {
        try {
          const compressed = await compressBuffer(bodyBytes, encoding)
          if (state.closed) return
          if (compressed.byteLength < bodyBytes.byteLength) {
            bodyBytes = compressed
            filteredHeaders['content-encoding'] = encoding
            filteredHeaders['content-length'] = String(compressed.byteLength)
            delete filteredHeaders['accept-ranges']
            const weak = weakenEtag(filteredHeaders.etag)
            if (weak) filteredHeaders.etag = weak
            filteredHeaders.vary = mergeVaryHeader(filteredHeaders.vary, 'Accept-Encoding')
          }
        } catch {
          // Fall back to uncompressed body on zlib error.
        }
      } else if (encoding && result.file) {
        streamEncoding = encoding
        filteredHeaders['content-encoding'] = encoding
        delete filteredHeaders['content-length']
        delete filteredHeaders['accept-ranges']
        const weak = weakenEtag(filteredHeaders.etag)
        if (weak) filteredHeaders.etag = weak
        filteredHeaders.vary = mergeVaryHeader(filteredHeaders.vary, 'Accept-Encoding')
      }

      const finalSize = bodyBytes ? bodyBytes.byteLength : contentLength
      if (finalSize > 0 && finalSize <= SMALL_STREAM_PRIORITY_BYTES) {
        state.priority = 0
      }

      state.headersSent = true
      if (!safeSend(encodeJsonFrame(streamId, FRAME_HEADERS, { status: result.status, headers: filteredHeaders }))) {
        state.cancel()
        return
      }

      if (!result.hasBody) {
        safeSend(encodeFrame(streamId, FRAME_END))
        state.cancel()
        return
      }

      const flushPending = () => {
        if (state.closed) return
        if (state.eof && state.pending.length === 0) {
          syncStreamFlow(state)
          return
        }
        const activeStream = state.outStream ?? state.readStream
        if (activeStream) {
          if (state.window > 0 && state.pending.length === 0) activeStream.resume()
          else activeStream.pause()
        }
        if (state.pending.length > 0 && state.window > 0) {
          scheduleFlush()
        }
      }
      state.flush = flushPending

      if (bodyBytes) {
        state.pending.push(bodyBytes)
        state.eof = true
        flushPending()
        return
      }

      if (result.file) {
        state.handle = result.file
        const readStream = result.file.createReadStream(
          result.range
            ? { start: result.range.offset, end: result.range.offset + result.range.length - 1, highWaterMark: TUNNEL_CHUNK_SIZE, autoClose: false }
            : { start: 0, highWaterMark: TUNNEL_CHUNK_SIZE, autoClose: false },
        )
        state.readStream = readStream
        let outStream: Readable = readStream
        if (streamEncoding) {
          const compressor = streamEncoding === 'br'
            ? createBrotliCompress({
                params: {
                  [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
                  [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
                  ...(contentLength > 0 ? { [zlibConstants.BROTLI_PARAM_SIZE_HINT]: contentLength } : {}),
                },
              })
            : createGzip({ level: 6 })
          readStream.once('error', () => {
            if (state.closed) return
            sendError(streamId, 500, 'read_failed', 'Failed reading local file.')
            state.cancel()
          })
          readStream.pipe(compressor)
          outStream = compressor
        }
        state.outStream = outStream
        outStream.on('data', (chunk: string | Buffer) => {
          if (state.closed) return
          const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
          if (buf.byteLength > 0) state.pending.push(buf)
          flushPending()
        })
        outStream.once('end', () => {
          if (state.closed) return
          state.eof = true
          flushPending()
        })
        outStream.once('error', () => {
          if (state.closed) return
          sendError(streamId, 500, 'read_failed', 'Failed reading local file.')
          state.cancel()
        })
      } else {
        safeSend(encodeFrame(streamId, FRAME_END))
        state.cancel()
      }
    } catch {
      if (!state.closed) {
        sendError(streamId, 500, 'internal_error', 'Failed to serve file over tunnel.')
        state.cancel()
      }
    }
  }

  const handleMessage = (data: ArrayBuffer | Uint8Array) => {
    const frame = decodeFrame(data)
    if (!frame) return
    if (frame.type === FRAME_OPEN) {
      void handleOpen(frame.streamId, decodeJsonPayload<TunnelOpenPayload>(frame.payload))
      return
    }
    const stream = streams.get(frame.streamId)
    if (!stream) return
    if (frame.type === FRAME_WINDOW_UPDATE) {
      const inc = decodeWindowUpdate(frame.payload)
      if (inc) {
        stream.window += inc
        stream.flush()
      }
      return
    }
    if (frame.type === FRAME_CANCEL) {
      stream.cancel()
    }
  }

  return { handleMessage, cleanup }
}

function keepTunnelChannel(
  machineId: string,
  gen: string,
  lane: TunnelLane,
  slot: number,
  pingMs: number,
  onConnected?: () => void,
): Tunnel {
  let closed = false
  let ws: WebSocket | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let attempts = 0

  const retry = () => {
    if (closed) return
    timer = setTimeout(
      open,
      Math.min(30_000, BACKOFF_MS[Math.min(attempts++, BACKOFF_MS.length - 1)]! * (0.8 + Math.random() * 0.4)),
    )
    timer.unref?.()
  }

  const open = async () => {
    timer = null
    const socket = await api.openTunnel(machineId, { gen, lane, slot }).catch(() => null)
    if (closed) return socket?.close()
    if (!socket) return retry()
    socket.binaryType = 'arraybuffer'
    ws = socket
    const session = attachTunnelSession(socket)
    let opened = false
    let dropped = false
    let heard = Date.now()
    let ping: ReturnType<typeof setInterval> | null = null

    const drop = async () => {
      if (dropped) return
      dropped = true
      if (ping) clearInterval(ping)
      session.cleanup()
      if (ws === socket) ws = null
      try {
        socket.close()
      } catch {
        // already closed
      }
      if (closed) return
      if (!opened) {
        const route = await api.tunnelRoute(machineId)
        if (!route.ok && route.code === 'not_found') return
      }
      retry()
    }

    socket.addEventListener('open', () => {
      opened = true
      heard = Date.now()
      onConnected?.()
      ping = setInterval(() => {
        if (Date.now() - heard > pingMs * 2) return void drop()
        try {
          socket.send('ping')
        } catch {
          // closing
        }
      }, pingMs)
      ping.unref?.()
    })

    socket.addEventListener('message', async (event) => {
      heard = Date.now()
      attempts = 0
      if (typeof event.data === 'string') return // pong auto-response
      if (event.data instanceof ArrayBuffer) {
        session.handleMessage(event.data)
      } else if (ArrayBuffer.isView(event.data)) {
        session.handleMessage(new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength))
      } else if (event.data instanceof Blob) {
        session.handleMessage(await event.data.arrayBuffer())
      }
    })

    socket.addEventListener('error', () => void drop())
    socket.addEventListener('close', () => void drop())
  }

  void open()
  return {
    close: () => {
      closed = true
      if (timer) clearTimeout(timer)
      ws?.close()
    },
  }
}

export function keepTunnel(machineId: string, pingMs = PING_MS, onConnected?: () => void): Tunnel {
  const gen = randomUUID().replace(/-/g, '').slice(0, 16)
  const channels = TUNNEL_CHANNEL_SPECS.map(({ lane, slot }) =>
    keepTunnelChannel(machineId, gen, lane, slot, pingMs, onConnected),
  )
  return {
    close: () => {
      for (const ch of channels) ch.close()
    },
  }
}
