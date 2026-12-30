import { logServerError } from '../chain.js'
import { MAX_HOLD_TIMEOUT_MS, MIN_HOLD_TIMEOUT_MS } from '../constants.js'
import type { Context } from '../context.js'
import { UhttpError } from '../errors.js'
import type { Exchange } from './state.js'

/**
 * The package keeps this record for a request whose connection it holds open after the reply until
 * the client closes that connection.
 *
 * @internal
 */
export interface ConnectionHold {
  /** The package logs an error of a listener with the method and the path of this context. */
  readonly context: Context
  /** The package closes the connection itself this many milliseconds after the end of the reply. */
  timeoutMs: number
  /**
   * This is `true` once the package keeps the connection open after the end of the reply. While it
   * is `false`, the end of the reply is the last event that the package can observe, so the package
   * calls the listeners at that point.
   */
  outlastsReply: boolean
}

const holds = new WeakMap<Exchange, ConnectionHold>()

/**
 * Returns the record of a request whose connection the package holds open after the reply. For a
 * request without {@link Exchange.closeAfterReply}, the function returns before it looks for a
 * record, because {@link holdConnection} always sets that flag.
 *
 * @param exchange - The package passes the state of the request.
 * @returns The function returns `undefined` when your code asked for no hold.
 * @internal
 */
export function holdOf(exchange: Exchange): ConnectionHold | undefined {
  return exchange.closeAfterReply ? holds.get(exchange) : undefined
}

function checkedTimeout(timeoutMs: unknown): number {
  const valid =
    typeof timeoutMs === 'number' &&
    Number.isSafeInteger(timeoutMs) &&
    timeoutMs >= MIN_HOLD_TIMEOUT_MS &&
    timeoutMs <= MAX_HOLD_TIMEOUT_MS
  if (!valid) {
    throw new UhttpError(
      'INVALID_HOLD',
      `The timeoutMs of a held connection must be a whole number from ${MIN_HOLD_TIMEOUT_MS} to ${MAX_HOLD_TIMEOUT_MS}, and your code passed ${String(timeoutMs)}.`,
    )
  }
  return timeoutMs
}

function calledOnce(context: Context, exchange: Exchange, listener: () => unknown): () => void {
  let called = false
  const log = (error: unknown): void =>
    logServerError(exchange.runtime.logger, error, context.req.method, context.req.path)
  return () => {
    if (called) return
    called = true
    try {
      const result = listener()
      if (result instanceof Promise) result.catch(log)
    } catch (error) {
      log(error)
    }
  }
}

/**
 * Makes the package send the reply with `Connection: close` and hold the connection open after it
 * until the client closes the connection. The function sets {@link Exchange.closeAfterReply}, so a
 * request without a hold takes no extra branch when the package writes its reply. A second call for
 * the same request adds its listener, and the package then applies the longer of the two limits.
 *
 * @param context - The package passes the context of the request.
 * @param exchange - The package passes the state of the request.
 * @param listener - The package calls this function once, when the connection closes.
 * @param timeoutMs - Your code passes the limit of the hold in milliseconds, which the function checks.
 * @throws {@link UhttpError} with the code `INVALID_HOLD` when the listener is not a function or
 * the limit is outside its range.
 * @internal
 */
export function holdConnection(context: Context, exchange: Exchange, listener: () => void, timeoutMs: unknown): void {
  if (typeof listener !== 'function') {
    throw new UhttpError('INVALID_HOLD', 'Pass holdUntilClientCloses() a function to call once the client closes.')
  }
  const checked = checkedTimeout(timeoutMs)
  const notify = calledOnce(context, exchange, listener)
  const known = holds.get(exchange)
  const hold = known ?? { context, timeoutMs: checked, outlastsReply: false }
  if (known === undefined) holds.set(exchange, hold)
  else known.timeoutMs = Math.max(known.timeoutMs, checked)
  exchange.closeAfterReply = true
  exchange.onDisconnect(notify)
  exchange.onClose(() => {
    if (!hold.outlastsReply) notify()
  })
}
