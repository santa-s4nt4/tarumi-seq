import { networkInterfaces } from 'node:os';
import { isIPv4 } from 'node:net';

export function isLoopbackRequest(request) {
  const port = ':' + request.socket.localPort;
  return ['localhost', '127.0.0.1', '[::1]'].some(name => name + port === request.headers.host)
    && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress);
}

export function phoneAddress(interfaces = networkInterfaces(), override = process.env.TARUMI_PHONE_IP) {
  const candidates = [interfaces.en0, interfaces.en1, ...Object.values(interfaces)].flat().filter(Boolean);
  const address = override || candidates.find(i => i.family === 'IPv4' && !i.internal)?.address;
  if (address && !isIPv4(address)) throw new Error('TARUMI_PHONE_IP must be an IPv4 LAN address');
  return address;
}

export function performanceNetwork(env, interfaces = networkInterfaces) {
  const gpsDevice = env.PERFORMANCE_GPS_INTERFACE?.trim();
  const lanDevice = env.PERFORMANCE_LAN_INTERFACE?.trim() || env.PERFORMANCE_CUE_INTERFACE?.trim();
  const ipad = env.PERFORMANCE_IPAD_IP?.trim();
  if (ipad && !isIPv4(ipad)) throw new Error('PERFORMANCE_IPAD_IP must be the IPv4 address of an iPad');
  const peerBytes = ipad?.split('.').map(Number);
  function address(device) {
    const ports = interfaces();
    if (device) return ports[device]?.find(row => row.family === 'IPv4')?.address;
    return phoneAddress(ports, env.TARUMI_PHONE_IP);
  }
  function viewerAddress() {
    if (!ipad) return address(lanDevice);
    const ports = interfaces();
    const candidates = lanDevice ? ports[lanDevice] ?? [] : Object.values(ports).flat();
    return candidates.find(row => {
      if (row.family !== 'IPv4' || row.internal || !row.netmask) return false;
      const local = row.address.split('.').map(Number);
      return row.netmask.split('.').every((mask, i) => (local[i] & mask) === (peerBytes[i] & mask));
    })?.address;
  }
  return {
    lanDevice, viewerAddress,
    gpsAddress: () => address(gpsDevice),
    lanAddress: () => address(lanDevice),
    viewerOrigin(port) {
      const ip = viewerAddress();
      return ip ? 'http://' + ip + ':' + port : null;
    },
    acceptsViewer(request) {
      if (!lanDevice || isLoopbackRequest(request)) return true;
      const local = request.socket.localAddress?.replace(/^::ffff:/, '');
      return Boolean(interfaces()[lanDevice]?.some(row => row.family === 'IPv4' && row.address === local));
    },
  };
}
