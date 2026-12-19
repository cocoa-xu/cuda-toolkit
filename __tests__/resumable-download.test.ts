import crypto from 'crypto'
import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import {AddressInfo} from 'net'
import {
  computeBackoffMs,
  downloadWithResume,
  parseContentRange,
  parseRetryAfterMs,
  pickIfRangeValidator
} from '../src/resumable-download'

async function startServer(
  handler: http.RequestListener
): Promise<{server: http.Server; baseUrl: string}> {
  const server = http.createServer(handler)
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address() as AddressInfo
  return {server, baseUrl: `http://127.0.0.1:${address.port}`}
}

async function stopServer(server: http.Server): Promise<void> {
  await new Promise<void>(resolve => {
    server.close(() => resolve())
  })
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), 'cuda-toolkit-dl-')
  )
  try {
    return await fn(dir)
  } finally {
    await fs.promises.rm(dir, {recursive: true, force: true})
  }
}

describe('resumable download helpers', () => {
  test('parseContentRange parses valid ranges and rejects invalid ones', () => {
    expect(parseContentRange('bytes 0-99/100')).toEqual({
      start: 0,
      end: 99,
      total: 100
    })
    expect(parseContentRange('bytes 50-99/*')).toEqual({
      start: 50,
      end: 99,
      total: undefined
    })
    expect(parseContentRange('bytes 100-50/200')).toBeUndefined()
    expect(parseContentRange('bytes 0-100/100')).toBeUndefined()
    expect(parseContentRange('invalid')).toBeUndefined()
  })

  test('pickIfRangeValidator ignores weak ETags per RFC 9110', () => {
    expect(
      pickIfRangeValidator('"abc123"', 'Mon, 01 Jan 2026 00:00:00 GMT')
    ).toBe('"abc123"')
    expect(
      pickIfRangeValidator('W/"weak"', 'Mon, 01 Jan 2026 00:00:00 GMT')
    ).toBe('Mon, 01 Jan 2026 00:00:00 GMT')
    expect(pickIfRangeValidator('W/"weak"', undefined)).toBeUndefined()
  })

  test('parseRetryAfterMs handles seconds and HTTP dates', () => {
    expect(parseRetryAfterMs('15')).toBe(15000)
    const now = Date.parse('Mon, 01 Jan 2026 00:00:00 GMT')
    expect(parseRetryAfterMs('Mon, 01 Jan 2026 00:00:25 GMT', now)).toBe(25000)
    expect(parseRetryAfterMs('not-a-date', now)).toBeUndefined()
  })

  test('computeBackoffMs applies exponential growth, jitter, cap, and Retry-After', () => {
    const fixedMid = (): number => 0.5 // jitterFactor = 1.0
    expect(computeBackoffMs(1, 2000, 60000, undefined, fixedMid)).toBe(2000)
    expect(computeBackoffMs(2, 2000, 60000, undefined, fixedMid)).toBe(4000)
    expect(computeBackoffMs(3, 2000, 60000, undefined, fixedMid)).toBe(8000)
    expect(computeBackoffMs(10, 2000, 60000, undefined, fixedMid)).toBe(60000)
    expect(computeBackoffMs(1, 2000, 60000, 15000, fixedMid)).toBe(15000)
    expect(computeBackoffMs(1, 2000, 60000, 120000, fixedMid)).toBe(60000)
    expect(computeBackoffMs(1, 2000, 60000, undefined, () => 0)).toBe(1500)
    expect(computeBackoffMs(1, 2000, 60000, undefined, () => 1)).toBe(2500)
  })
})

describe('downloadWithResume', () => {
  test('downloads a file cleanly in a single request', async () => {
    const payload = crypto.randomBytes(64 * 1024)
    const {server, baseUrl} = await startServer((_req, res) => {
      res.writeHead(200, {
        'Content-Length': String(payload.length),
        ETag: '"v1"'
      })
      res.end(payload)
    })

    try {
      await withTempDir(async dir => {
        const dest = path.join(dir, 'file.bin')
        const out = await downloadWithResume(`${baseUrl}/file.bin`, dest)
        expect(out).toBe(dest)
        const saved = await fs.promises.readFile(dest)
        expect(saved.equals(payload)).toBe(true)
        expect(fs.existsSync(`${dest}.part`)).toBe(false)
      })
    } finally {
      await stopServer(server)
    }
  })

  test('resumes across multiple mid-stream connection aborts using Range and If-Range', async () => {
    const payload = crypto.randomBytes(256 * 1024)
    const chunkCut = 80 * 1024
    const seenRanges: Array<string | undefined> = []
    const seenIfRanges: Array<string | string[] | undefined> = []
    let requests = 0

    const {server, baseUrl} = await startServer((req, res) => {
      requests += 1
      seenRanges.push(req.headers.range)
      seenIfRanges.push(req.headers['if-range'])

      let start = 0
      if (req.headers.range) {
        const match = /^bytes=(\d+)-$/.exec(req.headers.range)
        start = match ? Number(match[1]) : 0
      }

      const remaining = payload.subarray(start)
      const isLastChunk = remaining.length <= chunkCut
      const toSend = isLastChunk ? remaining : remaining.subarray(0, chunkCut)

      if (start === 0) {
        res.writeHead(200, {
          'Accept-Ranges': 'bytes',
          'Content-Length': String(payload.length),
          ETag: '"strong-etag"'
        })
      } else {
        res.writeHead(206, {
          'Accept-Ranges': 'bytes',
          'Content-Length': String(remaining.length),
          'Content-Range': `bytes ${start}-${payload.length - 1}/${
            payload.length
          }`,
          ETag: '"strong-etag"'
        })
      }

      if (isLastChunk) {
        res.end(toSend)
      } else {
        res.write(toSend, () => {
          res.socket?.destroy()
        })
      }
    })

    try {
      await withTempDir(async dir => {
        const delays: number[] = []
        const dest = path.join(dir, 'big.exe')
        await downloadWithResume(`${baseUrl}/big.exe`, dest, {
          resumeDelayMs: 500,
          sleep: async ms => {
            delays.push(ms)
          },
          random: () => 0.5
        })

        expect(requests).toBeGreaterThanOrEqual(4)
        expect(seenRanges[0]).toBeUndefined()
        let prevOffset = 0
        for (let i = 1; i < seenRanges.length; i += 1) {
          const match = /^bytes=(\d+)-$/.exec(seenRanges[i] ?? '')
          expect(match).not.toBeNull()
          const offset = Number(match?.[1])
          expect(offset).toBeGreaterThan(prevOffset)
          expect(offset).toBeLessThan(payload.length)
          prevOffset = offset
        }
        expect(seenIfRanges).toEqual([
          undefined,
          ...Array(requests - 1).fill('"strong-etag"')
        ])
        // Forward progress resets consecutive failure backoff to resumeDelayMs.
        expect(delays).toEqual(Array(requests - 1).fill(500))

        const saved = await fs.promises.readFile(dest)
        expect(saved.equals(payload)).toBe(true)
        expect(fs.existsSync(`${dest}.part`)).toBe(false)
      })
    } finally {
      await stopServer(server)
    }
  })

  test('retries transient 503 and 429 errors with exponential backoff and Retry-After', async () => {
    const payload = Buffer.from('ok-after-transient-errors')
    let attempt = 0

    const {server, baseUrl} = await startServer((_req, res) => {
      attempt += 1
      if (attempt === 1) {
        res.writeHead(503, 'Service Unavailable')
        res.end()
        return
      }
      if (attempt === 2) {
        res.writeHead(429, {'Retry-After': '10'})
        res.end()
        return
      }
      res.writeHead(200, {'Content-Length': String(payload.length)})
      res.end(payload)
    })

    try {
      await withTempDir(async dir => {
        const delays: number[] = []
        const dest = path.join(dir, 'retry.bin')
        await downloadWithResume(`${baseUrl}/retry.bin`, dest, {
          initialBackoffMs: 2000,
          maxBackoffMs: 60000,
          sleep: async ms => {
            delays.push(ms)
          },
          random: () => 0.5
        })
        expect(attempt).toBe(3)
        expect(delays).toEqual([2000, 10000])
        expect((await fs.promises.readFile(dest)).equals(payload)).toBe(true)
      })
    } finally {
      await stopServer(server)
    }
  })

  test('restarts cleanly from byte 0 if server returns 200 OK on If-Range mismatch', async () => {
    const oldPayload = Buffer.alloc(4096, 0xaa)
    const newPayload = Buffer.alloc(5000, 0xbb)
    let attempt = 0

    const {server, baseUrl} = await startServer((req, res) => {
      attempt += 1
      if (attempt === 1) {
        res.writeHead(200, {
          'Content-Length': String(oldPayload.length),
          ETag: '"v1"'
        })
        res.write(oldPayload.subarray(0, 1024), () => {
          res.socket?.destroy()
        })
        return
      }
      // File changed on server; If-Range mismatch returns full 200 OK of new file.
      expect(req.headers['if-range']).toBe('"v1"')
      res.writeHead(200, {
        'Content-Length': String(newPayload.length),
        ETag: '"v2"'
      })
      res.end(newPayload)
    })

    try {
      await withTempDir(async dir => {
        const dest = path.join(dir, 'changed.bin')
        await downloadWithResume(`${baseUrl}/changed.bin`, dest, {
          sleep: async () => {}
        })
        expect(attempt).toBe(2)
        expect((await fs.promises.readFile(dest)).equals(newPayload)).toBe(true)
      })
    } finally {
      await stopServer(server)
    }
  })

  test('follows redirects while preserving Range header', async () => {
    const payload = crypto.randomBytes(32 * 1024)
    let targetHits = 0

    const {server, baseUrl} = await startServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, {Location: '/target'})
        res.end()
        return
      }
      targetHits += 1
      const match = req.headers.range
        ? /^bytes=(\d+)-$/.exec(req.headers.range)
        : null
      const start = match ? Number(match[1]) : 0
      if (targetHits === 1) {
        res.writeHead(200, {'Content-Length': String(payload.length)})
        res.write(payload.subarray(0, 8192), () => {
          res.socket?.destroy()
        })
        return
      }
      expect(start).toBeGreaterThan(0)
      expect(start).toBeLessThanOrEqual(8192)
      res.writeHead(206, {
        'Content-Length': String(payload.length - start),
        'Content-Range': `bytes ${start}-${payload.length - 1}/${
          payload.length
        }`
      })
      res.end(payload.subarray(start))
    })

    try {
      await withTempDir(async dir => {
        const dest = path.join(dir, 'redir.bin')
        await downloadWithResume(`${baseUrl}/redirect`, dest, {
          sleep: async () => {}
        })
        expect(targetHits).toBe(2)
        expect((await fs.promises.readFile(dest)).equals(payload)).toBe(true)
      })
    } finally {
      await stopServer(server)
    }
  })

  test('aborts stalled transfer after inactivityTimeoutMs and resumes', async () => {
    const payload = crypto.randomBytes(16 * 1024)
    let attempt = 0

    const {server, baseUrl} = await startServer((req, res) => {
      attempt += 1
      if (attempt === 1) {
        res.writeHead(200, {'Content-Length': String(payload.length)})
        res.write(payload.subarray(0, 4096))
        // Intentionally never end the stream so inactivity timeout fires.
        return
      }
      const match = req.headers.range
        ? /^bytes=(\d+)-$/.exec(req.headers.range)
        : null
      const start = match ? Number(match[1]) : 0
      expect(start).toBe(4096)
      res.writeHead(206, {
        'Content-Length': String(payload.length - start),
        'Content-Range': `bytes ${start}-${payload.length - 1}/${
          payload.length
        }`
      })
      res.end(payload.subarray(start))
    })

    try {
      await withTempDir(async dir => {
        const dest = path.join(dir, 'stall.bin')
        await downloadWithResume(`${baseUrl}/stall.bin`, dest, {
          inactivityTimeoutMs: 150,
          sleep: async () => {}
        })
        expect(attempt).toBe(2)
        expect((await fs.promises.readFile(dest)).equals(payload)).toBe(true)
      })
    } finally {
      await stopServer(server)
    }
  })

  test('fails immediately on 404 without retrying and cleans up .part file', async () => {
    let attempts = 0
    const {server, baseUrl} = await startServer((_req, res) => {
      attempts += 1
      res.writeHead(404, 'Not Found')
      res.end()
    })

    try {
      await withTempDir(async dir => {
        const dest = path.join(dir, 'missing.bin')
        await expect(
          downloadWithResume(`${baseUrl}/missing.bin`, dest, {
            sleep: async () => {}
          })
        ).rejects.toThrow('HTTP 404')
        expect(attempts).toBe(1)
        expect(fs.existsSync(`${dest}.part`)).toBe(false)
      })
    } finally {
      await stopServer(server)
    }
  })

  test('stops after maxConsecutiveFailures on repeated 502 and removes .part', async () => {
    let attempts = 0
    const delays: number[] = []
    const {server, baseUrl} = await startServer((_req, res) => {
      attempts += 1
      res.writeHead(502, 'Bad Gateway')
      res.end()
    })

    try {
      await withTempDir(async dir => {
        const dest = path.join(dir, 'fail.bin')
        await expect(
          downloadWithResume(`${baseUrl}/fail.bin`, dest, {
            maxConsecutiveFailures: 4,
            initialBackoffMs: 1000,
            maxBackoffMs: 10000,
            sleep: async ms => {
              delays.push(ms)
            },
            random: () => 0.5
          })
        ).rejects.toThrow('Failed to download')
        expect(attempts).toBe(4)
        expect(delays).toEqual([1000, 2000, 4000])
        expect(fs.existsSync(`${dest}.part`)).toBe(false)
      })
    } finally {
      await stopServer(server)
    }
  })

  test('completes cleanly if 416 reports file is already complete', async () => {
    const payload = crypto.randomBytes(4096)
    let attempt = 0

    const {server, baseUrl} = await startServer((req, res) => {
      attempt += 1
      if (attempt === 1) {
        // Chunked response without Content-Length that drops before final 0-length chunk.
        res.writeHead(200)
        res.write(payload, () => {
          res.socket?.destroy()
        })
        return
      }
      expect(req.headers.range).toBe(`bytes=${payload.length}-`)
      res.writeHead(416, {'Content-Range': `bytes */${payload.length}`})
      res.end()
    })

    try {
      await withTempDir(async dir => {
        const dest = path.join(dir, 'already-done.bin')
        await downloadWithResume(`${baseUrl}/already-done.bin`, dest, {
          sleep: async () => {}
        })
        expect(attempt).toBe(2)
        expect((await fs.promises.readFile(dest)).equals(payload)).toBe(true)
        expect(fs.existsSync(`${dest}.part`)).toBe(false)
      })
    } finally {
      await stopServer(server)
    }
  })

  test('restarts from byte 0 when 416 indicates local .part is larger than remote file', async () => {
    const oldChunk = crypto.randomBytes(4096)
    const newPayload = crypto.randomBytes(2048)
    let attempt = 0

    const {server, baseUrl} = await startServer((req, res) => {
      attempt += 1
      if (attempt === 1) {
        res.writeHead(200)
        res.write(oldChunk, () => {
          res.socket?.destroy()
        })
        return
      }
      if (attempt === 2) {
        expect(req.headers.range).toBe(`bytes=${oldChunk.length}-`)
        res.writeHead(416, {'Content-Range': `bytes */${newPayload.length}`})
        res.end()
        return
      }
      expect(req.headers.range).toBeUndefined()
      res.writeHead(200, {'Content-Length': String(newPayload.length)})
      res.end(newPayload)
    })

    try {
      await withTempDir(async dir => {
        const dest = path.join(dir, 'shrunk.bin')
        await downloadWithResume(`${baseUrl}/shrunk.bin`, dest, {
          sleep: async () => {}
        })
        expect(attempt).toBe(3)
        expect((await fs.promises.readFile(dest)).equals(newPayload)).toBe(true)
        expect(fs.existsSync(`${dest}.part`)).toBe(false)
      })
    } finally {
      await stopServer(server)
    }
  })

  test('backs off when server ignores Range and repeats partial 200 OK', async () => {
    const payload = crypto.randomBytes(8192)
    let attempts = 0
    const delays: number[] = []

    const {server, baseUrl} = await startServer((_req, res) => {
      attempts += 1
      res.writeHead(200, {'Content-Length': String(payload.length)})
      res.write(payload.subarray(0, 2048), () => {
        res.socket?.destroy()
      })
    })

    try {
      await withTempDir(async dir => {
        const dest = path.join(dir, 'no-range.bin')
        await expect(
          downloadWithResume(`${baseUrl}/no-range.bin`, dest, {
            maxConsecutiveFailures: 3,
            resumeDelayMs: 500,
            initialBackoffMs: 2000,
            maxBackoffMs: 10000,
            sleep: async ms => {
              delays.push(ms)
            },
            random: () => 0.5
          })
        ).rejects.toThrow('Failed to download')
        // Attempt 1 advances 0 -> 2048 (resume delay 500ms);
        // Attempts 2, 3, 4 make 0 net progress (exponential backoff 2s, 4s, then fail).
        expect(attempts).toBe(4)
        expect(delays).toEqual([500, 2000, 4000])
        expect(fs.existsSync(`${dest}.part`)).toBe(false)
      })
    } finally {
      await stopServer(server)
    }
  })
})
