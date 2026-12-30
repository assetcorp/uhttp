import { gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { type Context, createApp, type Middleware, serve } from '../../index.js'
import { compression } from '../../middleware/compression/index.js'
import { MIB } from '../helpers/apps.js'
import { certificateDirectory, writeCertificate } from '../helpers/certificates.js'
import { reloadHost, startHost, waitFor } from '../helpers/child.js'
import {
  chunkedRequest,
  type HttpConnection,
  openConnection,
  requestHead,
  requestWithBody,
  send,
} from '../helpers/http-client.js'
import { memoryLogger, pause, start, track } from '../helpers/server.js'
import { openTlsConnection } from '../helpers/tls-client.js'
import { openSocket } from '../helpers/websocket.js'

const LONG_HOLD_MS = 60_000
const QUIET_MS = 150
const PROMPT_MS = 1_000
const LOOPBACK = '127.0.0.1'
const LARGE_BODY = Buffer.alloc(300_000, 'held ')

interface Holds {
  readonly closes: string[]
  readonly hold: (c: Context, timeoutMs?: number) => void
  readonly closed: (path: string) => Promise<number>
}

function trackHolds(): Holds {
  const closes: string[] = []
  const countOf = (path: string): number => closes.filter(close => close === path).length
  return {
    closes,
    hold: (c, timeoutMs = LONG_HOLD_MS) => {
      const { path } = c.req
      c.holdUntilClientCloses(() => closes.push(path), { timeoutMs })
    },
    closed: async path => {
      await waitFor(() => (countOf(path) > 0 ? true : undefined), PROMPT_MS, `The close of ${path}`)
      await pause(QUIET_MS)
      return countOf(path)
    },
  }
}

interface ReplyCase {
  readonly path: string
  readonly method?: string
  readonly headers?: readonly string[]
  readonly status?: number
  readonly body?: string
  readonly length?: string
}

const REPLIES: readonly ReplyCase[] = [
  { path: '/text', body: 'Hello', length: '5' },
  { path: '/text', method: 'HEAD', length: '5' },
  { path: '/json', body: '{"stock":4}', length: '11' },
  { path: '/large', body: LARGE_BODY.toString(), length: '300000' },
  { path: '/one-byte', body: 'a' },
  { path: '/empty', length: '0' },
  { path: '/no-content', status: 204 },
  { path: '/not-modified', status: 304 },
  { path: '/moved', status: 302 },
  { path: '/chunks', body: 'firstlast' },
  { path: '/chunks', method: 'HEAD' },
  { path: '/no-chunks' },
  { path: '/declared', body: 'firstlast', length: '9' },
  { path: '/declared', method: 'HEAD', length: '9' },
  { path: '/declared-one', body: 'a' },
  { path: '/declared-zero' },
  { path: '/events', body: 'data: shipped\n\n' },
  { path: '/fails', status: 500 },
  { path: '/late', status: 503 },
  { path: '/unauthorised', status: 401, body: 'Sign in', length: '7' },
]

function holdingApp({ hold }: Holds) {
  const holds: Middleware = async (c, next) => {
    hold(c)
    await next()
  }
  return createApp({ logger: memoryLogger().logger })
    .use(holds)
    .get('/text', c => c.text('Hello'))
    .get('/json', async c => {
      await pause(1)
      return c.json({ stock: 4 })
    })
    .get('/large', c => {
      const bytes = Buffer.from(LARGE_BODY)
      setImmediate(() => bytes.fill(0))
      return c.bytes(bytes)
    })
    .get('/one-byte', c => c.text('a'))
    .get('/empty', c => c.text(''))
    .get('/no-content', c => c.text('', 204))
    .get('/not-modified', c => c.text('', 304))
    .get('/moved', c => c.redirect('/text'))
    .get('/chunks', c =>
      c.stream(async stream => {
        await stream.write('first')
        await stream.write('')
        await pause(5)
        await stream.write('last')
      }),
    )
    .get('/no-chunks', c => c.stream(() => undefined))
    .get('/declared', c =>
      c.stream(
        async stream => {
          await stream.write('first')
          await stream.write('')
          await pause(5)
          await stream.write('last')
        },
        { length: 9 },
      ),
    )
    .get('/declared-one', c => c.stream(async stream => void (await stream.write('a')), { length: 1 }))
    .get('/declared-zero', c => c.stream(() => undefined, { length: 0 }))
    .get('/events', c => c.sse(async events => void (await events.send({ data: 'shipped' }))))
    .get('/fails', () => {
      throw new Error('The stock service is down.')
    })
    .get('/late', { timeoutMs: 20 }, async c => {
      await pause(200)
      return c.text('late')
    })
    .get('/unauthorised', c => c.text('Sign in', 401))
}

async function checkReplies(
  holds: Holds,
  open: () => Promise<HttpConnection>,
  leave: (connection: HttpConnection) => unknown,
  lines: readonly string[] = [],
): Promise<void> {
  for (const { path, method = 'GET', status = 200, body, length } of REPLIES) {
    holds.closes.length = 0
    const connection = await open()
    const response = await connection.exchange(requestHead(method, path, lines), { method })
    const seen = `${method} ${path}`
    expect([seen, response.status]).toEqual([seen, status])
    expect([seen, response.headers.get('connection')]).toEqual([seen, ['close']])
    expect([seen, response.headers.get('content-length')?.[0]]).toEqual([
      seen,
      status >= 500 ? expect.any(String) : status === 302 ? '0' : length,
    ])
    if (status < 500) expect([seen, response.body.toString() === (body ?? '')]).toEqual([seen, true])
    await pause(QUIET_MS)
    expect([seen, holds.closes, connection.state]).toEqual([seen, [], 'open'])
    await leave(connection)
    expect([seen, await holds.closed(path)]).toEqual([seen, 1])
  }
}

describe('c.holdUntilClientCloses()', () => {
  it('sends every kind of reply whole, keeps the connection open, and calls the listener once after the close', async () => {
    const plain = trackHolds()
    const asking = trackHolds()
    const single = trackHolds()
    const encrypted = trackHolds()
    const tls = writeCertificate(certificateDirectory(), 'default', 'api.test')
    const [plainServer, askingServer] = await Promise.all([start(holdingApp(plain)), start(holdingApp(asking))])
    const singleServer = track(
      await serve({ app: holdingApp(single), port: 0, host: LOOPBACK, closeAfterResponse: true }),
    )
    const tlsServer = track(await serve({ app: holdingApp(encrypted), port: 0, host: LOOPBACK, tls }))

    await Promise.all([
      checkReplies(
        plain,
        () => openConnection(plainServer.port),
        async connection => expect(await connection.finish()).toBe('closed'),
      ),
      checkReplies(
        asking,
        () => openConnection(askingServer.port),
        connection => connection.reset(),
        ['Connection: close'],
      ),
      checkReplies(
        single,
        () => openConnection(singleServer.port),
        connection => connection.destroy(),
      ),
      checkReplies(
        encrypted,
        async () => (await openTlsConnection(tlsServer.port, 'api.test')).http,
        connection => connection.destroy(),
      ),
    ])
  }, 60_000)

  it('sends compressed replies whole and holds their connections', async () => {
    const holds = trackHolds()
    const text = 'compress me '.repeat(500)
    const app = createApp()
      .use(compression())
      .get('/whole', c => {
        holds.hold(c)
        return c.text(text)
      })
      .get('/streamed', c => {
        holds.hold(c)
        return c.stream(async stream => void (await stream.write(text)), {
          headers: { 'content-type': 'text/plain' },
        })
      })
    const { port } = await start(app)
    for (const path of ['/whole', '/streamed']) {
      const { connection, response } = await send(port, requestHead('GET', path, ['Accept-Encoding: gzip']))
      expect(response.headers.get('content-encoding')).toEqual(['gzip'])
      expect(gunzipSync(response.body).toString()).toBe(text)
      await pause(QUIET_MS)
      expect([holds.closes.includes(path), connection.state]).toEqual([false, 'open'])
      connection.destroy()
      expect(await holds.closed(path)).toBe(1)
    }
  })

  it('closes the connection and calls the listener once the client keeps it open past the limit', async () => {
    const holds = trackHolds()
    const app = createApp()
      .get('/short', c => {
        holds.hold(c, 500)
        return c.text('Hello')
      })
      .get('/longest', c => {
        holds.hold(c, 1)
        holds.hold(c, 500)
        return c.stream(async stream => void (await stream.write('Hello')))
      })
    const { port } = await start(app)
    await Promise.all(
      [
        ['/short', 1],
        ['/longest', 2],
      ].map(async ([path, calls]) => {
        const { connection } = await send(port, requestHead('GET', String(path)))
        await pause(350)
        expect([holds.closes.includes(String(path)), connection.state]).toEqual([false, 'open'])
        expect(await connection.waitForClose()).toBe('closed')
        expect(await holds.closed(String(path))).toBe(calls)
      }),
    )
  })

  it('calls the listener once when the client goes before the end of the reply, and before the handler returns', async () => {
    const holds = trackHolds()
    const signals: string[] = []
    const app = createApp()
      .use(async (c, next) => {
        const { path, signal } = c.req
        signal.addEventListener('abort', () => signals.push(path))
        holds.hold(c)
        await next()
      })
      .get('/unread', c => c.bytes(Buffer.alloc(16 * MIB)))
      .get('/endless', c =>
        c.stream(async stream => {
          while (await stream.write(Buffer.alloc(MIB))) await pause(1)
        }),
      )
      .get('/idle-events', c =>
        c.sse(async events => {
          await events.send({ data: 'open' })
          await new Promise<void>(resolve => events.onClose(resolve))
        }),
      )
      .get('/thinking', async c => {
        await pause(400)
        return c.text('late')
      })
    const { port } = await start(app)
    const paths = ['/unread', '/endless', '/idle-events', '/thinking']
    await Promise.all(
      paths.flatMap(async (path, index) => {
        const connection = await openConnection(port)
        connection.pauseReading()
        void connection.write(requestHead('GET', path))
        await pause(200)
        expect([path, holds.closes.includes(path)]).toEqual([path, false])
        if (index % 2 === 0) connection.reset()
        else connection.destroy()
        expect([path, await holds.closed(path)]).toEqual([path, 1])
      }),
    )
    await pause(300)
    expect([...holds.closes].sort()).toEqual([...paths].sort())
    expect([...signals].sort()).toEqual([...paths].sort())
  })

  it('keeps the close listeners and the abort signal of a reply apart from the close of its connection', async () => {
    const holds = trackHolds()
    const events: string[] = []
    const app = createApp().get('/stream', c => {
      c.req.signal.addEventListener('abort', () => events.push('abort'))
      holds.hold(c)
      return c.stream(async stream => {
        stream.onClose(() => events.push(`stream closed ${stream.closed}`))
        await stream.write('page')
      })
    })
    const { port } = await start(app)
    const { connection } = await send(port, requestHead('GET', '/stream'))
    await waitFor(() => (events.length > 0 ? true : undefined), PROMPT_MS, 'The end of the stream')
    expect([events, holds.closes]).toEqual([['stream closed true'], []])
    connection.destroy()
    expect(await holds.closed('/stream')).toBe(1)
    expect(events).toEqual(['stream closed true'])
  })

  it('closes the connection and calls the listener when a stream fails or ends short', async () => {
    const holds = trackHolds()
    const app = createApp({ logger: memoryLogger().logger })
      .get('/fails', c => {
        holds.hold(c)
        return c.stream(async stream => {
          await stream.write('first')
          throw new Error('The warehouse feed failed.')
        })
      })
      .get('/short', c => {
        holds.hold(c)
        return c.stream(async stream => void (await stream.write('first')), { length: 9 })
      })
    const { port } = await start(app)
    for (const path of ['/fails', '/short']) {
      await expect(send(port, requestHead('GET', path))).rejects.toThrow('before the response ended')
      expect(await holds.closed(path)).toBe(1)
    }
  })

  it('logs a listener that throws or rejects, calls the other listeners, and serves the next request', async () => {
    const holds = trackHolds()
    const { logger, entries } = memoryLogger()
    const thrown = new Error('The counter is down.')
    const rejected = new Error('The metrics are down.')
    const app = createApp({ logger }).get('/page', c => {
      c.holdUntilClientCloses(
        () => {
          throw thrown
        },
        { timeoutMs: LONG_HOLD_MS },
      )
      c.holdUntilClientCloses(() => Promise.reject(rejected), { timeoutMs: LONG_HOLD_MS })
      holds.hold(c)
      return c.text('page')
    })
    const { port } = await start(app)
    const { connection } = await send(port, requestHead('GET', '/page'))
    connection.destroy()
    expect(await holds.closed('/page')).toBe(1)
    const errors = entries.map(entry => entry.details.err)
    expect(errors).toHaveLength(2)
    expect(errors).toEqual(expect.arrayContaining([thrown, rejected]))
    expect((await send(port, requestHead('GET', '/page'))).response.body.toString()).toBe('page')
  })

  it('closes the connection when the client sends another request, and never calls its handler', async () => {
    const holds = trackHolds()
    let handled = 0
    const app = createApp().get('/page', c => {
      handled++
      holds.hold(c)
      return c.text('page')
    })
    const { port } = await start(app)
    const { connection } = await send(port, requestHead('GET', '/page'))
    void connection.write(requestHead('GET', '/page'))
    expect(await connection.waitForClose()).not.toBe('open')
    expect(await holds.closed('/page')).toBe(1)

    const pipelined = await openConnection(port)
    void pipelined.write(requestHead('GET', '/page') + requestHead('GET', '/page'))
    await waitFor(() => (pipelined.state === 'open' ? undefined : true), PROMPT_MS, 'The close')
    await pause(QUIET_MS)
    expect([handled, holds.closes]).toEqual([2, ['/page', '/page']])
  })

  it('replies while the request body is arriving, and holds the connection through the rest of the body', async () => {
    const holds = trackHolds()
    const app = createApp()
      .post('/early', c => {
        holds.hold(c)
        return c.text('early')
      })
      .post('/refused', { maxBodyBytes: 4 }, async c => {
        holds.hold(c)
        return c.text(await c.req.body.text())
      })
      .post('/echo', async c => {
        holds.hold(c)
        return c.stream(async stream => void (await stream.write(await c.req.body.text())))
      })
    const { port } = await start(app)
    const upload = requestWithBody('POST', '/early', ['Content-Type: text/plain'], Buffer.alloc(100_000, 97))
    const { connection, response } = await send(port, upload.subarray(0, 50_000))
    expect(response.body.toString()).toBe('early')
    void connection.write(upload.subarray(50_000))
    await pause(QUIET_MS)
    expect([holds.closes, connection.state]).toEqual([[], 'open'])
    connection.destroy()
    expect(await holds.closed('/early')).toBe(1)

    for (const [path, body, status] of [
      ['/refused', 'too long', 413],
      ['/echo', 'four', 200],
    ] as const) {
      const reply = await send(port, chunkedRequest('POST', path, ['Content-Type: text/plain'], [body]))
      expect(reply.response.status).toBe(status)
      await pause(QUIET_MS)
      expect([holds.closes.includes(path), reply.connection.state]).toEqual([false, 'open'])
      reply.connection.destroy()
      expect(await holds.closed(path)).toBe(1)
    }
  })

  it('closes a held connection without waiting for its limit when the server closes', async () => {
    const holds = trackHolds()
    const { port, close } = await start(holdingApp(holds))
    const paths = ['/text', '/chunks', '/large', '/no-content']
    const held = await Promise.all(paths.map(path => send(port, requestHead('GET', path))))
    const startedAt = Date.now()
    await close()
    expect(Date.now() - startedAt).toBeLessThan(2_000)
    for (const { connection } of held) expect(await connection.waitForClose()).toBe('closed')
    await pause(QUIET_MS)
    expect([...holds.closes].sort()).toEqual([...paths].sort())
  })

  it('closes a held connection without waiting for its limit when the workers reload', async () => {
    const directory = certificateDirectory()
    writeCertificate(directory, 'default', 'api.test')
    const host = await startHost({ UHTTP_THREADS: '1', UHTTP_TLS_DIR: directory })
    const { http } = await openTlsConnection(host.port, 'api.test')
    expect((await http.exchange(requestHead('GET', '/held'))).status).toBe(200)
    const startedAt = Date.now()
    expect(await reloadHost(host)).toBe('reloaded')
    expect(await http.waitForClose(5_000)).toBe('closed')
    expect(Date.now() - startedAt).toBeLessThan(10_000)
    await waitFor(() => (host.output().includes('client closed') ? true : undefined), PROMPT_MS, 'The listener call')
  }, 30_000)

  it('calls the listener once the WebSocket of an upgraded request closes', async () => {
    const holds = trackHolds()
    const app = createApp().ws(
      '/chat',
      async (c, next) => {
        holds.hold(c, 200)
        await next()
      },
      {
        message: (socket, message) => {
          socket.send(message)
        },
      },
    )
    const { port } = await start(app)
    const client = await openSocket(port, '/chat')
    await pause(400)
    client.send('hello')
    expect([await client.nextMessage(), holds.closes]).toEqual(['hello', []])
    client.close()
    expect(await holds.closed('/chat')).toBe(1)
  })
})
