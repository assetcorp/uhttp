import type { HttpResponse } from 'uWebSockets.js'
import { CONNECTION_REFRESH_MS, REPLY_STALL_MS } from '../constants.js'
import type { Exchange } from '../exchange/index.js'
import { closeConnection } from './close.js'

/**
 * Restarts the idle count of uWebSockets.js, which closes a connection when the client reads
 * nothing for 10 seconds. Only a pause followed by a resume restarts that count without a write.
 * uWebSockets.js restores the events of the last socket that it pauses, so the function makes both
 * calls together.
 *
 * @param res - The package passes the response of uWebSockets.js, whose socket is not paused.
 * @internal
 */
export function refreshConnection(res: HttpResponse): void {
  res.pause()
  res.resume()
}

/**
 * The package keeps the connection of one reply open through this object while the client reads
 * slowly. The object closes the connection once the client reads nothing for
 * {@link REPLY_STALL_MS} milliseconds.
 *
 * @internal
 */
export class StallGuard {
  readonly #res: HttpResponse
  readonly #exchange: Exchange
  #blocked = false
  #movedAt = 0

  /**
   * Starts the guard of one reply, which stops when the reply ends or the connection closes.
   *
   * @param res - The package passes the response of uWebSockets.js.
   * @param exchange - The package passes the state of the request.
   */
  constructor(res: HttpResponse, exchange: Exchange) {
    this.#res = res
    this.#exchange = exchange
    const timer = setInterval(() => this.#check(), CONNECTION_REFRESH_MS)
    exchange.onClose(() => clearInterval(timer))
  }

  /**
   * Records that the socket fills up or has room again, and restarts the count of the time without
   * a read.
   *
   * @param blocked - The package passes `true` while the reply waits for the client.
   */
  moved(blocked: boolean): void {
    this.#blocked = blocked
    this.#movedAt = performance.now()
  }

  #check(): void {
    if (!this.#blocked || this.#exchange.closed) return
    if (performance.now() - this.#movedAt >= REPLY_STALL_MS) closeConnection(this.#res, this.#exchange)
    else refreshConnection(this.#res)
  }
}
