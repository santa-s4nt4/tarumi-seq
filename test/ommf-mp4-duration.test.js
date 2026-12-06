import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readMp4Duration } from '../scripts/ommf-mp4-duration.mjs';

function box(type, data, extended = false) {
  const header = Buffer.alloc(extended ? 16 : 8);
  const size = header.length + data.length;
  header.writeUInt32BE(extended ? 1 : size);
  header.write(type, 4, 'latin1');
  if (extended) header.writeBigUInt64BE(BigInt(size), 8);
  return Buffer.concat([header, data]);
}

test('reads the presentation duration before or after media, including 64-bit box sizes and durations', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ommf-mp4-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'film.mp4');
  const media = box('mdat', Buffer.alloc(2048), true);
  const v0 = Buffer.alloc(20);
  v0.writeUInt32BE(1000, 12);
  v0.writeUInt32BE(1785141, 16);
  await writeFile(file, Buffer.concat([box('moov', box('mvhd', v0)), media]));
  assert.equal(await readMp4Duration(file), 1785.141);

  const v1 = Buffer.alloc(32);
  v1[0] = 1;
  v1.writeUInt32BE(48000, 20);
  v1.writeBigUInt64BE(7200000000n, 24);
  await writeFile(file, Buffer.concat([media, box('moov', box('mvhd', v1), true)]));
  assert.equal(await readMp4Duration(file), 150000);
});

test('allows a configured fallback for missing, truncated and unknown-duration movies', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ommf-mp4-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'film.mp4');
  assert.equal(await readMp4Duration(file), undefined);
  const header = Buffer.alloc(20);
  header.writeUInt32BE(1000, 12);
  header.writeUInt32BE(0xffffffff, 16);
  const unknown = box('moov', box('mvhd', header));
  for (const data of [unknown, unknown.subarray(0, 13), box('mdat', Buffer.alloc(10))]) {
    await writeFile(file, data);
    assert.equal(await readMp4Duration(file), undefined);
  }
});
