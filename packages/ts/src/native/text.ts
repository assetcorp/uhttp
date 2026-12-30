import { transcode } from 'node:buffer'
import { MAX_UTF8_BYTES_PER_UNIT, TEXT_BUFFER_BYTES } from '../constants.js'

const BEYOND_LATIN_1 = /[\u0100-\uffff]/

let textBuffer: Buffer | undefined

/**
 * Converts the text of a long reply to UTF-8. V8 converts a text with a character beyond Latin-1
 * one character at a time, so for such a text the function copies the UTF-16 code units and lets
 * `transcode()` of Node.js convert all of them in one call. `transcode()` throws for half of a
 * surrogate pair, and Node.js leaves it out of a build without ICU. In both cases, the function
 * uses the conversion of V8, which writes U+FFFD for such a half.
 *
 * @param text - The package passes the text of the reply.
 * @returns The function returns bytes that are valid until the next call.
 * @internal
 */
export function encodeText(text: string): Uint8Array {
  if (text.length * MAX_UTF8_BYTES_PER_UNIT > TEXT_BUFFER_BYTES) return Buffer.from(text)
  textBuffer ??= Buffer.allocUnsafeSlow(TEXT_BUFFER_BYTES)
  if (BEYOND_LATIN_1.test(text)) {
    try {
      return transcode(textBuffer.subarray(0, textBuffer.write(text, 'utf16le')), 'utf16le', 'utf8')
    } catch {
      return textBuffer.subarray(0, textBuffer.write(text))
    }
  }
  return textBuffer.subarray(0, textBuffer.write(text))
}
