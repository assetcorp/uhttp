import type { HttpResponse } from 'uWebSockets.js'
import { logServerError } from '../chain.js'
import { CORK_BUFFER_BYTES, DRAIN_PROBE_BYTES, STREAM_PIECE_BYTES } from '../constants.js'
import type { Context } from '../context.js'
import { closesBeforeBodyEnds, type Exchange } from '../exchange/index.js'
import { type ResponseStream, type StreamProducer, streamShortfallError, streamWriteError } from '../reply.js'
import { closeConnection } from './close.js'
import { holdForBody } from './hold.js'
import { StallGuard } from './stall.js'

interface QueuedChunk {
  readonly bytes: Uint8Array
  readonly resolve: (written: boolean) => void
}

interface PartialChunk {
  readonly bytes: Uint8Array
  readonly baseOffset: number
}

function toBytes(chunk: string | Uint8Array): Uint8Array {
  return typeof chunk === 'string' ? Buffer.from(chunk) : chunk
}

/**
 * The package writes a streamed body to uWebSockets.js through this object. It writes a body of
 * unknown length with `write()` and a body of known length with `tryEnd()`. Whenever the client
 * reads slowly, the package waits for `onWritable` before it writes more, while a
 * {@link StallGuard} keeps the connection open. When the connection closes after the response and
 * the client is yet to send the end of the request body, the object holds the end of the response
 * until the last byte of the body arrives. Once {@link holdForBody} gives up on that byte, the
 * object sends all but the last byte of the reply and waits for the socket to drain. It then pauses
 * the socket, so that the package reads no more of the body, and sends the rest, which ends the
 * response. uWebSockets.js then closes the idle connection, or closes it at once for a request with
 * `Connection: close`.
 *
 * @internal
 */
export class NativeStream implements ResponseStream {
  readonly #res: HttpResponse
  readonly #exchange: Exchange
  readonly #context: Context
  readonly #length: number | undefined
  readonly #queue: QueuedChunk[] = []
  #accepted = 0
  #blocked = false
  #partial: PartialChunk | undefined
  #unsent: Uint8Array | undefined
  #stall: StallGuard | undefined
  #held: QueuedChunk | undefined
  #waiter: ((written: boolean) => void) | undefined
  #returned = false
  #finishing = false
  #stopRequested = false
  #readingStopped = false

  /**
   * Creates the stream of one response.
   *
   * @param res - The package passes the response of uWebSockets.js.
   * @param exchange - The package passes the state of the request.
   * @param context - The package passes the context of the request, and it logs a failure with the method and the path of that request.
   * @param length - You declared this length in bytes, and it is `undefined` for a chunked body.
   */
  constructor(res: HttpResponse, exchange: Exchange, context: Context, length: number | undefined) {
    this.#res = res
    this.#exchange = exchange
    this.#context = context
    this.#length = length
    exchange.onClose(() => this.#release())
  }

  get closed(): boolean {
    return this.#exchange.closed
  }

  onClose(listener: () => void): void {
    this.#exchange.onClose(listener)
  }

  protected logFailure(error: unknown): void {
    logServerError(this.#exchange.runtime.logger, error, this.#context.req.method, this.#context.req.path)
  }

  write(chunk: string | Uint8Array): Promise<boolean> {
    if (this.#exchange.closed) return Promise.resolve(false)
    const bytes = toBytes(chunk)
    const error = streamWriteError(this.#returned, this.#accepted, bytes.byteLength, this.#length)
    if (error !== undefined) return Promise.reject(error)
    if (bytes.byteLength === 0) return Promise.resolve(true)
    this.#accepted += bytes.byteLength
    if (this.#accepted === this.#length && this.#holdsEnd()) return this.#hold(bytes)
    if (this.#blocked) {
      return new Promise(resolve => {
        this.#queue.push({ bytes, resolve })
      })
    }
    if (this.send(bytes)) return Promise.resolve(true)
    return new Promise(resolve => {
      this.#waiter = resolve
    })
  }

  /**
   * Starts the producer, and ends the response once the producer returns. When the producer
   * throws, the method closes the connection, so that the client can detect the truncated body.
   *
   * @param produce - The package passes the stream producer of the reply.
   */
  start(produce: StreamProducer): void {
    if (this.chunked) this.#res.beginWrite()
    this.#res.onWritable(offset => this.writable(offset))
    let result: void | Promise<void>
    try {
      result = produce(this)
    } catch (error) {
      this.#fail(error)
      return
    }
    Promise.resolve(result).then(
      () => this.#producerReturned(),
      error => this.#fail(error),
    )
  }

  /**
   * Sends the rest of a whole reply once the socket has room for it, and ends the response.
   *
   * @param rest - The package passes a copy of the bytes that the socket refuses.
   */
  finish(rest: Uint8Array): void {
    this.#returned = true
    this.#accepted = this.#length ?? 0
    this.#res.onWritable(offset => this.writable(offset))
    this.send(rest)
  }

  protected get chunked(): boolean {
    return this.#length === undefined
  }

  protected openStallGuard(): StallGuard | undefined {
    return new StallGuard(this.#res, this.#exchange)
  }

  protected get blocked(): boolean {
    return this.#blocked
  }

  protected tryEnd(bytes: Uint8Array): [boolean, boolean] {
    return this.#res.tryEnd(bytes, this.#length ?? 0)
  }

  protected endBody(): void {
    this.#res.end()
  }

  protected endReply(): void {
    this.#exchange.end()
  }

  protected send(bytes: Uint8Array): boolean {
    const sent = this.chunked ? this.#sendPieces(bytes) : this.#sendDeclared(bytes)
    if (sent) return true
    this.#blocked = true
    this.#stall ??= this.openStallGuard()
    this.#stall?.moved(true)
    return false
  }

  #sendPieces(bytes: Uint8Array): boolean {
    let rest = bytes
    while (rest.byteLength > CORK_BUFFER_BYTES) {
      const size = Math.min(rest.byteLength - DRAIN_PROBE_BYTES, STREAM_PIECE_BYTES)
      const written = this.#writeChunk(rest.subarray(0, size))
      rest = rest.subarray(size)
      if (written) continue
      this.#unsent = rest
      return false
    }
    return this.#writeChunk(rest)
  }

  #writeChunk(bytes: Uint8Array): boolean {
    let written = false
    this.#res.cork(() => {
      written = this.#res.write(bytes)
    })
    return written
  }

  #sendDeclared(bytes: Uint8Array): boolean {
    const baseOffset = this.#res.getWriteOffset()
    const size = bytes.byteLength
    const end = baseOffset + size
    const fitsCork = size > 1 && size <= CORK_BUFFER_BYTES
    const splits = fitsCork && baseOffset > 0 && end === this.#length && end > CORK_BUFFER_BYTES
    const pieces = splits ? [bytes.subarray(0, -1), bytes.subarray(-1)] : [bytes]
    for (const piece of pieces) {
      const [ok, done] = this.#tryEndCorked(piece)
      if (done) {
        this.endReply()
        return true
      }
      if (ok) continue
      this.#partial = { bytes, baseOffset }
      return false
    }
    return true
  }

  #tryEndCorked(bytes: Uint8Array): [boolean, boolean] {
    let result: [boolean, boolean] = [false, false]
    this.#res.cork(() => {
      result = this.tryEnd(bytes)
    })
    return result
  }

  #sendUnsent(bytes: Uint8Array): boolean {
    const drained = this.#writeChunk(bytes.subarray(0, 1))
    const rest = bytes.byteLength > 1 ? bytes.subarray(1) : undefined
    this.#unsent = drained ? undefined : rest
    if (rest === undefined) return true
    return drained && this.#sendPieces(rest)
  }

  protected writable(offset: number): boolean {
    if (this.#exchange.closed) return true
    this.#stall?.moved(true)
    if (this.#unsent !== undefined && !this.#sendUnsent(this.#unsent)) return false
    const partial = this.#partial
    if (partial !== undefined) {
      const [ok, done] = this.tryEnd(partial.bytes.subarray(offset - partial.baseOffset))
      if (done) {
        this.#partial = undefined
        this.endReply()
        return true
      }
      if (!ok) return false
      this.#partial = undefined
    }
    this.#blocked = false
    this.#stall?.moved(false)
    this.#resolveWaiter(true)
    this.#drain()
    return true
  }

  #drain(): void {
    while (!this.#blocked && !this.#exchange.closed) {
      const next = this.#queue.shift()
      if (next === undefined) break
      if (this.send(next.bytes)) {
        next.resolve(true)
        continue
      }
      this.#waiter = next.resolve
    }
    if (this.#blocked) return
    if (this.#stopRequested && !this.#readingStopped) this.#stopReadingOnceDrained()
    else if (this.#finishing) this.#complete()
  }

  #resolveWaiter(written: boolean): void {
    const waiter = this.#waiter
    this.#waiter = undefined
    waiter?.(written)
  }

  #release(): void {
    this.#resolveWaiter(false)
    for (const queued of this.#queue.splice(0)) queued.resolve(false)
    const held = this.#held
    this.#held = undefined
    held?.resolve(false)
  }

  #producerReturned(): void {
    this.#returned = true
    if (this.#exchange.closed) return
    this.#finishing = true
    if (!this.#blocked) this.#complete()
  }

  #complete(): void {
    this.#finishing = false
    if (this.#exchange.closed || this.#held !== undefined) return
    const shortfall = streamShortfallError(this.#accepted, this.#length)
    if (shortfall !== undefined) {
      this.#fail(shortfall)
      return
    }
    this.#exchange.settleBody()
    const res = this.#res
    if (this.#holdsEnd()) {
      this.waitForBody(
        res,
        this.#exchange,
        () => this.#complete(),
        () => this.#stopReadingOnceDrained(),
      )
      return
    }
    res.cork(() => this.endBody())
    this.endReply()
  }

  #holdsEnd(): boolean {
    return !this.#readingStopped && this.requiresHold(this.#exchange)
  }

  protected requiresHold(exchange: Exchange): boolean {
    return closesBeforeBodyEnds(exchange)
  }

  protected waitForBody(res: HttpResponse, exchange: Exchange, resume: () => void, stop: () => void): void {
    holdForBody(res, exchange, resume, stop)
  }

  #stopReadingOnceDrained(): void {
    this.#stopRequested = true
    if (this.#exchange.closed || this.#blocked) return
    const held = this.#held
    if (held !== undefined && held.bytes.byteLength > 1) {
      this.#held = { bytes: held.bytes.subarray(-1), resolve: held.resolve }
      if (!this.send(held.bytes.subarray(0, -1))) return
    }
    this.#readingStopped = true
    this.#res.pause()
    if (this.#held === undefined) this.#complete()
    else this.#releaseHeld()
  }

  #hold(bytes: Uint8Array): Promise<boolean> {
    return new Promise(resolve => {
      this.#held = { bytes, resolve }
      this.waitForBody(
        this.#res,
        this.#exchange,
        () => this.#releaseHeld(),
        () => this.#stopReadingOnceDrained(),
      )
    })
  }

  #releaseHeld(): void {
    const held = this.#held
    this.#held = undefined
    if (held === undefined || this.#exchange.closed) return
    if (this.#blocked) {
      this.#queue.push(held)
      return
    }
    if (this.send(held.bytes)) held.resolve(true)
    else this.#waiter = held.resolve
  }

  #fail(error: unknown): void {
    this.#returned = true
    this.logFailure(error)
    if (this.#exchange.closed) return
    setImmediate(() => closeConnection(this.#res, this.#exchange))
  }
}

/**
 * Sends the last byte of a fixed-length stream or the terminator of a chunked stream after the
 * socket has drained and the server has stopped reading further requests.
 *
 * @internal
 */
export class ClosingStream extends NativeStream {
  override onClose(listener: () => void): void {
    super.onClose(() => {
      try {
        const result: unknown = listener()
        if (result instanceof Promise) result.catch(error => this.logFailure(error))
      } catch (error) {
        this.logFailure(error)
      }
    })
  }

  protected override requiresHold(): boolean {
    return true
  }

  protected override waitForBody(res: HttpResponse, exchange: Exchange, _resume: () => void, stop: () => void): void {
    const finish = (): void => {
      setImmediate(stop)
    }
    if (!holdForBody(res, exchange, finish, finish)) finish()
  }
}
