import { createServer, loadEnv } from 'vite';
import { performanceNetwork } from './phone-network.mjs';
import { phoneCertificate } from './phone-certificate.mjs';

const env = loadEnv('development', process.cwd(), ['PERFORMANCE_', 'TARUMI_PHONE_IP']);
const ip = performanceNetwork(env).gpsAddress();
if (!ip) throw new Error('iPhoneのテザリング接続を確認してから起動してください。');

// The normal dev server can open its HTTPS listener on demand.
const ready = await fetch('http://127.0.0.1:5173/performance/phone-origin', { method: 'POST' })
  .then(response => response.ok ? response.json() : null).catch(() => null);
if (ready?.phoneOrigin) {
  console.log('スマホ用HTTPS  ' + ready.phoneOrigin + '/performance/');
  console.log('スマホで信頼するローカルCA証明書  ' + ready.caPath);
} else {
  const { key, cert, caPath } = phoneCertificate(ip);
  const server = await createServer({ server: { host: ip, port: 5174, strictPort: true, https: { key, cert } } });
  await server.listen();
  console.log('スマホ用HTTPS  https://' + ip + ':5174/performance/');
  console.log('スマホで信頼するローカルCA証明書  ' + caPath);
}
