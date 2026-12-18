import * as core from '@actions/core'
import fs from 'fs'
import http from 'http'
import https from 'https'
import path from 'path'
import {URL} from 'url'

export interface DownloadWithResumeOptions {
  maxConsecutiveFailures?: number
  maxTotalAttempts?: number
  initialBackoffMs?: number
  maxBackoffMs?: number
  resumeDelayMs?: number
  inactivityTimeoutMs?: number
  maxRedirects?: number
  sleep?: (ms: number) => Promise<void>
  random?: () => number
}

interface ParsedContentRange {
  start: number
  end: number
  total?: number
}

interface SingleAttemptResult {
  done: boolean
  resetPart: boolean
  bytesAdded: number
  expectedTotal?: number
  validator?: string
  error?: Error
  retryAfterMs?: number
  nonRetryable?: boolean
}

const DEFAULT_MAX_CONSECUTIVE_FAILURES = 8
const DEFAULT_MAX_TOTAL_ATTEMPTS = 32
const DEFAULT_INITIAL_BACKOFF_MS = 2000
const DEFAULT_MAX_BACKOFF_MS = 60000
const DEFAULT_RESUME_DELAY_MS = 1000
const DEFAULT_INACTIVITY_TIMEOUT_MS = 60000
const DEFAULT_MAX_REDIRECTS = 10
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308])
const RETRYABLE_HTTP_STATUS_CODES = new Set([408, 429, 500, 502, 503, 504])

async function defaultSleep(ms: number): Promise<void> {
  await new Promise<void>(resolve => setTimeout(resolve, ms))
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`
  }
  const units = ['KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes / 1024
  let unitIndex = 0
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024
    unitIndex += 1
  }
  return `${value.toFixed(2)} ${units[unitIndex]}`
}

export function parseContentRange(
  header: string | undefined
): ParsedContentRange | undefined {
  if (!header) {
    return undefined
  }
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.trim())
  if (!match) {
    return undefined
  }
  const start = Number(match[1])
  const end = Number(match[2])
  const total = match[3] === '*' ? undefined : Number(match[3])
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start > end ||
    (total !== undefined && (!Number.isSafeInteger(total) || end >= total))
  ) {
    return undefined
  }
  return {start, end, total}
}

export function parseUnsatisfiedRangeTotal(
  header: string | undefined
): number | undefined {
  if (!header) {
    return undefined
  }
  const match = /^bytes\s+\*\/(\d+)$/i.exec(header.trim())
  if (!match) {
    return undefined
  }
  const total = Number(match[1])
  return Number.isSafeInteger(total) ? total : undefined
}

export function parseRetryAfterMs(
  header: string | string[] | undefined,
  nowMs: number = Date.now()
): number | undefined {
  const raw = Array.isArray(header) ? header[0] : header
  if (!raw) {
    return undefined
  }
  const trimmed = raw.trim()
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000
  }
  const parsedDate = Date.parse(trimmed)
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, parsedDate - nowMs)
  }
  return undefined
}

export function pickIfRangeValidator(
  etag: string | string[] | undefined,
  lastModified: string | string[] | undefined
): string | undefined {
  const rawEtag = (Array.isArray(etag) ? etag[0] : etag)?.trim()
  // RFC 9110: weak ETags (W/"...") are not valid in If-Range.
  if (rawEtag && !rawEtag.startsWith('W/') && !rawEtag.startsWith('w/')) {
    return rawEtag
  }
  const rawLastModified = (
    Array.isArray(lastModified) ? lastModified[0] : lastModified
  )?.trim()
  return rawLastModified || undefined
}

export function computeBackoffMs(
  consecutiveFailures: number,
  initialBackoffMs: number,
  maxBackoffMs: number,
  retryAfterMs?: number,
  random: () => number = Math.random
): number {
  const exponent = Math.max(0, consecutiveFailures - 1)
  const base = Math.min(maxBackoffMs, initialBackoffMs * Math.pow(2, exponent))
  const jitterFactor = 0.75 + 0.5 * random()
  let delay = Math.round(base * jitterFactor)
  if (retryAfterMs !== undefined) {
    delay = Math.max(delay, retryAfterMs)
  }
  return Math.max(0, Math.min(maxBackoffMs, delay))
}

async function safeUnlink(filePath: string): Promise<void> {
  try {
    await fs.promises.unlink(filePath)
  } catch (error) {
    const err = error as NodeJS.ErrnoException
    if (err.code !== 'ENOENT') {
      throw error
    }
  }
}

async function getFileSize(filePath: string): Promise<number> {
  try {
    const stat = await fs.promises.stat(filePath)
    return stat.size
  } catch (error) {
    const err = error as NodeJS.ErrnoException
    if (err.code === 'ENOENT') {
      return 0
    }
    throw error
  }
}

async function closeWriteStream(stream: fs.WriteStream): Promise<void> {
  if (stream.closed) {
    return
  }
  await new Promise<void>(resolve => {
    const onDone = (): void => {
      stream.removeListener('close', onDone)
      stream.removeListener('error', onDone)
      resolve()
    }
    stream.once('close', onDone)
    stream.once('error', onDone)
    if (!stream.writableEnded) {
      stream.end()
    }
  })
}

async function requestWithRedirects(
  initialUrl: string,
  headers: http.OutgoingHttpHeaders,
  inactivityTimeoutMs: number,
  maxRedirects: number
): Promise<{request: http.ClientRequest; response: http.IncomingMessage}> {
  let currentUrl = initialUrl
  for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
    const {request, response} = await new Promise<{
      request: http.ClientRequest
      response: http.IncomingMessage
    }>((resolve, reject) => {
      let settled = false
      const parsedUrl = new URL(currentUrl)
      const client = parsedUrl.protocol === 'https:' ? https : http

      const req = client.get(parsedUrl, {headers}, res => {
        clearTimeout(timer)
        if (!settled) {
          settled = true
          resolve({request: req, response: res})
        }
      })

      const timer = setTimeout(() => {
        const timeoutErr = new Error(
          `Request timed out after ${inactivityTimeoutMs}ms waiting for response headers`
        )
        req.destroy(timeoutErr)
      }, inactivityTimeoutMs)

      req.once('error', err => {
        clearTimeout(timer)
        if (!settled) {
          settled = true
          reject(err)
        }
      })
    })

    const status = response.statusCode ?? 0
    const location = response.headers.location
    if (REDIRECT_STATUS_CODES.has(status) && location) {
      response.resume()
      if (redirects === maxRedirects) {
        throw new Error(`Too many redirects (max ${maxRedirects})`)
      }
      currentUrl = new URL(location, currentUrl).toString()
      continue
    }

    return {request, response}
  }

  throw new Error(`Too many redirects (max ${maxRedirects})`)
}

async function runSingleAttempt(
  url: string,
  partPath: string,
  existingSize: number,
  expectedTotal: number | undefined,
  validator: string | undefined,
  inactivityTimeoutMs: number,
  maxRedirects: number
): Promise<SingleAttemptResult> {
  const headers: http.OutgoingHttpHeaders = {
    'User-Agent': 'cuda-toolkit-action'
  }
  if (existingSize > 0) {
    headers.Range = `bytes=${existingSize}-`
    if (validator) {
      headers['If-Range'] = validator
    }
  }

  let request: http.ClientRequest
  let response: http.IncomingMessage
  try {
    const result = await requestWithRedirects(
      url,
      headers,
      inactivityTimeoutMs,
      maxRedirects
    )
    request = result.request
    response = result.response
  } catch (error) {
    return {
      done: false,
      resetPart: false,
      bytesAdded: 0,
      expectedTotal,
      validator,
      error: error instanceof Error ? error : new Error(String(error))
    }
  }

  const status = response.statusCode ?? 0
  const retryAfterMs = parseRetryAfterMs(response.headers['retry-after'])

  if (status === 416) {
    response.resume()
    const total = parseUnsatisfiedRangeTotal(response.headers['content-range'])
    if (total !== undefined && total === existingSize && existingSize > 0) {
      return {
        done: true,
        resetPart: false,
        bytesAdded: 0,
        expectedTotal: total,
        validator
      }
    }
    return {
      done: false,
      resetPart: true,
      bytesAdded: 0,
      expectedTotal: undefined,
      validator: undefined,
      error: new Error(
        `HTTP 416 Range Not Satisfiable at offset ${existingSize} (server range: ${
          response.headers['content-range'] ?? 'none'
        }); restarting from byte 0`
      )
    }
  }

  if (status !== 200 && status !== 206) {
    response.resume()
    const err = new Error(
      `HTTP ${status} ${response.statusMessage ?? ''}`.trim()
    )
    return {
      done: false,
      resetPart: false,
      bytesAdded: 0,
      expectedTotal,
      validator,
      error: err,
      retryAfterMs,
      nonRetryable: !RETRYABLE_HTTP_STATUS_CODES.has(status)
    }
  }

  let appendMode = false
  let nextExpectedTotal = expectedTotal
  let nextValidator =
    pickIfRangeValidator(
      response.headers.etag,
      response.headers['last-modified']
    ) ?? validator

  if (status === 206) {
    const parsedRange = parseContentRange(response.headers['content-range'])
    if (
      !parsedRange ||
      parsedRange.start !== existingSize ||
      (parsedRange.total !== undefined &&
        expectedTotal !== undefined &&
        parsedRange.total !== expectedTotal)
    ) {
      response.resume()
      return {
        done: false,
        resetPart: true,
        bytesAdded: 0,
        expectedTotal: undefined,
        validator: undefined,
        error: new Error(
          `Invalid or mismatched Content-Range (${
            response.headers['content-range'] ?? 'missing'
          }) for offset ${existingSize}; restarting from byte 0`
        )
      }
    }
    appendMode = true
    if (parsedRange.total !== undefined) {
      nextExpectedTotal = parsedRange.total
    }
  } else {
    // 200 OK: full representation from byte 0
    appendMode = false
    const contentLengthHeader = response.headers['content-length']
    const contentLength = contentLengthHeader
      ? Number(contentLengthHeader)
      : undefined
    nextExpectedTotal =
      contentLength !== undefined &&
      Number.isSafeInteger(contentLength) &&
      contentLength >= 0
        ? contentLength
        : undefined
    nextValidator = pickIfRangeValidator(
      response.headers.etag,
      response.headers['last-modified']
    )
  }

  const writeStream = fs.createWriteStream(partPath, {
    flags: appendMode ? 'a' : 'w'
  })

  let streamError: Error | undefined
  let responseComplete = false

  await new Promise<void>(resolve => {
    let finished = false
    let inactivityTimer: NodeJS.Timeout | undefined

    const clearInactivityTimer = (): void => {
      if (inactivityTimer) {
        clearTimeout(inactivityTimer)
        inactivityTimer = undefined
      }
    }

    const resetInactivityTimer = (): void => {
      clearInactivityTimer()
      inactivityTimer = setTimeout(() => {
        const timeoutErr = new Error(
          `Download stalled (no data received for ${inactivityTimeoutMs}ms)`
        )
        streamError = streamError ?? timeoutErr
        request.destroy(timeoutErr)
        response.destroy(timeoutErr)
      }, inactivityTimeoutMs)
    }

    const finish = (): void => {
      if (finished) {
        return
      }
      finished = true
      clearInactivityTimer()
      resolve()
    }

    resetInactivityTimer()

    response.on('data', () => {
      resetInactivityTimer()
    })

    response.once('error', err => {
      streamError = streamError ?? err
      response.unpipe(writeStream)
      finish()
    })

    request.once('error', err => {
      streamError = streamError ?? err
      response.unpipe(writeStream)
      finish()
    })

    response.once('aborted', () => {
      streamError = streamError ?? new Error('Download aborted by server')
      response.unpipe(writeStream)
      finish()
    })

    response.once('end', () => {
      responseComplete = response.complete
      if (!responseComplete) {
        streamError =
          streamError ?? new Error('Connection closed before response ended')
      }
    })

    response.once('close', () => {
      if (!responseComplete && !response.complete) {
        streamError =
          streamError ?? new Error('Connection closed before response finished')
        response.unpipe(writeStream)
        finish()
      }
    })

    writeStream.once('error', err => {
      streamError = streamError ?? err
      request.destroy(err)
      response.destroy(err)
      finish()
    })

    writeStream.once('finish', () => {
      finish()
    })

    response.pipe(writeStream)
  })

  await closeWriteStream(writeStream)

  const newSize = await getFileSize(partPath)
  const bytesAdded = Math.max(0, newSize - existingSize)

  if (streamError) {
    return {
      done: false,
      resetPart: false,
      bytesAdded,
      expectedTotal: nextExpectedTotal,
      validator: nextValidator,
      error: streamError
    }
  }

  if (nextExpectedTotal !== undefined) {
    if (newSize < nextExpectedTotal) {
      return {
        done: false,
        resetPart: false,
        bytesAdded,
        expectedTotal: nextExpectedTotal,
        validator: nextValidator,
        error: new Error(
          `Incomplete download: received ${newSize} of ${nextExpectedTotal} bytes`
        )
      }
    }
    if (newSize > nextExpectedTotal) {
      return {
        done: false,
        resetPart: true,
        bytesAdded: 0,
        expectedTotal: undefined,
        validator: undefined,
        error: new Error(
          `Downloaded size (${newSize}) exceeded Content-Length (${nextExpectedTotal}); restarting from byte 0`
        )
      }
    }
  }

  return {
    done: true,
    resetPart: false,
    bytesAdded,
    expectedTotal: nextExpectedTotal,
    validator: nextValidator
  }
}

export async function downloadWithResume(
  url: string,
  destPath: string,
  options: DownloadWithResumeOptions = {}
): Promise<string> {
  const maxConsecutiveFailures =
    options.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES
  const maxTotalAttempts =
    options.maxTotalAttempts ?? DEFAULT_MAX_TOTAL_ATTEMPTS
  const initialBackoffMs =
    options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS
  const resumeDelayMs = options.resumeDelayMs ?? DEFAULT_RESUME_DELAY_MS
  const inactivityTimeoutMs =
    options.inactivityTimeoutMs ?? DEFAULT_INACTIVITY_TIMEOUT_MS
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS
  const sleep = options.sleep ?? defaultSleep
  const random = options.random ?? Math.random

  const resolvedDest = path.resolve(destPath)
  const partPath = `${resolvedDest}.part`
  await fs.promises.mkdir(path.dirname(resolvedDest), {recursive: true})
  await safeUnlink(partPath)

  let expectedTotal: number | undefined
  let validator: string | undefined
  let consecutiveFailures = 0
  let lastError: Error = new Error('Download failed')

  for (let attempt = 1; attempt <= maxTotalAttempts; attempt += 1) {
    const existingSize = await getFileSize(partPath)
    if (existingSize > 0) {
      const progressText =
        expectedTotal !== undefined && expectedTotal > 0
          ? `${formatBytes(existingSize)} / ${formatBytes(expectedTotal)} (${(
              (existingSize / expectedTotal) *
              100
            ).toFixed(1)}%)`
          : formatBytes(existingSize)
      core.info(
        `Resuming download (attempt ${attempt}/${maxTotalAttempts}) at ${progressText}`
      )
    }

    const result = await runSingleAttempt(
      url,
      partPath,
      existingSize,
      expectedTotal,
      validator,
      inactivityTimeoutMs,
      maxRedirects
    )

    if (result.done) {
      await safeUnlink(resolvedDest)
      await fs.promises.rename(partPath, resolvedDest)
      return resolvedDest
    }

    lastError = result.error ?? new Error('Download interrupted')

    if (result.nonRetryable) {
      await safeUnlink(partPath)
      throw lastError
    }

    if (result.resetPart) {
      await safeUnlink(partPath)
      expectedTotal = undefined
      validator = undefined
    } else {
      expectedTotal = result.expectedTotal
      validator = result.validator
    }

    const madeProgress = !result.resetPart && result.bytesAdded > 0
    if (madeProgress) {
      consecutiveFailures = 0
    } else {
      consecutiveFailures += 1
    }

    if (
      consecutiveFailures >= maxConsecutiveFailures ||
      attempt >= maxTotalAttempts
    ) {
      await safeUnlink(partPath)
      throw new Error(
        `Failed to download ${url} after ${attempt} attempt(s) (${consecutiveFailures} consecutive failure(s)): ${lastError.message}`
      )
    }

    const delayMs = madeProgress
      ? Math.round(resumeDelayMs * (0.75 + 0.5 * random()))
      : computeBackoffMs(
          consecutiveFailures,
          initialBackoffMs,
          maxBackoffMs,
          result.retryAfterMs,
          random
        )

    const currentSize = await getFileSize(partPath)
    core.warning(
      `Download interrupted on attempt ${attempt}/${maxTotalAttempts} (${
        lastError.message
      }); ${formatBytes(currentSize)} saved, retrying in ${(
        delayMs / 1000
      ).toFixed(1)}s`
    )
    await sleep(delayMs)
  }

  await safeUnlink(partPath)
  throw lastError
}
