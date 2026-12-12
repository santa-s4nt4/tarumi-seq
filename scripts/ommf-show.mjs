import { createReadStream, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { loadEnv } from 'vite';
import { isLoopbackRequest, performanceNetwork } from './phone-network.mjs';
import { createShowTransport } from './ommf-show-transport.mjs';
import { performanceRelay } from './performance-relay.mjs';
import { performanceMapbox } from './performance-mapbox.mjs';
import { readMp4Duration } from './ommf-mp4-duration.mjs';
import { buildShowTimeline } from '../dev/ommf/show-timeline.js';

const filenames = { front: '261127_樽見OTO鉄道_front.mp4', side: '261127_樽見OTO鉄道_side.mp4' };
const media = { front: '/ommf-show/media/front.mp4', side: '/ommf-show/media/side.mp4' };
const views = new Set(['/ommf-front-view', '/ommf-side-view', '/ommf-map']);

function mediaAvailable(root) {
  return Object.fromEntries(Object.entries(filenames).map(([role, name]) => {
    const info = statSync(join(root, 'mov', name), { throwIfNoEntry: false });
    return [role, !!info?.isFile() && info.size > 0];
  }));
}

async function sendMovie(request, response, file) {
  const info = await stat(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!info?.isFile()) {
    response.writeHead(404).end('Mac mini 1 の mov/ に映像ファイルを配置してください。');
    return;
  }
  const size = info.size;
  const headers = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-cache',
    'Last-Modified': info.mtime.toUTCString() };
  let start = 0, end = size - 1, status = 200;
  const range = request.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(range);
    if (match?.[1]) {
      start = Number(match[1]);
      if (match[2]) end = Math.min(end, Number(match[2]));
    } else if (match?.[2]) start = Math.max(0, size - Number(match[2]));
    if (!match || (!match[1] && !match[2]) || start > end || start >= size) {
      response.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + size }).end();
      return;
    }
    status = 206;
    headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
  }
  response.writeHead(status, { ...headers, 'Content-Length': end - start + 1 });
  if (request.method === 'HEAD' || !size) { response.end(); return; }
  const stream = createReadStream(file, { start, end });
  response.once('close', () => stream.destroy());
  stream.on('error', err => response.destroy(err)).pipe(response);
}

async function loadProgram(root) {
  const json = async (...path) => JSON.parse(await readFile(join(root, ...path), 'utf8'));
  const sync = await json('data_ommf', 'sync-1127.json');
  const [cabLabels, sideLabels, railway, front, side] = await Promise.all([
    json('data_ommf', sync.videos['back-cab'].labels), json('data_ommf', sync.videos['back-side'].labels),
    json('public/data', 'railway-route.json'),
    readMp4Duration(join(root, 'mov', filenames.front)), readMp4Duration(join(root, 'mov', filenames.side)),
  ]);
  return { sync, cabLabels, sideLabels, railway, timeline: buildShowTimeline(sync, cabLabels, sideLabels, railway, { front, side }) };
}

export function ommfShow({ createTransport = createShowTransport } = {}) {
  return {
    name: 'ommf-projectors', apply: 'serve',
    configureServer({ config, httpServer, middlewares }) {
      if (!httpServer || config.server.https) return;
      const { root } = config;
      const env = loadEnv(config.mode ?? 'development', config.envDir ?? root, ['OMMF_CUE_', 'PERFORMANCE_', 'TARUMI_PHONE_IP']);
      const network = performanceNetwork(env);
      middlewares.use(performanceMapbox(network));
      const relay = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
      const peers = new Map();
      let program, transport, performanceConnect, loading, closing = false;

      function snapshot(state = transport.state()) {
        const connections = { front: 0, side: 0, map: 0 };
        for (const role of peers.values()) if (Object.hasOwn(connections, role)) connections[role]++;
        return JSON.stringify({ type: 'state', state: { ...state, connections } });
      }

      function broadcast(state) {
        if (closing || !peers.size) return;
        const data = snapshot(state);
        for (const peer of peers.keys()) {
          if (peer.readyState !== WebSocket.OPEN) continue;
          if (peer.bufferedAmount > 128 * 1024) peer.terminate();
          else peer.send(data);
        }
      }

      function prepare() {
        loading ??= loadProgram(root).then(data => {
          if (closing) throw new Error('展示サーバーを終了しています。');
          program = data;
          transport = createTransport({
            timeline: data.timeline, onState: broadcast,
            destination: { host: env.OMMF_CUE_HOST ?? '', port: env.OMMF_CUE_PORT ?? 9000 },
            performanceInterface: network.lanDevice,
            wireShowCues: Boolean(env.PERFORMANCE_LAN_INTERFACE?.trim()),
          });
          performanceConnect = performanceRelay(transport);
        }).catch(error => { loading = undefined; throw error; });
        return loading;
      }

      middlewares.use(async (request, response, next) => {
        const path = request.url.split('?')[0].replace(/\/$/, '');
        const role = Object.keys(media).find(key => media[key] === path);
        if (!views.has(path) && path !== '/ommf' && path !== '/performance/view' && path !== '/ommf-show/data' && !role) return next();
        if (!['GET', 'HEAD'].includes(request.method)) { response.writeHead(405, { Allow: 'GET, HEAD' }).end(); return; }
        if (path === '/performance/view' && !network.acceptsViewer(request)) {
          response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Macの有線LAN側のiPad閲覧リンクを開いてください。');
          return;
        }
        try {
          if (role) { await sendMovie(request, response, join(root, 'mov', filenames[role])); return; }
          if (path === '/ommf' && !isLoopbackRequest(request)) {
            response.writeHead(302, { Location: '/ommf-map/', 'Cache-Control': 'no-store' }).end();
            return;
          }
          const headers = { 'Cache-Control': 'no-store' };
          if (path === '/ommf-show/data') {
            await prepare();
            const ip = network.lanAddress();
            const lanOrigin = ip ? 'http://' + ip + ':' + request.socket.localPort : null;
            response.writeHead(200, { ...headers, 'Content-Type': 'application/json; charset=utf-8' });
            response.end(JSON.stringify({ ...program, lanOrigin, media, mediaAvailable: mediaAvailable(root) }));
            return;
          }
          const html = path === '/performance/view' ? 'viewer.html' : path === '/ommf' ? 'show-settings.html' : 'show-display.html';
          const page = await readFile(join(root, 'dev/ommf', html));
          response.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8' }).end(page);
        } catch (error) { next(error); }
      });

      function connect(peer, local) {
        peers.set(peer, null);
        peer.send(snapshot());
        peer.on('error', () => peer.terminate());
        peer.on('close', () => { peers.delete(peer); broadcast(); });
        peer.on('message', (data, binary) => {
          try {
            if (binary) throw new Error('JSONテキストを送信してください。');
            const msg = JSON.parse(data);
            if (msg?.type === 'ping') {
              peer.send(JSON.stringify({ type: 'pong', id: msg.id, now: Date.now() }));
            } else if (msg?.type === 'hello' && ['front', 'side', 'map', 'settings'].includes(msg.role)) {
              if (!local && msg.role === 'settings') return peer.close(1008, 'Local control only');
              peers.set(peer, msg.role);
              broadcast();
            } else if (msg?.type === 'command') {
              if (!local || peers.get(peer) !== 'settings') return peer.close(1008, 'Local control only');
              if (msg.action === 'start' && Object.values(mediaAvailable(root)).includes(false)) {
                throw new Error('Mac mini 1 の mov/ に正面・側面のMP4を両方配置してください。');
              }
              transport.command(msg.action, msg);
            } else throw new Error('展示メッセージの形式を確認してください。');
          } catch (err) { peer.send(JSON.stringify({ type: 'error', message: err.message })); }
        });
      }

      function upgrade(request, socket, head) {
        const publishing = request.url === '/performance/publish';
        const performanceSocket = publishing || request.url === '/performance/subscribe';
        if (!performanceSocket && request.url !== '/ommf-show/ws') return;
        if ((publishing && !isLoopbackRequest(request)) || (performanceSocket && !publishing && !network.acceptsViewer(request)) ||
            request.headers.origin !== 'http://' + request.headers.host) {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return;
        }
        prepare().then(() => {
          if (!socket.destroyed && !closing) {
            relay.handleUpgrade(request, socket, head, peer => performanceSocket ? performanceConnect(peer, publishing) : connect(peer, isLoopbackRequest(request)));
          }
        }).catch(error => {
          config.logger.error('[OMMF] ' + error.message);
          socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        });
      }
      httpServer.on('upgrade', upgrade);
      httpServer.once('close', () => {
        closing = true;
        httpServer.off('upgrade', upgrade);
        transport?.close();
        for (const peer of relay.clients) peer.terminate();
        relay.close();
      });
    },
  };
}
