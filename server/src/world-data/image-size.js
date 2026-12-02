import { open } from "node:fs/promises";
const HEADER_BYTES = 512 * 1024;
function pngSize(bytes) {
  if (bytes.length < 24 || bytes.readUInt32BE(12) !== 1229472850) return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}
function webpSize(bytes) {
  if (bytes.length < 30) return null;
  const format = bytes.toString("latin1", 12, 16);
  if (format === "VP8X")
    return {
      width: bytes.readUIntLE(24, 3) + 1,
      height: bytes.readUIntLE(27, 3) + 1
    };
  if (format === "VP8L") {
    const bits = bytes.readUInt32LE(21);
    return { width: (bits & 16383) + 1, height: (bits >>> 14 & 16383) + 1 };
  }
  if (format === "VP8 ")
    return {
      width: bytes.readUInt16LE(26) & 16383,
      height: bytes.readUInt16LE(28) & 16383
    };
  return null;
}
function jpegSize(bytes) {
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 255) return null;
    const marker = bytes[offset + 1];
    if (marker === 255) {
      offset += 1;
      continue;
    }
    if (marker === 1 || marker >= 208 && marker <= 216) {
      offset += 2;
      continue;
    }
    const isFrame = marker >= 192 && marker <= 207 && marker !== 196 && marker !== 200 && marker !== 204;
    if (isFrame)
      return {
        height: bytes.readUInt16BE(offset + 5),
        width: bytes.readUInt16BE(offset + 7)
      };
    offset += 2 + bytes.readUInt16BE(offset + 2);
  }
  return null;
}
function imageSizeOf(bytes) {
  let size = null;
  if (bytes.length >= 8 && bytes.readUInt32BE(0) === 2303741511)
    size = pngSize(bytes);
  else if (bytes.length >= 2 && bytes[0] === 255 && bytes[1] === 216)
    size = jpegSize(bytes);
  else if (bytes.length >= 12 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP")
    size = webpSize(bytes);
  return size && size.width > 0 && size.height > 0 ? size : null;
}
async function readImageSize(filePath) {
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(HEADER_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEADER_BYTES, 0);
    return imageSizeOf(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}
export {
  imageSizeOf,
  readImageSize
};
