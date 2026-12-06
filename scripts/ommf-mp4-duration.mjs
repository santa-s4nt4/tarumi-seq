import { open } from 'node:fs/promises';

// Seek over mdat and other boxes. Even a multi-GB film needs only its box
// headers and up to 32 bytes of the movie header to determine its duration.
async function findBox(file, type, start, end) {
  const header = Buffer.alloc(16);
  for (let count = 0; count < 4096 && end - start >= 8; count++) {
    const { bytesRead } = await file.read(header, 0, Math.min(header.length, end - start), start);
    if (bytesRead < 8) return;
    let size = header.readUInt32BE(0), headerSize = 8;
    if (size === 1) {
      if (bytesRead < 16) return;
      size = Number(header.readBigUInt64BE(8));
      headerSize = 16;
    } else if (size === 0) size = end - start;
    if (!Number.isSafeInteger(size) || size < headerSize || size > end - start) return;
    if (header.toString('latin1', 4, 8) === type) return { start: start + headerSize, end: start + size };
    start += size;
  }
}

// Missing or duration-less files use the shoot's declared timing until the
// operator installs final media and restarts the exhibition server.
export async function readMp4Duration(path) {
  let file;
  try {
    file = await open(path, 'r');
    const info = await file.stat();
    if (!info.isFile()) return;
    const movie = await findBox(file, 'moov', 0, info.size);
    if (!movie) return;
    const header = await findBox(file, 'mvhd', movie.start, movie.end);
    if (!header) return;
    const data = Buffer.alloc(32);
    const { bytesRead } = await file.read(data, 0, Math.min(data.length, header.end - header.start), header.start);
    const version = data[0];
    if (version > 1 || bytesRead < (version === 1 ? 32 : 20)) return;
    const scale = data.readUInt32BE(version === 1 ? 20 : 12);
    const ticks = version === 1 ? Number(data.readBigUInt64BE(24)) : data.readUInt32BE(16);
    // All-ones is the ISO BMFF unknown-duration sentinel.
    if (!scale || !ticks || !Number.isSafeInteger(ticks) || (version === 0 && ticks === 0xffffffff)) return;
    return ticks / scale;
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) throw error;
  } finally {
    await file?.close();
  }
}
