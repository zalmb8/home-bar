import sharp from "sharp";

export const progressiveJpeg = () =>
  sharp({ create: { width: 64, height: 48, channels: 3, background: "red" } })
    .jpeg({ progressive: true })
    .toBuffer();

/** Repeats the last scan until the file declares `total` of them. */
export function withScans(jpeg: Buffer, total: number): Buffer {
  const sos = Buffer.from([0xff, 0xda]);
  let existing = 0;
  for (let at = jpeg.indexOf(sos); at !== -1; at = jpeg.indexOf(sos, at + 2)) existing += 1;
  const last = jpeg.subarray(jpeg.lastIndexOf(sos), jpeg.length - 2);
  return Buffer.concat([
    jpeg.subarray(0, -2),
    ...Array<Buffer>(total - existing).fill(last),
    jpeg.subarray(-2),
  ]);
}

/** Puts 200 literal SOS markers inside a COM segment and another 200 after EOI. */
export function withDecoys(jpeg: Buffer): Buffer {
  const decoys = Buffer.from("ffda".repeat(200), "hex");
  const header = Buffer.from([0xff, 0xfe, 0, 0]);
  header.writeUInt16BE(decoys.length + 2, 2);
  return Buffer.concat([jpeg.subarray(0, 2), header, decoys, jpeg.subarray(2), decoys]);
}
