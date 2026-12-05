import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installMovies } from '../scripts/install-ommf-media.mjs';

const front = '261127_樽見OTO鉄道_front.mp4';
const side = '261127_樽見OTO鉄道_side.mp4';
const mp4 = Buffer.from('000000146674797069736f6d0000000069736f6d', 'hex');

async function setup(t, respond) {
  const dir = await mkdtemp(join(tmpdir(), 'ommf-media-test-'));
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.method + ' ' + request.url);
    respond(request, response);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, origin: 'http://127.0.0.1:' + server.address().port, requests };
}

test('keeps either locally supplied movie and fetches only the other, once', async t => {
  for (const [keep, get, role] of [[front, side, 'side'], [side, front, 'front']]) {
    const { dir, origin, requests } = await setup(t, (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': mp4.length }).end(mp4);
    });
    const local = Buffer.from('existing private recording');
    await writeFile(join(dir, keep), local);
    await writeFile(join(dir, get), Buffer.alloc(0));
    assert.deepEqual(await installMovies(dir, origin), [get]);
    assert.deepEqual(await installMovies(dir, origin), []);
    assert.deepEqual(requests, ['GET /ommf-show/media/' + role + '.mp4']);
    assert.deepEqual(await readFile(join(dir, keep)), local);
    assert.deepEqual(await readFile(join(dir, get)), mp4);
    assert.deepEqual((await readdir(dir)).sort(), [front, side]);
  }
});

test('interrupted second transfer cleans partials and retries without fetching the completed movie', async t => {
  let interrupted = true;
  const { dir, origin, requests } = await setup(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': mp4.length });
    if (req.url.includes('side') && interrupted) {
      res.write(mp4.subarray(0, 5));
      setImmediate(() => res.destroy());
    } else res.end(mp4);
  });
  await assert.rejects(installMovies(dir, origin));
  assert.deepEqual(await readdir(dir), [front]);
  interrupted = false;
  assert.deepEqual(await installMovies(dir, origin), [side]);
  assert.deepEqual(requests, ['GET /ommf-show/media/front.mp4', 'GET /ommf-show/media/side.mp4', 'GET /ommf-show/media/side.mp4']);
  assert.deepEqual(await readFile(join(dir, side)), mp4);
});

test('rejects wrong content type and HTML disguised as a film', async t => {
  let mime = 'text/html';
  const html = Buffer.from('<html>exhibition page</html>');
  const { dir, origin } = await setup(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': mime, 'Content-Length': html.length }).end(html);
  });
  await assert.rejects(installMovies(dir, origin), /MP4/);
  mime = 'video/mp4';
  await assert.rejects(installMovies(dir, origin), /MP4/);
  assert.deepEqual(await readdir(dir), []);
});
