import { networkInterfaces } from 'node:os';
import { isIPv4 } from 'node:net';

export function isLoopbackRequest(request) {
  const port = ':' + request.socket.localPort;
  return ['localhost', '127.0.0.1', '[::1]'].some(name => name + port === request.headers.host)
    && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress);
}

export function phoneAddress() {
  const interfaces = networkInterfaces();
  const candidates = [interfaces.en0, interfaces.en1, ...Object.values(interfaces)].flat().filter(Boolean);
  const address = process.env.TARUMI_PHONE_IP || candidates.find(i => i.family === 'IPv4' && !i.internal)?.address;
  if (address && !isIPv4(address)) throw new Error('TARUMI_PHONE_IP must be an IPv4 LAN address');
  return address;
}
