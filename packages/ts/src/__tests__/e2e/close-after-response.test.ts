import { describe, expect, it } from 'vitest'
import { createApp, serve } from '../../index.js'
import { bodyApp } from '../helpers/apps.js'
import { certificateDirectory, writeCertificate } from '../helpers/certificates.js'
import { requestHead, requestWithBody, send } from '../helpers/http-client.js'
import { tooLarge } from '../helpers/replies.js'
import { track } from '../helpers/server.js'
import { openTlsConnection } from '../helpers/tls-client.js'
import { openSocket } from '../helpers/websocket.js'

const listener = { host: '127.0.0.1', port: 0, closeAfterResponse: true }

describe('a server that closes after each response', () => {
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
