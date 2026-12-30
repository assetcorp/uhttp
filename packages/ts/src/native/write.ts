import type { HttpResponse } from 'uWebSockets.js'
import { defaultErrorReply } from '../chain.js'
import { CORK_BUFFER_BYTES, MAX_LENGTH_CERTAIN_TO_FIT_CORK } from '../constants.js'
import type { Context } from '../context.js'
import type { UhttpError } from '../errors.js'
import {
  closesBeforeBodyEnds,
  closesConnection,
  type Exchange,
  holdOf,
  lingersAfterReply,
  serverCloses,
} from '../exchange/index.js'
import { headerBytes } from '../headers.js'
import { bodyByteLength, errorReply, type Reply, type ReplyStream, statusHasBody } from '../reply.js'
import { followBody } from './body.js'
import { closeConnection, watchAbort } from './close.js'
import type { RequestFraming } from './framing.js'
import { foldedPlainHeadOf, okHeadOf, writeHead } from './head.js'
import { startHeldStream, writeHeldReply } from './held.js'
import { writeLingeringReply } from './linger.js'
import { ClosingReply } from './pending.js'
import { refuseLaterRequests } from './refuse.js'
import { ClosingStream, NativeStream } from './stream.js'
import { encodeText } from './text.js'

const OK_STATUS = 200
const CONNECTION = headerBytes('connection')
const CLOSE = headerBytes('close')

/**
 * Writes the current reply of a request to uWebSockets.js. For a reply with a body of up to
 * {@link CORK_BUFFER_BYTES}, the function writes the status, the headers, and the body in one cork.
 * When the client reads a longer body slowly, the response stays open until the socket takes the
 * whole body. For a streamed reply, the function writes the headers and then starts the producer.
 * For a HEAD request, it writes the headers with the length of the body, and it calls no stream
 * producer. The package discards the bytes of the request body that your code leaves unread, and it
 * closes the connection after the reply whenever {@link closesConnection} returns `true`. Before it
 * starts a stream, the function attaches the abort handler with {@link watchAbort}, because the
 * response stays open. When {@link holdOf} returns a record, the package keeps the connection open
 * after the reply.
 *
 * @param res - The package passes the response of uWebSockets.js inside a cork.
 * @param exchange - The package passes the state of the request, which stores the headers.
 * @param context - The package passes the context of the request.
 * @param reply - The package passes the reply to write.
 * @returns The function returns `true` when the response is over, and `false` when it stays open
 * for a stream or for a reply that closes the connection later.
 * @internal
 */
export function writeReply(res: HttpResponse, exchange: Exchange, context: Context, reply: Reply): boolean {
  if (exchange.closed) return true
  const head = context.req.method === 'HEAD'
  if (!head && writeReplyAlone(res, exchange, reply)) return true
  if (head || !statusHasBody(reply.status)) return endReply(res, exchange, reply, head)
  const { stream, body } = reply
  if (stream !== undefined) {
    watchAbort(res, exchange)
    exchange.body?.keepFlowing()
    startStream(res, exchange, context, reply, stream)
    return false
  }
  if (!canOverfillCork(body) || holdOf(exchange) !== undefined) return endReply(res, exchange, reply, head)
  return writeLongBody(res, exchange, context, reply, body)
}

function startStream(res: HttpResponse, exchange: Exchange, context: Context, reply: Reply, stream: ReplyStream): void {
  writeHead(res, exchange, reply)
  let Stream = NativeStream
  if (serverCloses(exchange)) {
    res.writeHeader(CONNECTION, CLOSE)
    const hold = holdOf(exchange)
    if (hold !== undefined) {
      startHeldStream(res, exchange, hold, stream)
      return
    }
    if (exchange.closesEveryResponse) Stream = ClosingStream
  }
  new Stream(res, exchange, context, stream.length).start(stream.produce)
}

/**
 * Returns whether the length of a body leaves room for more than {@link CORK_BUFFER_BYTES} in UTF-8.
 * V8 can compile the handler of a plain reply into one function only while the code on that path is
 * short, so the callers make this check apart from {@link plainHeadOf}.
 *
 * @param body - The package passes the body of the reply.
 * @returns The function returns `false` for a body that is certain to fit.
 * @internal
 */
export function canOverfillCork(body: string | Uint8Array | null): body is string | Uint8Array {
  return body !== null && body.length > MAX_LENGTH_CERTAIN_TO_FIT_CORK
}

function writeLongBody(
  res: HttpResponse,
  exchange: Exchange,
  context: Context,
  reply: Reply,
  body: string | Uint8Array,
): boolean {
  const closes = closesBeforeBodyEnds(exchange) || serverCloses(exchange)
  if (closes && bodyByteLength(body) <= CORK_BUFFER_BYTES) return endReply(res, exchange, reply, false)
  exchange.settleBody()
  if (closes) {
    watchAbort(res, exchange)
    const copy = Buffer.from(body)
    writeHead(res, exchange, reply)
    res.writeHeader(CONNECTION, CLOSE)
    new ClosingReply(res, exchange, context, copy.byteLength).finish(copy)
    return exchange.closed
  }
  const okHead = exchange.writesReplyAlone() ? plainHeadOf(exchange, reply) : undefined
  if (okHead === undefined) writeHead(res, exchange, reply)
  else res.writeStatus(okHead)
  const bytes = typeof body === 'string' ? encodeText(body) : body
  const length = bytes.byteLength
  if (length <= CORK_BUFFER_BYTES) {
    res.end(bytes)
    exchange.end()
    return true
  }
  const [, done] = res.tryEnd(bytes, length)
  if (done) {
    exchange.end()
    return true
  }
  watchAbort(res, exchange)
  new NativeStream(res, exchange, context, length).finish(Buffer.from(bytes.subarray(res.getWriteOffset())))
  return exchange.closed
}

/**
 * Returns the head that uWebSockets.js writes in one call for a plain 200, which has no stream, no
 * headers set on the reply, and a content type that {@link okHeadOf} covers. When a middleware adds
 * one block of default headers that it builds at startup, such as the block of `secureHeaders()`,
 * the head holds that block too.
 *
 * @param exchange - The package passes the state of the request, which holds the default headers.
 * @param reply - The package passes the reply to write.
 * @returns The function returns the head of the reply, or `undefined` when the reply is not plain.
 * @internal
 */
export function plainHeadOf(exchange: Exchange, reply: Reply): ArrayBuffer | undefined {
  if (reply.status !== OK_STATUS || reply.stream !== undefined || reply.headers !== undefined) return undefined
  const blocks = exchange.defaultHeaders
  if (blocks === undefined) return okHeadOf(reply.contentType)
  return foldedPlainHeadOf(blocks, reply.contentType)
}

/**
 * Writes a plain 200, whose head comes from {@link plainHeadOf}, with one call into uWebSockets.js
 * for the head and one for the body. The function writes nothing when {@link plainHeadOf} has no
 * head for the reply, when {@link canOverfillCork} returns `true` for the body, when your code or a
 * middleware sets a header, when a request body is on its way, or when the connection closes after
 * the response.
 *
 * @param res - The package passes the response of uWebSockets.js, which the caller has corked.
 * @param exchange - The package passes the state of the request, which is still open.
 * @param reply - The package passes the reply to write, to a request other than HEAD.
 * @returns The function returns `true` when it ended the response, and `false` when it wrote nothing.
 * @internal
 */
export function writeReplyAlone(res: HttpResponse, exchange: Exchange, reply: Reply): boolean {
  const okHead = plainHeadOf(exchange, reply)
  if (okHead === undefined || canOverfillCork(reply.body) || !exchange.writesReplyAlone()) return false
  res.writeStatus(okHead)
  res.end(reply.body ?? '')
  exchange.end()
  return true
}

function endReply(res: HttpResponse, exchange: Exchange, reply: Reply, head: boolean): boolean {
  exchange.settleBody()
  const close = closesConnection(exchange)
  const stream = reply.stream
  const streamLength = stream?.length
  const lengthless = !statusHasBody(reply.status) || (stream !== undefined && streamLength === undefined)
  if (close) {
    const hold = holdOf(exchange)
    if (hold !== undefined) {
      writeHeldReply(res, exchange, hold, reply, head)
      return false
    }
    if (lingersAfterReply(exchange, lengthless)) {
      if (exchange.closesEveryResponse && !lengthless) return endAfterUpload(res, exchange, reply, head)
      writeLingeringReply(res, exchange, reply, head)
      return false
    }
    if (exchange.closesEveryResponse) res.pause()
  }
  writeHead(res, exchange, reply)
  if (lengthless) res.endWithoutBody()
  else if (streamLength !== undefined) res.endWithoutBody(streamLength, close)
  else if (head) res.endWithoutBody(bodyByteLength(reply.body), close)
  else if (close) res.end(reply.body ?? '', true)
  else res.end(reply.body ?? '')
  exchange.end()
  return true
}

function endAfterUpload(res: HttpResponse, exchange: Exchange, reply: Reply, head: boolean): false {
  const saved = reply.body instanceof Uint8Array ? { ...reply, body: Buffer.from(reply.body) } : reply
  watchAbort(res, exchange)
  exchange.arrival.onEnd(() => {
    if (!exchange.closed) res.cork(() => endReply(res, exchange, saved, head))
  })
  setImmediate(() => {
    if (!exchange.closed) res.cork(() => writeLingeringReply(res, exchange, saved, head))
  })
  return false
}

/**
 * Answers a request whose `transfer-encoding` the package rejects, before the package calls any
 * middleware or handler, and closes the connection after the reply. uWebSockets.js parses such a
 * body as chunked. When the body ends in the same pass of the parser as the head, the function
 * ends the response with a close, and {@link refuseLaterRequests} keeps any request that the
 * client hid behind the body from its handler. When more of the body is still on its way after that
 * pass, the function sends the reply as {@link writeLingeringReply} does, and uWebSockets.js
 * closes the connection if the client sends another request on it.
 *
 * @param res - The package passes the response of uWebSockets.js, inside the synchronous handler.
 * @param exchange - The package passes the state of the request.
 * @param framing - The package passes the framing headers of the request.
 * @param error - The package passes the `INVALID_TRANSFER_ENCODING` or the `UNSUPPORTED_TRANSFER_CODING` error.
 * @param head - The package passes `true` for a HEAD request, whose reply carries the length of the body alone.
 * @internal
 */
export function writeFramingRejection(
  res: HttpResponse,
  exchange: Exchange,
  framing: RequestFraming,
  error: UhttpError,
  head: boolean,
): void {
  exchange.closeAfterReply = true
  const reply = errorReply(error)
  exchange.assign(reply)
  refuseLaterRequests(res, exchange)
  followBody(res, exchange, framing)
  exchange.arrival.onEnd(() => {
    if (exchange.closed) return
    if (exchange.closesEveryResponse) res.pause()
    writeHead(res, exchange, reply)
    if (head) res.endWithoutBody(bodyByteLength(reply.body), true)
    else res.end(reply.body ?? '', true)
    exchange.end()
  })
  setImmediate(() => {
    if (!exchange.closed) res.cork(() => writeLingeringReply(res, exchange, reply, head))
  })
}

/**
 * Writes the default 500 when the package fails before the chain can start, while nothing of the
 * response has gone out. The function writes the 500 as {@link writeReply} writes a reply without a stream: it sends
 * no body to a HEAD request, it discards the rest of the request body, and it closes the connection
 * after the reply whenever {@link Exchange.closesConnection} returns `true`. When even that write
 * fails, the function closes the connection.
 *
 * @param res - The package passes the response of uWebSockets.js.
 * @param exchange - The package passes the state of the request.
 * @param head - The package passes `true` for a HEAD request, whose reply contains the length of the body and no body.
 * @returns The function returns `true` when the response ends or the connection closes, and `false`
 * when the response stays open for a reply that closes the connection later.
 * @internal
 */
export function writeCrash(res: HttpResponse, exchange: Exchange, head: boolean): boolean {
  return writeWholeReply(res, exchange, defaultErrorReply(undefined), head)
}

/**
 * Writes a reply that the package builds before it calls any middleware, in the way that
 * {@link writeReply} writes a reply without a stream. When that write fails, the function closes
 * the connection.
 *
 * @param res - The package passes the response of uWebSockets.js.
 * @param exchange - The package passes the state of the request.
 * @param reply - The package passes the reply, which has no stream.
 * @param head - The package passes `true` for a HEAD request, whose reply contains the length of the body and no body.
 * @returns The function returns `true` when the response ends or the connection closes, and `false`
 * when the response stays open for a reply that closes the connection later.
 * @internal
 */
export function writeWholeReply(res: HttpResponse, exchange: Exchange, reply: Reply, head: boolean): boolean {
  if (exchange.closed) return true
  exchange.assign(reply)
  let ended = true
  try {
    res.cork(() => {
      ended = endReply(res, exchange, reply, head)
    })
  } catch {
    closeConnection(res, exchange)
    return true
  }
  return ended
}
