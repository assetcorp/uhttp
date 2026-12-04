import type { HttpRequest, HttpResponse, TemplatedApp } from 'uWebSockets.js'
import { LINGERING_CLOSE_MS } from '../constants.js'
import { remoteAddressOf } from './close.js'

type Handler<Args extends unknown[]> = (res: HttpResponse, req: HttpRequest, ...rest: Args) => void

interface Connection {
  resume: () => void
  release: () => void
  admitted: boolean
}

function peerOf(res: HttpResponse): string {
  return `${remoteAddressOf(res)}:${res.getRemotePort()}`
}

/**
 * Admits one request or WebSocket upgrade per TCP connection. On a wildcard listener, clients
 * can reuse a source port against different local addresses. uWebSockets.js reports the peer
 * address alone, so the listener reads those connections in the order that it accepted them.
 *
 * @internal
 */
export class FirstRequest {
  readonly #peers = new Map<string, Set<Connection>>()
  #current: Connection | undefined

  /**
   * Attaches the accept handler before the listener starts accepting connections.
   *
   * @param native - The package passes the native listener for this generation.
   */
  listen(native: TemplatedApp): void {
    const accept: Parameters<TemplatedApp['filter']>[0] = (res, change) => {
      if (Number(change) > 0) this.#accept(res)
    }
    native.filter(accept)
  }

  #accept(res: HttpResponse): void {
    const peer = peerOf(res)
    const queue = this.#peers.get(peer) ?? new Set<Connection>()
    const connection: Connection = {
      admitted: false,
      resume: () => res.resume(),
      release: () => {
        const first = queue.values().next().value
        if (!queue.delete(connection)) return
        if (queue.size === 0) this.#peers.delete(peer)
        else if (first === connection) queue.values().next().value?.resume()
      },
    }
    if (queue.size === 0) this.#peers.set(peer, queue)
    else res.pause()
    queue.add(connection)
    res.onAborted(connection.release)
  }

  /**
   * Attaches the current connection to its exchange so that a disconnect or a completed response
   * can release the next connection once the native parser returns.
   *
   * @param exchange - The package passes the exchange that it created inside the native handler.
   */
  track(exchange: { onClose(listener: () => void): void }): void {
    const connection = this.#current
    if (connection === undefined) return
    exchange.onClose(() => {
      setImmediate(connection.release)
    })
  }

  /**
   * Wraps an HTTP or WebSocket upgrade handler to refuse requests after the first response.
   *
   * @param handler - The package passes the handler that serves the request.
   * @returns The listener calls the returned handler for each request.
   */
  guard<Args extends unknown[]>(handler: Handler<Args>): Handler<Args> {
    return (res, req, ...rest) => {
      const first = this.#peers.get(peerOf(res))?.values().next().value
      if (first === undefined || first.admitted) {
        const timer = setTimeout(() => res.close(), LINGERING_CLOSE_MS)
        res.onAborted(() => clearTimeout(timer))
        res.resume()
        res.cork(() => undefined)
        return
      }
      first.admitted = true
      this.#current = first
      try {
        handler(res, req, ...rest)
      } finally {
        this.#current = undefined
      }
    }
  }
}
