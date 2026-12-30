import type { HttpResponse } from 'uWebSockets.js'
import {
  CORK_BUFFER_BYTES,
  DRAIN_PROBE_BYTES,
  SOCKET_BUFFERS_BYTES,
  STREAM_PIECE_BYTES,
  TAIL_CHECK_MS,
} from '../constants.js'
import type { Exchange } from '../exchange/index.js'

let bodiesWithTail: ChunkedBody[] = []

function sendIdleTails(): void {
  bodiesWithTail = bodiesWithTail.filter(body => body.keepsTail())
  if (bodiesWithTail.length > 0) setTimeout(sendIdleTails, TAIL_CHECK_MS)
}

/**
 * Writes the body of a stream without a length to uWebSockets.js. For a write that the socket
 * refuses, uWebSockets.js copies the bytes into its buffer, and it reports whether that buffer is
 * empty only in response to another write. Once the body is longer than {@link SOCKET_BUFFERS_BYTES},
 * the object therefore keeps back the last {@link DRAIN_PROBE_BYTES} bytes of a long chunk, so that
 * it always has a byte to ask with. When the socket takes the rest of the chunk, those bytes go out
 * in the same call as the next chunk. When no chunk follows, a timer that every stream of the thread
 * shares sends them at its second check.
 *
 * @internal
 */
export class ChunkedBody {
  readonly #res: HttpResponse
  readonly #exchange: Exchange
  #size = 0
  #unsent: Uint8Array | undefined
  #tail: Uint8Array | undefined
  #hasTail = false
  #hasRecentTail = false
  #isChecked = false

  /**
   * Creates the body of one response.
   *
   * @param res - The package passes the response of uWebSockets.js.
   * @param exchange - The package passes the state of the request.
   */
  constructor(res: HttpResponse, exchange: Exchange) {
    this.#res = res
    this.#exchange = exchange
  }

  /**
   * Writes one chunk of the body.
   *
   * @param bytes - The package passes the chunk, which must be the same until the method or
   * {@link ChunkedBody.resume} returns `true`.
   * @returns The method returns `false` when the socket is full.
   */
  send(bytes: Uint8Array): boolean {
    this.#size += bytes.byteLength
    if (bytes.byteLength <= CORK_BUFFER_BYTES || this.#size <= SOCKET_BUFFERS_BYTES) return this.#write(bytes)
    return this.#sendLong(bytes)
  }

  /**
   * Goes on with the chunk that waits for the socket, once the socket has room.
   *
   * @returns The method returns `true` when no chunk waits any longer.
   */
  resume(): boolean {
    const unsent = this.#unsent
    if (unsent === undefined) return true
    const drained = this.#write(unsent.subarray(0, 1))
    const rest = unsent.byteLength > 1 ? unsent.subarray(1) : undefined
    this.#unsent = drained ? undefined : rest
    if (rest === undefined) return true
    if (!drained) return false
    return rest.byteLength <= CORK_BUFFER_BYTES ? this.#write(rest) : this.#sendLong(rest)
  }

  /** Writes the bytes that the object keeps back, inside the cork of the caller. */
  writeTail(): void {
    if (!this.#hasTail || this.#tail === undefined) return
    this.#hasTail = false
    this.#res.write(this.#tail)
  }

  /**
   * Sends the bytes that the object keeps back, unless a chunk arrives after the previous check.
   *
   * @returns The method returns `true` when the object can keep the bytes until the next check.
   */
  keepsTail(): boolean {
    const isRecent = this.#hasRecentTail
    this.#hasRecentTail = false
    if (isRecent && !this.#exchange.closed) return true
    this.#isChecked = false
    if (this.#hasTail && !this.#exchange.closed) this.#res.cork(() => this.writeTail())
    return false
  }

  #sendLong(bytes: Uint8Array): boolean {
    const tailStart = bytes.byteLength - DRAIN_PROBE_BYTES
    let start = 0
    while (start < tailStart) {
      const end = Math.min(start + STREAM_PIECE_BYTES, tailStart)
      const written = this.#write(bytes.subarray(start, end))
      start = end
      if (written) continue
      this.#unsent = bytes.subarray(start)
      return false
    }
    this.#keepTail(bytes, tailStart)
    return true
  }

  #write(bytes: Uint8Array): boolean {
    const res = this.#res
    let written = false
    res.cork(() => {
      if (this.#hasTail) this.writeTail()
      written = res.write(bytes)
    })
    return written
  }

  #keepTail(bytes: Uint8Array, start: number): void {
    this.#tail ??= Buffer.allocUnsafe(DRAIN_PROBE_BYTES)
    const tail = this.#tail
    for (let at = 0; at < DRAIN_PROBE_BYTES; at++) tail[at] = bytes[start + at] ?? 0
    this.#hasTail = true
    this.#hasRecentTail = true
    if (this.#isChecked) return
    this.#isChecked = true
    if (bodiesWithTail.push(this) === 1) setTimeout(sendIdleTails, TAIL_CHECK_MS)
  }
}
