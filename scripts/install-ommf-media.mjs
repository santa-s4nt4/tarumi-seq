import { constants, createWriteStream } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, open, rm, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

async function existingFile(path) {
  let file;
  try { file = await stat(path); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  if (!file.isFile()) throw new Error('動画ファイルの配置先を確認してください: ' + path);
  return file;
}

async function downloadMovie(url, temporary) {
  const response = await fetch(url, { redirect: 'error', headers: { 'Accept-Encoding': 'identity' } });
  const size = Number(response.headers.get('content-length'));
  const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (response.status !== 200 || mime !== 'video/mp4' || !Number.isSafeInteger(size) || size < 12) {
    await response.body?.cancel();
    throw new Error('指定先からMP4を取得できません（HTTP ' + response.status + '）: ' + url);
  }
  await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary, { flags: 'wx' }));
  const file = await open(temporary, 'r');
  try {
    const header = Buffer.alloc(12);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    if ((await file.stat()).size !== size || bytesRead !== header.length || header.toString('ascii', 4, 8) !== 'ftyp') {
      throw new Error('取得したMP4のサイズまたはヘッダーが正しくありません: ' + url);
    }
  } finally { await file.close(); }
}

async function publishMovie(temporary, target) {
  // Publish a complete download without overwriting a file that appeared
  // while we were fetching it. Non-linkable volumes still get exclusive copy.
  try {
    try { await link(temporary, target); }
    catch (error) {
      if (!['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV'].includes(error.code)) throw error;
      await copyFile(temporary, target, constants.COPYFILE_EXCL);
    }
    return true;
  } catch (error) {
    if (error.code === 'EEXIST' && (await existingFile(target))?.size) return false;
    throw error;
  }
}

export async function installMovies(movDir, origin) {
  const base = new URL(origin);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
    throw new Error('OMMF_MEDIA_FROM には送信元PCのURL（例 http://192.168.1.139:5173）を指定してください。');
  }
  await mkdir(movDir, { recursive: true });
  const staging = await mkdtemp(join(movDir, '.ommf-download-'));
  const downloaded = [];
  try {
    for (const role of ['front', 'side']) {
      const name = '261127_樽見OTO鉄道_' + role + '.mp4';
      const target = join(movDir, name);
      const file = await existingFile(target);
      if (file?.size) continue;
      if (file) await unlink(target).catch(error => { if (error.code !== 'ENOENT') throw error; });
      const temporary = join(staging, role + '.mp4');
      const source = new URL('/ommf-show/media/' + role + '.mp4', base);
      console.log('LANから動画を取得中: ' + name);
      await downloadMovie(source, temporary);
      if (await publishMovie(temporary, target)) {
        downloaded.push(name);
        console.log('動画を配置しました: ' + target);
      }
    }
  } finally { await rm(staging, { recursive: true, force: true }); }
  return downloaded;
}
