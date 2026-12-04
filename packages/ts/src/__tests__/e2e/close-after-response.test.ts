import { describe, expect, it } from 'vitest'
import { createApp, type Server, serve } from '../../index.js'
import { bodyApp } from '../helpers/apps.js'
import { certificateDirectory, writeCertificate } from '../helpers/certificates.js'
import { requestHead, requestWithBody, send } from '../helpers/http-client.js'
import { tooLarge } from '../helpers/replies.js'
import { memoryLogger, track } from '../helpers/server.js'
import { openTlsConnection } from '../helpers/tls-client.js'
import { openSocket } from '../helpers/websocket.js'

const listener = { host: '127.0.0.1', port: 0, closeAfterResponse: true }

describe('a server that closes after each response', () => {
  it('delivers the first reply when a client pipelines two requests', async () => {
    let calls = 0
    const app = createApp().get('/page', c => {
      calls++
      const bytes = Buffer.from('page')
      queueMicrotask(() => bytes.fill(0))
      return c.bytes(bytes)
    })
    const server = track(await serve({ app, ...listener }))
    const request = requestHead('GET', '/page')
    const { response, connection } = await send(server.port, request + request)
    expect(response.body.toString()).toBe('page')
    expect(response.headers.get('connection')).toEqual(['close'])
    expect(await connection.finish()).toBe('closed')
    expect(calls).toBe(1)
  })

  it('settles the final stream write when a close listener throws', async () => {
    const { logger, entries } = memoryLogger()
    const written = Promise.withResolvers<boolean>()
    const failure = new Error('The close listener failed.')
    let closed = false
    const app = createApp({ logger }).get('/page', c =>
      c.stream(
        async stream => {
          stream.onClose(() => {
            throw failure
          })
          stream.onClose(() => {
            closed = stream.closed
          })
          written.resolve(await stream.write('page'))
        },
        { length: 4 },
      ),
    )
    const server = track(await serve({ app, ...listener }))
    const { response, connection } = await send(server.port, requestHead('GET', '/page'))
    expect(response.body.toString()).toBe('page')
    expect(await written.promise).toBe(true)
    expect(closed).toBe(true)
    expect(entries.some(entry => entry.details.err === failure)).toBe(true)
    connection.destroy()
  })

  it('finishes a GET, a HEAD, a POST, and a refused upload before closing each connection', async () => {
    const app = bodyApp([], 4)
    const server = track(await serve({ app, ...listener }))
    const cases = [
      [requestHead('GET', '/hello'), 'GET', 200, 'Hello'],
      [requestHead('HEAD', '/hello'), 'HEAD', 200, ''],
      [requestWithBody('POST', '/echo', ['Content-Type: text/plain'], 'four'), 'POST', 200, 'four'],
      [requestWithBody('POST', '/echo', ['Content-Type: text/plain'], 'extra'), 'POST', 413, tooLarge(4)],
    ] as const
    for (const [request, method, status, body] of cases) {
      const { connection, response } = await send(server.port, request, { method })
      expect([response.status, response.body.toString()]).toEqual([status, body])
      expect(response.headers.get('connection')).toEqual(['close'])
      if (method === 'HEAD') expect(response.headers.get('content-length')).toEqual(['5'])
      expect(await connection.waitForClose()).toBe('closed')
    }
  })

  it('sends a 204 without a body or a content length', async () => {
    const app = createApp().get('/empty', c => c.text('', 204))
    const server = track(await serve({ app, ...listener }))
    const { response, connection } = await send(server.port, requestHead('GET', '/empty'))
    expect([response.status, response.body.length, response.headers.has('content-length')]).toEqual([204, 0, false])
    expect(response.headers.get('connection')).toEqual(['close'])
    expect(await connection.finish()).toBe('closed')
  })

  it('keeps WebSocket messages flowing after a successful upgrade', async () => {
    const app = createApp().ws('/echo', {
      message: (socket, message) => {
        socket.send(message)
      },
    })
    const server = track(await serve({ app, ...listener }))
    const client = await openSocket(server.port, '/echo')
    client.send('hello')
    expect(await client.nextMessage()).toBe('hello')
  })

  it.each([0, 1])('closes HTTPS connections after a reload with %i workers', async threads => {
    const app = new URL('../fixtures/apps.js', import.meta.url)
    const tls = writeCertificate(certificateDirectory(), 'default', 'api.test')
    const server = await serve({ app, ...listener, tls, threads })
    const { port } = track(server)
    await server.reload()
    const { http } = await openTlsConnection(port, 'api.test')
    const response = await http.exchange(requestHead('GET', '/hello'))
    expect(response.body.toString()).toBe('Hello from a module')
    expect(response.headers.get('connection')).toEqual(['close'])
    expect(await http.waitForClose()).toBe('closed')
  })

  it('refuses another request after a stream from a retiring TLS listener', async () => {
    const release = Promise.withResolvers<void>()
    const listening = Promise.withResolvers<Server>()
    const app = createApp()
      .get('/download', c =>
        c.stream(async stream => {
          await stream.write('first')
          await release.promise
          await stream.write('last')
        }),
      )
      .get('/renew', async c => {
        await (await listening.promise).reload()
        return c.stream(async stream => {
          await stream.write('renewed')
        })
      })
    const tls = writeCertificate(certificateDirectory(), 'default', 'api.test')
    const server = await serve({ app, ...listener, tls })
    listening.resolve(server)
    const { port } = track(server)
    const download = (await openTlsConnection(port, 'api.test')).http
    try {
      await download.write(requestHead('GET', '/download'))
      await download.chunkedUntil('first')
      const { http } = await openTlsConnection(port, 'api.test')
      const response = await http.exchange(requestHead('GET', '/renew'))
      expect(response.body.toString()).toBe('renewed')
      expect(response.headers.get('connection')).toEqual(['close'])
      await http.write(requestHead('GET', '/download'))
      expect(await http.waitForClose(20_000)).not.toBe('open')
    } finally {
      release.resolve()
    }
  }, 25_000)

  it('serves no second request after either a chunked stream or a fixed-length stream', async () => {
    const received: string[] = []
    const app = createApp().post('/orders', c => {
      received.push('order')
      return c.text('accepted')
    })
    for (const path of ['/chunked', '/fixed']) {
      app.get(path, c =>
        c.stream(
          async stream => {
            await stream.write('')
            await stream.write('first ')
            await stream.write('last')
          },
          path === '/fixed' ? { length: 10 } : {},
        ),
      )
    }
    const server = track(await serve({ app, ...listener }))
    await Promise.all(
      ['/chunked', '/fixed'].map(async path => {
        const { response, connection } = await send(server.port, requestHead('GET', path))
        expect(response.headers.get('connection')).toEqual(['close'])
        expect(response.framing).toBe(path === '/fixed' ? 'length' : 'chunked')
        expect(response.body.toString()).toBe('first last')
        await connection.write(requestWithBody('POST', '/orders', [], 'quantity=2'))
        expect(await connection.waitForClose(20_000)).not.toBe('open')
      }),
    )
    expect(received).toEqual([])
  }, 25_000)
})
