import type { HttpResponse } from 'uWebSockets.js'
import {
  HELD_CONNECTION_REFRESH_MS,
  HELD_REPLY_STALL_MS,
  HELD_STREAM_TRAILER_NAME,
  HELD_STREAM_TRAILER_VALUE,
} from '../constants.js'
import type { Context } from '../context.js'
import { type ConnectionHold, closesBeforeBodyEnds, type Exchange } from '../exchange/index.js'
import { headerBytes } from '../headers.js'
import { bodyByteLength, type Reply, type ReplyStream, statusHasBody } from '../reply.js'
import { dropConnection, watchAbort } from './close.js'
import { writeHead } from './head.js'
import { responseBytes } from './linger.js'
import { ClosingStream } from './stream.js'

const CONNECTION = headerBytes('connection')
const CLOSE = headerBytes('close')
const TRAILER = headerBytes('trailer')
const TRAILER_NAMES = headerBytes(HELD_STREAM_TRAILER_NAME)
const LAST_CHUNK_AND_TRAILER_NAME = headerBytes(`0\r\n${HELD_STREAM_TRAILER_NAME}`)
const TRAILER_VALUE_AND_LINE_BREAK = headerBytes(`${HELD_STREAM_TRAILER_VALUE}\r\n`)
const SHORTEST_SPLITTABLE_BODY_BYTES = 2

class HeldConnection {
  readonly #res: HttpResponse
  readonly #exchange: Exchange
  readonly #hold: ConnectionHold
  #limit: ReturnType<typeof setTimeout> | undefined
  #blocked = false
  #complete = false

  constructor(res: HttpResponse, exchange: Exchange, hold: ConnectionHold) {
    this.#res = res
    this.#exchange = exchange
    this.#hold = hold
    watchAbort(res, exchange)
    res.onWritable(() => {
      this.drain()
      this.moved(false)
      return true
    })
    const refresh = setInterval(() => this.#refresh(), HELD_CONNECTION_REFRESH_MS)
    exchange.onDisconnect(() => {
      clearInterval(refresh)
      clearTimeout(this.#limit)
    })
  }

  drain(): void {
    this.#res.cork(() => undefined)
  }

  filled(): void {
    if (this.#blocked) return
    this.#blocked = true
    this.#restartLimit()
  }

  moved(blocked: boolean): void {
    this.#blocked = blocked
    if (blocked || this.#complete) this.#restartLimit()
    else clearTimeout(this.#limit)
  }

  complete(): void {
    const exchange = this.#exchange
    this.#complete = true
    this.#hold.outlastsReply = true
    this.#restartLimit()
    if (closesBeforeBodyEnds(exchange)) {
      exchange.lingering = true
      exchange.arrival.onEnd(() => {
        exchange.lingering = false
      })
    }
    exchange.end()
  }

  #restartLimit(): void {
    clearTimeout(this.#limit)
    if (this.#exchange.disconnected) return
    const { timeoutMs } = this.#hold
    this.#limit = setTimeout(
      () => dropConnection(this.#res, this.#exchange),
      this.#complete ? timeoutMs : Math.max(timeoutMs, HELD_REPLY_STALL_MS),
    )
  }

  #refresh(): void {
    const uploading = this.#exchange.startedArrival?.arriving === true
    if (uploading && !this.#blocked && !this.#complete) return
    this.#res.pause()
    this.#res.resume()
  }
}

class HeldStream extends ClosingStream {
  readonly #res: HttpResponse
  readonly #connection: HeldConnection
  readonly #declaredLength: number
  #headSent = false

  constructor(
    res: HttpResponse,
    exchange: Exchange,
    context: Context,
    connection: HeldConnection,
    length: number | undefined,
  ) {
    super(res, exchange, context, length)
    this.#res = res
    this.#connection = connection
    this.#declaredLength = length ?? 0
  }

  protected override get chunked(): boolean {
    return this.#declaredLength < SHORTEST_SPLITTABLE_BODY_BYTES
  }

  protected override requiresHold(): boolean {
    return false
  }

  protected override send(bytes: Uint8Array): boolean {
    const written = super.send(bytes)
    if (!written) this.#connection.filled()
    return written
  }

  protected override writable(offset: number): boolean {
    this.#connection.drain()
    const drained = super.writable(offset)
    this.#connection.moved(this.blocked)
    return drained
  }

  protected override tryEnd(bytes: Uint8Array): [boolean, boolean] {
    const res = this.#res
    const length = this.#declaredLength
    let rest = bytes
    if (!this.#headSent) {
      this.#headSent = true
      const [firstWritten] = res.tryEnd(bytes.subarray(0, 1), length)
      if (!firstWritten) return [false, false]
      rest = bytes.subarray(1)
    }
    const written = rest.byteLength === 0 || res.tryEnd(rest, length + 1)[0]
    return [written, written && res.getWriteOffset() === length]
  }

  protected override endBody(): void {
    this.#res.writeHeader(LAST_CHUNK_AND_TRAILER_NAME, TRAILER_VALUE_AND_LINE_BREAK)
  }

  protected override endReply(): void {
    this.#connection.complete()
  }
}

function splits(length: number | undefined): length is number {
  return length !== undefined && length >= SHORTEST_SPLITTABLE_BODY_BYTES
}

/**
 * Sends a streamed reply and then keeps the connection open until the client closes it. The caller
 * writes the status, the headers, and `Connection: close` first. uWebSockets.js gives the package no
 * way to observe or close a socket once its response ends, so the package sends the whole reply
 * while uWebSockets.js keeps the response pending.
 *
 * When your code declares the length of the stream, the package passes that length with the first
 * byte of the body, so that uWebSockets.js writes the right `Content-Length` header. With every
 * later write, the package passes a length that is one byte longer, so that uWebSockets.js keeps
 * the response pending. A length below 2 bytes leaves no second write, so the package sends such a
 * stream in chunks. It also sends a stream without a length in chunks. After the last chunk, the
 * package writes a trailer field, because uWebSockets.js offers no raw write at that point apart
 * from a header line.
 *
 * @param res - The package passes the response of uWebSockets.js inside a cork.
 * @param exchange - The package passes the state of the request.
 * @param hold - The package passes the record of the hold.
 * @param stream - The package passes the producer of the body and its length.
 * @internal
 */
export function startHeldStream(
  res: HttpResponse,
  exchange: Exchange,
  hold: ConnectionHold,
  stream: ReplyStream,
): void {
  const { length, produce } = stream
  const connection = new HeldConnection(res, exchange, hold)
  if (!splits(length)) res.writeHeader(TRAILER, TRAILER_NAMES)
  new HeldStream(res, exchange, hold.context, connection, length).start(produce)
}

/**
 * Sends a reply without a stream, or the headers of a reply that has no body, and then keeps the
 * connection open until the client closes it. The package copies the bytes of the body, because it
 * can write the end of a long body after your handler returns.
 *
 * @param res - The package passes the response of uWebSockets.js inside a cork.
 * @param exchange - The package passes the state of the request, which stores the headers.
 * @param hold - The package passes the record of the hold.
 * @param reply - The package passes the reply to write.
 * @param head - The package passes `true` for a HEAD request, whose reply has the length of the body alone.
 * @internal
 */
export function writeHeldReply(
  res: HttpResponse,
  exchange: Exchange,
  hold: ConnectionHold,
  reply: Reply,
  head: boolean,
): void {
  const { body } = reply
  const length = bodyByteLength(body)
  if (head || !statusHasBody(reply.status) || body === null || !splits(length)) {
    const connection = new HeldConnection(res, exchange, hold)
    res.writeStatus(responseBytes(exchange, reply, head))
    connection.complete()
    return
  }
  const bytes = Buffer.from(body)
  writeHead(res, exchange, reply)
  res.writeHeader(CONNECTION, CLOSE)
  startHeldStream(res, exchange, hold, {
    length,
    produce: stream => {
      void stream.write(bytes)
    },
  })
}
