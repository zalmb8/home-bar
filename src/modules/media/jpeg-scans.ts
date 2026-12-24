/**
 * libjpeg decodes every scan of a progressive JPEG before libvips reports any progress, so
 * `.timeout()` cannot interrupt a file crafted with thousands of them. Real encoders write about 10.
 */
export const MAX_JPEG_SCANS = 100;

const SOI = 0xd8;
const EOI = 0xd9;
const SOS = 0xda;

/** Markers with no length field: stuffed 0xFF00 data, TEM, reserved 0x02-0xBF, RST0-7 and SOI. */
const isStandalone = (code: number) =>
  code < 0xc0 || code === SOI || (code >= 0xd0 && code <= 0xd7);

/**
 * Counts SOS segments up to the first EOI, stopping early once `max` is exceeded.
 * Like libjpeg, it resynchronises on the next 0xFF after stray bytes instead of giving up,
 * so junk between segments cannot hide later scans.
 */
export function countJpegScans(buf: Buffer, max = Infinity): number {
  let scans = 0;
  let offset = 2;
  while (scans <= max) {
    offset = buf.indexOf(0xff, offset);
    if (offset === -1) break;
    while (buf[offset] === 0xff) offset += 1;
    const code = buf[offset];
    offset += 1;
    if (code === undefined || code === EOI) break;
    if (isStandalone(code)) continue;
    if (offset + 2 > buf.length) break;
    if (code === SOS) scans += 1;
    // Jumps over the payload, so metadata bytes are never read as markers. A length below 2
    // skips only the length field itself, which also guarantees progress.
    offset += Math.max(buf.readUInt16BE(offset), 2);
  }
  return scans;
}
