import type { HttpResponse } from 'uWebSockets.js'
import type { CORK_BUFFER_BYTES } from '../constants.js'
import type { Context } from '../context.js'
import { closesBeforeBodyEnds, type Exchange } from '../exchange/index.js'
import { closeAfterLingering, dropConnection } from './close.js'
import { ClosingStream } from './stream.js'

/**
 * Sends a body with a length while uWebSockets.js keeps the response pending. uWebSockets.js gives
 * the package no way to observe or close a socket once its response ends. The object passes the
 * declared length with the first byte of the body, so that uWebSockets.js writes the right
 * `Content-Length` header. With every later write, it passes a length that is one byte longer, so
 * that uWebSockets.js keeps the response pending.
 *
 * @internal
 */
export class PendingStream extends ClosingStream {
  protected readonly res: HttpResponse
  protected readonly declaredLength: number
  #headSent = false

  /**
   * Creates the stream of one response.
   *
   * @param res - The package passes the response of uWebSockets.js.
   * @param exchange - The package passes the state of the request.
   * @param context - The package passes the context of the request.
   * @param length - The body has this many bytes, which must be at least 2, and it is `undefined` for a chunked body.
   */
  constructor(res: HttpResponse, exchange: Exchange, context: Context, length: number | undefined) {
    super(res, exchange, context, length)
    this.res = res
    this.declaredLength = length ?? 0
  }

  protected override requiresHold(): boolean {
    return false
  }

  protected override tryEnd(bytes: Uint8Array): [boolean, boolean] {
    const { res, declaredLength } = this
    let rest = bytes
    if (!this.#headSent) {
      this.#headSent = true
      const [firstWritten] = res.tryEnd(bytes.subarray(0, 1), declaredLength)
      if (!firstWritten) return [false, false]
      rest = bytes.subarray(1)
    }
    const written = rest.byteLength === 0 || res.tryEnd(rest, declaredLength + 1)[0]
    return [written, written && res.getWriteOffset() === declaredLength]
  }
}

/**
 * Sends a whole reply of more than {@link CORK_BUFFER_BYTES} and closes the connection once the
 * socket takes the last byte. uWebSockets.js passes a write of that length straight to the socket,
 * and it does the same with a write of any length inside `onWritable`. The socket therefore has the
 * whole reply once the last write succeeds. When more of the request body is on its way at that
 * point, the package discards the rest of the body before it closes the connection, because the
 * operating system can reset a connection that closes with unread bytes, and the client can then
 * lose the reply. {@link closeAfterLingering} closes the connection when the end of the body is late.
 *
 * @internal
 */
export class ClosingReply extends PendingStream {
  readonly #exchange: Exchange

  /**
   * Creates the stream of one reply.
   *
   * @param res - The package passes the response of uWebSockets.js.
   * @param exchange - The package passes the state of the request.
   * @param context - The package passes the context of the request.
   * @param length - The body has this many bytes.
   */
  constructor(res: HttpResponse, exchange: Exchange, context: Context, length: number) {
    super(res, exchange, context, length)
    this.#exchange = exchange
  }

  protected override endReply(): void {
    const exchange = this.#exchange
    if (closesBeforeBodyEnds(exchange)) {
      exchange.lingering = true
      closeAfterLingering(this.res, exchange)
    }
    exchange.end()
    exchange.arrival.onEnd(() => {
      setImmediate(() => {
        if (!exchange.disconnected) dropConnection(this.res, exchange)
      })
    })
  }
}
