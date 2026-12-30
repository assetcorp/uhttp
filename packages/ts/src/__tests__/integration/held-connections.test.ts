import { describe, expect, it } from 'vitest'
import { type Context, createApp } from '../../index.js'
import { memoryLogger, pause } from '../helpers/server.js'

const LISTENER = (): void => undefined

describe('c.holdUntilClientCloses() through app.request()', () => {
  it('calls the listener once at the end of each kind of reply, and sends Connection: close', async () => {
    const events: string[] = []
    const hold = (c: Context): void =>
      c.holdUntilClientCloses(() => events.push(`closed ${c.req.path}`), { timeoutMs: 1_000 })
    const app = createApp({ logger: memoryLogger().logger })
      .get('/text', c => {
        hold(c)
        return c.text('Hello')
      })
      .get('/fails', c => {
        hold(c)
        throw new Error('The stock service is down.')
      })
      .get('/stream', c => {
        hold(c)
        return c.stream(async stream => {
          await stream.write('first')
          await pause(20)
          events.push('last write')
          await stream.write('last')
        })
      })

    const text = await app.request('/text')
    const failure = await app.request('/fails')
    const stream = await app.request('/stream')
    expect(await text.text()).toBe('Hello')
    expect(await stream.text()).toBe('firstlast')
    await pause(20)

    expect([text, failure, stream].map(response => response.headers.get('connection'))).toEqual([
      'close',
      'close',
      'close',
    ])
    expect(failure.status).toBe(500)
    expect(events).toEqual(['closed /text', 'closed /fails', 'last write', 'closed /stream'])
  })

  it.each([
    ['a listener that is not a function', 'closed', { timeoutMs: 1_000 }],
    ['no options', LISTENER, undefined],
    ['no limit', LISTENER, {}],
    ['a limit of 0', LISTENER, { timeoutMs: 0 }],
    ['a negative limit', LISTENER, { timeoutMs: -1 }],
    ['a fraction of a millisecond', LISTENER, { timeoutMs: 1.5 }],
    ['a limit that is not a number', LISTENER, { timeoutMs: Number.NaN }],
    ['a limit without an end', LISTENER, { timeoutMs: Number.POSITIVE_INFINITY }],
    ['a limit past the longest timer of Node.js', LISTENER, { timeoutMs: 2_147_483_648 }],
    ['a limit in text', LISTENER, { timeoutMs: '1000' }],
  ])('throws INVALID_HOLD for %s, and leaves the reply without a hold', async (_case, listener, options) => {
    let code: unknown
    const app = createApp().get('/page', c => {
      try {
        Reflect.apply(c.holdUntilClientCloses, c, [listener, options])
      } catch (error) {
        code = Reflect.get(Object(error), 'code')
      }
      return c.text('page')
    })

    const response = await app.request('/page')

    expect(code).toBe('INVALID_HOLD')
    expect(response.headers.get('connection')).toBeNull()
  })
})
