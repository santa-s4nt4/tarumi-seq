import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { loadEnv } from 'vite';
import { isLoopbackRequest, performanceNetwork } from './phone-network.mjs';

function usesServerIP(request) {
  const ip = request.socket.localAddress?.replace(/^::ffff:/, '');
  if (!ip) return false;
  const hostname = ip.includes(':') ? '[' + ip + ']' : ip;
  return request.headers.host === hostname + ':' + request.socket.localPort;
}

async function openLocalExhibit(options) {
  const { openExhibit } = await import('./ommf-capture.mjs');
  return openExhibit(options);
}

export function ommfMirror({ port = 5173, openExhibit = openLocalExhibit } = {}) {
  return {
    name: 'ommf-local-mirror',
    apply: 'serve',
    configureServer({ config, httpServer, middlewares }) {
      if (!httpServer || config.server.port !== port || config.server.https) return;
      const network = performanceNetwork(loadEnv(config.mode, config.envDir, ['PERFORMANCE_', 'TARUMI_PHONE_IP']));

      middlewares.use(async (request, response, next) => {
        const path = request.url.split('?')[0];
        if (path === '/ommf/window/' && isLoopbackRequest(request)) {
          response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          response.end('<!doctype html><html lang="ja"><title>樽見OTO鉄道</title></html>');
          return;
        }
        if (!['/ommf/mirror', '/ommf/mirror/', '/ommf/view/'].includes(path)) return next();
        const local = isLoopbackRequest(request);
        if (!local && !usesServerIP(request)) return next();
        if (!network.acceptsViewer(request)) {
          response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Macの有線LAN側のiPad閲覧リンクを開いてください。');
          return;
        }
        const host = path !== '/ommf/view/' && local;
        try {
          const file = resolve(config.root, 'dev/ommf', host ? 'host.html' : 'viewer.html');
          const html = await readFile(file, 'utf8');
          const content = host ? html.replace('__LAN_IP__', network.viewerAddress() ?? '') : html;
          response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          response.end(content);
        } catch (error) { next(error); }
      });

      const relay = new WebSocketServer({ noServer: true, maxPayload: 1024 });
      const viewers = new Set();
      let exhibit, streamHeader, initialization, latestSegment;

      function updateAudience() {
        const streamVideo = viewers.size > 0 && exhibit?.mode === 'video';
        if (!streamVideo) clearVideo();
        if (exhibit?.socket.readyState !== WebSocket.OPEN) return;
        exhibit.capture?.setWatching(streamVideo);
        const state = exhibit.capture ? 'live' : 'starting';
        exhibit.socket.send(JSON.stringify({ state, viewers: viewers.size }));
      }

      function clearVideo() {
        streamHeader = initialization = latestSegment = undefined;
      }

      function sendToViewers(data) {
        for (const peer of viewers) {
          if (peer.readyState !== WebSocket.OPEN) continue;
          // Rejoin at a recent keyframe if Wi-Fi stalls. Queuing old video
          // would otherwise keep this screen behind the other three.
          if (peer.bufferedAmount > 1024 * 1024) peer.terminate();
          else peer.send(data);
        }
      }

      function subscribe(socket) {
        viewers.add(socket);
        socket.send(exhibit?.snapshot ?? 'waiting');
        if (initialization) {
          socket.send(streamHeader);
          socket.send(initialization);
          if (latestSegment) socket.send(latestSegment);
        }
        socket.on('message', (data, binary) => {
          let ping;
          try { if (!binary) ping = JSON.parse(data); } catch { /* invalid request */ }
          if (ping?.type !== 'ping' || !Number.isFinite(ping.t)) return socket.close(1008, 'View only');
          socket.send(JSON.stringify({ type: 'pong', t: ping.t, now: Date.now() }));
        });
        socket.on('close', () => { viewers.delete(socket); updateAudience(); });
        updateAudience();
      }

      function endExhibit(session, error) {
        if (exhibit !== session) return;
        exhibit = undefined;
        clearVideo();
        session.abort.abort();
        session.capture?.close().catch(err => config.logger.warn(err.message));
        const { socket } = session;
        if (error) {
          config.logger.warn('[OMMF] ' + error.message);
          if (socket.readyState === WebSocket.OPEN) {
            const message = session.capture ? '展示用ウィンドウから映像を取得できませんでした。もう一度展示を開始してください。'
              : '展示用ウィンドウを起動できませんでした。PCにGoogle Chromeがインストールされているか確認してください。';
            socket.send(JSON.stringify({ state: 'error', message: error.code === 'OMMF_FFMPEG' ? error.message : message }));
          }
        }
        if (socket.readyState === WebSocket.OPEN) socket.close(error ? 1011 : 1000);
        sendToViewers('waiting');
      }

      async function startExhibit(socket, origin) {
        if (exhibit) return socket.close(4009, 'Exhibit already open');
        const session = { socket, abort: new AbortController() };
        exhibit = session;
        socket.on('close', () => endExhibit(session));
        socket.on('message', () => socket.close(1008, 'Unexpected message'));
        updateAudience();
        try {
          const capture = await openExhibit({
            origin, signal: session.abort.signal,
            onState(state, at) {
              if (exhibit !== session || !['top', 'live', 'custom', 'video'].includes(state?.mode) || !Number.isFinite(at)) return;
              const changedMode = session.mode !== state.mode;
              session.mode = state.mode;
              session.snapshot = JSON.stringify({ type: 'state', state, at });
              sendToViewers(session.snapshot);
              if (changedMode) updateAudience();
            },
            onInit(buffer, mime) {
              if (exhibit !== session || session.mode !== 'video' || !viewers.size) return;
              streamHeader = JSON.stringify({ type: 'stream', mime });
              initialization = buffer;
              latestSegment = undefined;
              sendToViewers(streamHeader);
              sendToViewers(initialization);
            },
            onSegment(segment) {
              if (exhibit !== session || session.mode !== 'video' || !viewers.size) return;
              // Every fragment starts with an IDR frame and can be played
              // immediately after the initialization segment by a late joiner.
              latestSegment = segment;
              sendToViewers(segment);
            },
            onClose: error => endExhibit(session, error),
          });
          if (exhibit !== session) { await capture.close(); return; }
          session.capture = capture;
          updateAudience();
        } catch (error) { endExhibit(session, error); }
      }

      function upgrade(request, socket, head) {
        const publishing = request.url === '/ommf/publish';
        if (!publishing && request.url !== '/ommf/subscribe') return;
        const allowed = isLoopbackRequest(request) || (!publishing && usesServerIP(request) && network.acceptsViewer(request));
        if (!allowed || request.headers.origin !== 'http://' + request.headers.host) {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          return;
        }
        request.socket.setKeepAlive(true, 15000);
        relay.handleUpgrade(request, socket, head, peer => {
          peer.on('error', () => peer.terminate());
          if (publishing) void startExhibit(peer, request.headers.origin);
          else subscribe(peer);
        });
      }
      httpServer.on('upgrade', upgrade);
      httpServer.once('close', () => {
        if (exhibit) endExhibit(exhibit);
        httpServer.off('upgrade', upgrade);
        for (const peer of relay.clients) peer.terminate();
        relay.close();
      });
    },
  };
}
