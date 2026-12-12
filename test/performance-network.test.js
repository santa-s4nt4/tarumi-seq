import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { performanceNetwork } from '../scripts/phone-network.mjs';
import { performanceMapbox } from '../scripts/performance-mapbox.mjs';

const ipv4 = address => [{ family: 'IPv4', address, internal: false }];
const request = ip => ({ headers: { host: ip + ':5173' }, socket: { localAddress: '::ffff:' + ip, localPort: 5173, remoteAddress: '192.168.10.20' } });

test('the map relay uses the viewer interface and limits the Mapbox endpoints and methods it serves', async t => {
  let wired = false;
  const relay = performanceMapbox({ acceptsViewer: () => wired });
  const server = createServer((req, res) => relay(req, res, () => res.writeHead(404).end()));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port + '/performance/mapbox/';
  const style = base + 'api.mapbox.com/styles/v1/mapbox/standard';
  assert.equal((await fetch(style)).status, 403);
  wired = true;
  assert.equal((await fetch(base + 'example.org/')).status, 404);
  assert.equal((await fetch(base + 'api.mapbox.com/directions/v5/')).status, 404);
  const write = await fetch(style, { method: 'POST' });
  assert.equal(write.status, 405);
  assert.equal(write.headers.get('allow'), 'GET, HEAD');
  assert.equal((await fetch(base + 'events.mapbox.com/events/v2')).headers.get('allow'), 'POST');
});

test('the phone and the displays resolve their own interfaces after disconnects and address changes', () => {
  const ports = { en15: ipv4('192.168.10.210'), en0: ipv4('172.20.10.8') };
  const network = performanceNetwork({ PERFORMANCE_GPS_INTERFACE: 'en0', PERFORMANCE_LAN_INTERFACE: 'en15' }, () => ports);
  assert.equal(network.gpsAddress(), '172.20.10.8');
  assert.equal(network.viewerOrigin(5173), 'http://192.168.10.210:5173');
  assert.ok(network.acceptsViewer(request('192.168.10.210')));
  assert.equal(network.acceptsViewer(request('172.20.10.8')), false);
  delete ports.en0;
  assert.equal(network.gpsAddress(), undefined);
  assert.equal(network.viewerOrigin(5173), 'http://192.168.10.210:5173');
  ports.en0 = ipv4('172.20.10.3');
  delete ports.en15;
  assert.equal(network.gpsAddress(), '172.20.10.3');
  assert.equal(network.viewerOrigin(5173), null);
  assert.equal(network.acceptsViewer(request('192.168.10.210')), false);
  ports.en15 = ipv4('192.168.10.211');
  assert.equal(network.viewerOrigin(5173), 'http://192.168.10.211:5173');
  assert.ok(network.acceptsViewer(request('192.168.10.211')));
});

test('an existing cue interface also selects the iPad LAN', () => {
  const ports = { en0: ipv4('172.20.10.8'), en15: ipv4('192.168.10.210') };
  const network = performanceNetwork({ PERFORMANCE_CUE_INTERFACE: 'en15' }, () => ports);
  assert.equal(network.lanDevice, 'en15');
  assert.equal(network.viewerOrigin(5173), 'http://192.168.10.210:5173');
});

test('iPad links and subscriptions use a second IPv4 subnet on the wired adapter', () => {
  const ports = { en15: [
    { ...ipv4('192.168.10.210')[0], netmask: '255.255.255.0' },
    { ...ipv4('192.168.8.204')[0], netmask: '255.255.254.0' },
  ], en0: ipv4('172.20.10.8') };
  const env = { PERFORMANCE_GPS_INTERFACE: 'en0', PERFORMANCE_LAN_INTERFACE: 'en15', PERFORMANCE_IPAD_IP: '192.168.8.249' };
  const network = performanceNetwork(env, () => ports);
  const renewed = ports.en15[1];
  assert.equal(network.viewerOrigin(5173), 'http://192.168.8.204:5173');
  assert.ok(network.acceptsViewer(request('192.168.8.204')));
  assert.ok(network.acceptsViewer(request('192.168.10.210')));
  assert.equal(network.acceptsViewer(request('172.20.10.8')), false);
  assert.equal(network.gpsAddress(), '172.20.10.8');
  assert.equal(network.lanAddress(), '192.168.10.210');
  ports.en15.pop();
  assert.equal(network.viewerOrigin(5173), null);
  assert.equal(network.acceptsViewer(request('192.168.8.204')), false);
  ports.en15.unshift({ ...renewed, address: '192.168.9.22' });
  assert.equal(network.viewerOrigin(5173), 'http://192.168.9.22:5173');
});
