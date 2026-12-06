import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, get } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocket } from 'ws';
import { ommfShow } from '../scripts/ommf-show.mjs';

test('show server serves projector byte ranges and restricts settings to the control Mac', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tarumi-projector-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const path of ['data_ommf', 'public', 'dev']) await symlink(resolve(path), join(root, path), 'dir');
  await mkdir(join(root, 'mov'));
  let serve;
  const httpServer = createServer((req, res) => serve(req, res, () => res.writeHead(404).end()));
  ommfShow().configureServer({ config: { root, server: {}, logger: console }, httpServer,
    middlewares: { use(handler) { serve = handler; } } });
  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => httpServer.close(resolve)));
  const host = '127.0.0.1:' + httpServer.address().port;
  const origin = 'http://' + host;
  const lan = '127.0.0.2:' + httpServer.address().port;
  const data = await (await fetch(origin + '/ommf-show/data')).json();
  assert.deepEqual(data.mediaAvailable, { front: false, side: false });
  assert.equal(data.timeline.duration, 1756.479);
  assert.equal(data.timeline.events.at(-1).type, 'tunnel_exit');
  for (const path of ['/ommf', '/ommf-front-view/', '/ommf-side-view', '/ommf-map/']) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /<html lang="ja">/);
  }
  const [remote] = await once(get(origin + '/ommf/', { headers: { Host: lan } }), 'response');
  remote.resume();
  assert.equal(remote.statusCode, 302);
  assert.equal(remote.headers.location, '/ommf-map/');
  const front = origin + data.media.front;
  assert.equal((await fetch(front)).status, 404);

  const wsPath = 'ws://' + host + '/ommf-show/ws';
  const operator = new WebSocket(wsPath, { origin });
  try {
    const [initial] = await once(operator, 'message');
    assert.equal(JSON.parse(initial).state.status, 'stopped');
    async function send(msg) {
      const reply = once(operator, 'message');
      operator.send(JSON.stringify(msg));
      return JSON.parse((await reply)[0]);
    }
    assert.equal((await send({ type: 'hello', role: 'settings' })).type, 'state');
    assert.match((await send({ type: 'command', action: 'start' })).message, /MP4/);

    const content = Buffer.from('0123456789');
    for (const which of ['front', 'side']) await writeFile(join(root, 'mov', '261127_樽見OTO鉄道_' + which + '.mp4'), content);
    const head = await fetch(front, { method: 'HEAD' });
    assert.equal(head.headers.get('content-length'), '10');
    assert.equal(head.headers.get('accept-ranges'), 'bytes');
    for (const [range, expected] of [['bytes=0-1', '01'], ['bytes=7-', '789'], ['bytes=-3', '789']]) {
      const part = await fetch(front, { headers: { Range: range } });
      assert.equal(part.status, 206);
      assert.equal(await part.text(), expected);
    }
    const invalid = await fetch(front, { headers: { Range: 'bytes=22-' } });
    assert.equal(invalid.status, 416);
    assert.equal(invalid.headers.get('content-range'), 'bytes */10');
    assert.equal((await send({ type: 'command', action: 'start' })).state.status, 'playing');
    assert.equal((await send({ type: 'command', action: 'stop' })).state.status, 'stopped');
    const viewer = new WebSocket(wsPath, { origin: 'http://' + lan, headers: { Host: lan } });
    try {
      await once(viewer, 'message');
      const closed = once(viewer, 'close');
      viewer.send(JSON.stringify({ type: 'command', action: 'start' }));
      assert.equal((await closed)[0], 1008);
    } finally { viewer.terminate(); }
  } finally {
    const closed = once(operator, 'close');
    operator.close();
    await closed;
  }
});
