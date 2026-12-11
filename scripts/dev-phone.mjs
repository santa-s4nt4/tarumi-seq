import { createServer } from 'vite';
import { phoneAddress } from './phone-network.mjs';
import { phoneCertificate } from './phone-certificate.mjs';

const ip = phoneAddress();
if (!ip) throw new Error('同じWi-Fiに接続してから起動してください。');

// The normal dev server can open its HTTPS listener on demand.
const ready = await fetch('http://127.0.0.1:5173/performance/phone-origin', { method: 'POST' })
  .then(response => response.ok ? response.json() : null).catch(() => null);
if (ready?.phoneOrigin) {
  console.log('スマホ用HTTPS  ' + ready.phoneOrigin + '/performance/');
  console.log('スマホで信頼するローカルCA証明書  ' + ready.caPath);
} else {
  const { key, cert, caPath } = phoneCertificate(ip);
  const server = await createServer({ server: { host: '0.0.0.0', port: 5174, strictPort: true, https: { key, cert } } });
  await server.listen();
  console.log('スマホ用HTTPS  https://' + ip + ':5174/performance/');
  console.log('スマホで信頼するローカルCA証明書  ' + caPath);
}
