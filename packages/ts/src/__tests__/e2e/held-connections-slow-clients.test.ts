import { connect } from 'node:net'
import { describe, expect, it } from 'vitest'
import { type Context, createApp, serve } from '../../index.js'
import { KIB, MIB } from '../helpers/apps.js'
import { certificateDirectory, writeCertificate } from '../helpers/certificates.js'
import { waitFor } from '../helpers/child.js'
import { type HttpConnection, openConnection, requestHead } from '../helpers/http-client.js'
import { parseResponse } from '../helpers/http-response.js'
import { pause, start, track } from '../helpers/server.js'
import { openTlsConnection } from '../helpers/tls-client.js'

const LOOPBACK = '127.0.0.1'
const LONG_HOLD_MS = 60_000
const UNREAD_MS = 17_000
const LARGE_BYTES = 12 * MIB
const LARGE_BODY = Buffer.alloc(LARGE_BYTES, 'a slow client reads this ')
const STALL_LIMIT_MS = 10_000
const PAST_THE_IDLE_LIMIT_MS = 13_000
const BYTE_INTERVAL_MS = 60

type Open = () => Promise<HttpConnection>

function slowApp() {
  const closes = new Map<string, number[]>()
  const hold = (c: Context, timeoutMs = LONG_HOLD_MS): void => {
    const { path } = c.req
    const times: number[] = []
    closes.set(path, times)
    c.holdUntilClientCloses(() => times.push(Date.now()), { timeoutMs })
  }
  const app = createApp()
    .get('/small/:client', c => {
      hold(c)
      return c.text('Hello')
    })
    .get('/large/:client', c => {
      hold(c)
      return c.bytes(LARGE_BODY)
    })
    .get('/declared/:client', c => {
      hold(c)
      return c.stream(
        async stream => {
          for (let at = 0; at < LARGE_BYTES; at += MIB) await stream.write(LARGE_BODY.subarray(at, at + MIB))
        },
        { length: LARGE_BYTES },
      )
    })
    .get('/chunks/:client', c => {
      hold(c)
      return c.stream(async stream => {
        for (let at = 0; at < LARGE_BYTES; at += MIB) await stream.write(LARGE_BODY.subarray(at, at + MIB))
      })
    })
    .get('/one-chunk/:client', c => {
      hold(c)
      return c.stream(stream => {
        void stream.write(LARGE_BODY)
      })
    })
    .get('/leftover/:client', c => {
      hold(c)
      return c.stream(async stream => {
        await stream.write(LARGE_BODY.subarray(0, -10 * KIB))
        await pause(50)
        await stream.write(LARGE_BODY.subarray(-10 * KIB))
      })
    })
    .get('/stalled/:client', c => {
      hold(c, 1_000)
      return c.bytes(LARGE_BODY)
    })
    .get('/limited/:client', c => {
      hold(c, PAST_THE_IDLE_LIMIT_MS)
      return c.text('Hello')
    })
    .post('/upload/:client', c => {
      hold(c)
      return c.text('early')
    })
  const calls = (path: string): number => closes.get(path)?.length ?? 0
  const closed = async (path: string, waitMs = 1_000): Promise<number> => {
    await waitFor(() => (calls(path) > 0 ? true : undefined), waitMs, `The close of ${path}`)
    await pause(200)
    return calls(path)
  }
  return { app, calls, closed }
}

type Slow = ReturnType<typeof slowApp>

async function unreadThenRead(slow: Slow, open: Open, path: string, body: Buffer): Promise<void> {
  const connection = await open()
  connection.pauseReading()
  void connection.write(requestHead('GET', path))
  await pause(UNREAD_MS)
  expect([path, slow.calls(path)]).toEqual([path, 0])
  connection.resumeReading()
  const response = await connection.response({ waitMs: 10_000 })
  expect([path, response.status, response.body.equals(body)]).toEqual([path, 200, true])
  await pause(200)
  expect([path, slow.calls(path), connection.state]).toEqual([path, 0, 'open'])
  connection.destroy()
  expect([path, await slow.closed(path)]).toEqual([path, 1])
}

async function readThenKeptOpen(slow: Slow, open: Open, path: string, body: Buffer): Promise<void> {
  const connection = await open()
  const response = await connection.exchange(requestHead('GET', path), { waitMs: 10_000 })
  expect([path, response.body.equals(body)]).toEqual([path, true])
  await pause(UNREAD_MS)
  expect([path, slow.calls(path), connection.state]).toEqual([path, 0, 'open'])
  connection.destroy()
  expect([path, await slow.closed(path)]).toEqual([path, 1])
}

async function readByteByByte(slow: Slow, port: number, path: string): Promise<void> {
  const received: Buffer[] = []
  let ended = false
  const socket = connect({
    port,
    host: LOOPBACK,
    onread: {
      buffer: Buffer.alloc(1),
      callback: (size, bytes) => {
        received.push(Buffer.from(bytes.subarray(0, size)))
        setTimeout(() => socket.resume(), BYTE_INTERVAL_MS)
        return false
      },
    },
  })
  socket.on('end', () => {
    ended = true
  })
  const startedAt = Date.now()
  socket.write(requestHead('GET', path))
  const whole = () => parseResponse(Buffer.concat(received), 'GET', ended)?.response
  const response = await waitFor(whole, 60_000, 'The last byte')
  expect([path, response.body.toString(), slow.calls(path), ended]).toEqual([path, 'Hello', 0, false])
  await pause(Math.max(UNREAD_MS - (Date.now() - startedAt), 0))
  expect([path, slow.calls(path), ended]).toEqual([path, 0, false])
  socket.destroy()
  expect([path, await slow.closed(path)]).toEqual([path, 1])
}

async function uploadWithoutEnd(slow: Slow, port: number, path: string): Promise<void> {
  const connection = await openConnection(port)
  const head = requestHead('POST', path, ['Content-Type: text/plain', 'Content-Length: 1000'])
  const response = await connection.exchange(`${head}partial`)
  expect(response.body.toString()).toBe('early')
  await pause(UNREAD_MS)
  expect([path, slow.calls(path), connection.state]).toEqual([path, 0, 'open'])
  connection.destroy()
  expect([path, await slow.closed(path)]).toEqual([path, 1])
}

async function neverRead(slow: Slow, port: number, path: string, earliestMs: number): Promise<void> {
  const connection = await openConnection(port)
  connection.pauseReading()
  const startedAt = Date.now()
  void connection.write(requestHead('GET', path))
  await pause(earliestMs - 500)
  expect([path, slow.calls(path)]).toEqual([path, 0])
  expect([path, await slow.closed(path, 4_000)]).toEqual([path, 1])
  expect(Date.now() - startedAt).toBeLessThan(earliestMs + 4_000)
}

describe('c.holdUntilClientCloses() with a slow client', () => {
  it('holds the connection past the idle limit of uWebSockets.js, and closes it at the limit of the hold', async () => {
    const slow = slowApp()
    const { port } = await start(slow.app)
    const tls = writeCertificate(certificateDirectory(), 'default', 'api.test')
    const secure = track(await serve({ app: slow.app, port: 0, host: LOOPBACK, tls }))
    const plain: Open = () => openConnection(port)
    const encrypted: Open = async () => (await openTlsConnection(secure.port, 'api.test')).http
    const small = Buffer.from('Hello')

    await Promise.all([
      unreadThenRead(slow, plain, '/small/unread', small),
      unreadThenRead(slow, plain, '/large/unread', LARGE_BODY),
      unreadThenRead(slow, plain, '/declared/unread', LARGE_BODY),
      unreadThenRead(slow, plain, '/chunks/unread', LARGE_BODY),
      unreadThenRead(slow, plain, '/one-chunk/unread', LARGE_BODY),
      unreadThenRead(slow, plain, '/leftover/unread', LARGE_BODY),
      unreadThenRead(slow, encrypted, '/small/encrypted', small),
      unreadThenRead(slow, encrypted, '/large/encrypted', LARGE_BODY),
      unreadThenRead(slow, encrypted, '/chunks/encrypted', LARGE_BODY),
      readThenKeptOpen(slow, plain, '/small/kept', small),
      readThenKeptOpen(slow, plain, '/large/kept', LARGE_BODY),
      readThenKeptOpen(slow, encrypted, '/chunks/kept', LARGE_BODY),
      readByteByByte(slow, port, '/small/bytes'),
      uploadWithoutEnd(slow, port, '/upload/partial'),
      neverRead(slow, port, '/stalled/unread', STALL_LIMIT_MS),
      neverRead(slow, port, '/limited/unread', PAST_THE_IDLE_LIMIT_MS),
    ])
  }, 90_000)
})
