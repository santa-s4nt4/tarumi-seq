import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import { phoneCertificate } from './phone-certificate.mjs';
import { isLoopbackRequest, phoneAddress } from './phone-network.mjs';

const linksPath = '/performance/phone-links';
const ttl = 2 * 60 * 60 * 1000;
const secret = () => randomBytes(32).toString('hex');
const streamType = 'application/x-ndjson';

function snapshot({ expiresAt, joinedAt, position }) {
  return { expiresAt, joinedAt, position };
}

function publish(link) {
  if (!link.readers.size) return;
  const record = JSON.stringify(snapshot(link)) + '\n';
  for (const reader of link.readers) {
    // A stalled display reconnects to the latest fix instead of replaying a backlog.
    if (reader.writableLength > 65536) reader.destroy();
    else reader.write(record);
  }
}

function phoneGateway(vite) {
  let server, address, caPath, starting;
  async function start(ip) {
    const certificate = phoneCertificate(ip);
    caPath = certificate.caPath;
    if (server?.listening) {
      server.setSecureContext(certificate);
    } else {
      server = createServer(certificate, vite.middlewares);
      // The sender loads the same Vite modules over HTTPS, including its HMR client.
      server.on('upgrade', (request, socket, head) => {
        if (['vite-hmr', 'vite-ping'].includes(request.headers['sec-websocket-protocol'])) {
          vite.httpServer.emit('upgrade', request, socket, head);
        } else socket.destroy();
      });
      try {
        server.listen(5174, '0.0.0.0');
        await once(server, 'listening');
      } catch (error) {
        if (error.code !== 'EADDRINUSE') throw error;
        // An independently launched dev:phone may already own the usual port.
        server.listen(0, '0.0.0.0');
        await once(server, 'listening');
      }
    }
    address = ip;
    vite.config.logger.info('iPhone GPS · 信頼する証明書 ' + caPath);
  }
  vite.httpServer.once('close', () => { server?.close(); server?.closeAllConnections(); });
  return async () => {
    const ip = phoneAddress();
    if (!ip) throw new Error('MacとiPhoneを同じWi-Fiに接続してから、もう一度お試しください。');
    if (address !== ip || !server?.listening) {
      starting ??= start(ip).finally(() => { starting = null; });
      await starting;
    }
    return { phoneOrigin: 'https://' + address + ':' + server.address().port, caPath };
  };
}

async function readFix(request) {
  let body = '';
  for await (const chunk of request) {
    if (body.length + chunk.length > 2048) return null;
    body += chunk;
  }
  let fix;
  try { fix = JSON.parse(body); } catch { return null; }
  const { latitude, longitude, accuracy, speed = null, timestamp } = fix ?? {};
  const age = Date.now() - timestamp;
  if (![latitude, longitude, accuracy, timestamp].every(Number.isFinite) || Math.abs(latitude) > 90 ||
      Math.abs(longitude) > 180 || accuracy < 0 || age > 15000 || age < -5000 ||
      (speed !== null && (!Number.isFinite(speed) || speed < 0))) return null;
  return { timestamp, coords: { latitude, longitude, accuracy, speed } };
}

// Both listeners use the same short-lived invitations and latest fix. Only
// the loopback operator can issue an invitation or read a phone's location.
export function performancePhone() {
  return {
    name: 'performance-phone', apply: 'serve',
    configureServer(vite) {
      if (!vite.httpServer || vite.config.server.https) return;
      const gateway = phoneGateway(vite);
      const links = new Map();
      function closeLink(link) {
        links.delete(link.id);
        for (const reader of link.readers) reader.end();
        link.readers.clear();
      }
      const expire = setInterval(() => {
        for (const link of links.values()) if (link.expiresAt <= Date.now()) closeLink(link);
      }, 60000);
      expire.unref();
      vite.httpServer.once('close', () => {
        clearInterval(expire);
        for (const link of links.values()) closeLink(link);
      });

      vite.middlewares.use(async (request, response, next) => {
        const path = request.url.split('?')[0];
        const connection = path === '/performance/phone-origin', certificate = path === '/performance/phone-ca.crt';
        if (path !== linksPath && !path.startsWith(linksPath + '/') && !connection && !certificate) return next();
        response.setHeader('Cache-Control', 'no-store');
        const json = (status, value) => {
          response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
        };
        const local = !request.socket.encrypted && isLoopbackRequest(request);
        const token = request.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
        const method = request.method;
        try {
          if (path === linksPath || connection || certificate) {
            if (!local || (request.headers.origin && request.headers.origin !== 'http://' + request.headers.host)) return json(403, {});
            if (method !== (certificate ? 'GET' : 'POST')) return json(405, {});
            const { phoneOrigin, caPath } = await gateway();
            if (connection) return json(200, { phoneOrigin, caPath });
            if (certificate) {
              const ca = await readFile(caPath);
              response.writeHead(200, { 'Content-Type': 'application/x-x509-ca-cert', 'Content-Disposition': 'attachment; filename="tarumi-phone-ca.crt"' }).end(ca);
              return;
            }
            let link = token && [...links.values()].find(item => item.reader === token && item.expiresAt > Date.now());
            if (!link) {
              link = { id: randomUUID(), reader: secret(), writer: secret(), expiresAt: Date.now() + ttl, joinedAt: 0, position: null, readers: new Set() };
              links.set(link.id, link);
            }
            const { id, reader, writer, expiresAt } = link;
            return json(201, { id, reader, writer, expiresAt, phoneOrigin });
          }

          const match = path.match(/^\/performance\/phone-links\/([a-f0-9-]{36})(\/join)?$/);
          const link = match && links.get(match[1]);
          if (!link || link.expiresAt <= Date.now() || !token) return json(404, {});
          if (method === 'GET' && !match[2]) {
            if (!local || token !== link.reader) return json(404, {});
            if (request.headers.accept !== streamType) return json(200, snapshot(link));
            response.writeHead(200, { 'Content-Type': streamType, 'Cache-Control': 'no-store, no-transform', 'X-Content-Type-Options': 'nosniff' });
            link.readers.add(response);
            response.once('close', () => link.readers.delete(response));
            response.write(JSON.stringify(snapshot(link)) + '\n');
            return;
          }
          if (!request.socket.encrypted || token !== link.writer) return json(404, {});
          if (match[2]) {
            if (method !== 'POST') return json(405, {});
            link.joinedAt = Date.now();
            publish(link);
          } else if (method === 'PUT') {
            const fix = await readFix(request);
            if (!fix) return json(400, {});
            if (!links.has(link.id) || link.expiresAt <= Date.now()) return json(404, {});
            if (!link.position || fix.timestamp > link.position.timestamp) {
              link.position = fix;
              publish(link);
            }
          } else if (method === 'DELETE') {
            closeLink(link);
          } else if (method !== 'HEAD') return json(405, {});
          json(200, { ok: true, serverTime: Date.now() });
        } catch (error) {
          vite.config.logger.warn('iPhone GPS · ' + error.message);
          json(503, { message: phoneAddress() ? 'iPhone用のHTTPSを準備できません。Macの開発サーバーのログを確認してください。' : 'MacとiPhoneを同じWi-Fiに接続してください。' });
        }
      });
    },
  };
}
