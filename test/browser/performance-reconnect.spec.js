import { test, expect } from '@playwright/test';
import { once } from 'node:events';
import { createSocket } from 'node:dgram';
import { createServer } from 'vite';
import WebSocket from 'ws';
import { ommfShow } from '../../scripts/ommf-show.mjs';
import { createShowTransport } from '../../scripts/ommf-show-transport.mjs';

test('four viewers recover from a silent hotspot loss and repair only a stalled map', async ({ context }, testInfo) => {
  test.setTimeout(90000);
  const udp = createSocket('udp4'), cues = [];
  udp.on('message', raw => cues.push(JSON.parse(raw)));
  udp.bind(0, '127.0.0.1');
  await once(udp, 'listening');
  const server = await createServer({
    configFile: false, envDir: false, logLevel: 'error', cacheDir: testInfo.outputPath('vite-cache'),
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
    plugins: [ommfShow({ createTransport: options => createShowTransport({ ...options,
      performanceInterface: '', destination: { host: '127.0.0.1', port: udp.address().port },
    }) })],
  });
  let operator;
  try {
    await server.listen();
    const origin = 'http://127.0.0.1:' + server.httpServer.address().port;
    operator = new WebSocket(origin.replace('http:', 'ws:') + '/performance/publish', { origin });
    await once(operator, 'open');
    const epoch = Date.parse('2026-11-20T00:00:00+09:00'), clock = epoch + 15.5 * 3600000;
    const state = { mode: 'performance', clock, epoch, train: '23', start: 0, delay: 0, seekRevision: 0, view: 'auto' };
    const point = { t: 80000, type: 'tunnel_enter', featureId: 'tunnel-1', name: 'トンネル1', spot: true };
    operator.send(JSON.stringify({ type: 'state', state, course: [point] }));

    let drop = false;
    await context.route(url => url.hostname.endsWith('.mapbox.com') || url.pathname.startsWith('/performance/mapbox/'), route => route.abort());
    await context.routeWebSocket('**/performance/subscribe', socket => {
      const upstream = socket.connectToServer();
      upstream.onMessage(raw => { if (!drop) socket.send(raw); });
    });
    const pages = await Promise.all(Array.from({ length: 4 }, () => context.newPage()));
    await Promise.all(pages.map(async page => {
      await page.setViewportSize({ width: 1024, height: 768 });
      await page.goto(origin + '/performance/view/');
      await expect(page.locator('#replica')).toBeVisible();
      await expect(page.locator('#status')).toBeHidden();
      await expect(page.frameLocator('#replica').locator('#journey-clock')).toBeVisible();
      await page.locator('#replica').evaluate(frame => { frame.dataset.original = 'yes'; });
    }));

    drop = true; // Wi-Fi stops carrying packets without an offline or close event.
    await Promise.all(pages.map(page => expect(page.locator('#status')).toHaveText(/再接続中/, { timeout: 16000 })));
    const clockText = page => page.frameLocator('#replica').locator('#journey-clock').textContent();
    const frozen = await Promise.all(pages.map(clockText));
    Object.assign(state, { clock: clock + 60000, seekRevision: 1, landed: point.t, labelIdle: true });
    operator.send(JSON.stringify({ type: 'state', state }));
    await expect.poll(() => cues.length).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 1200));
    expect(await Promise.all(pages.map(clockText))).toEqual(frozen);

    // One iPad's child stops rendering. Its WebSocket still delivers the latest state.
    await pages[0].frames()[1].evaluate(async () => {
      const next = window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame = () => 0;
      await new Promise(resolve => next(() => next(resolve)));
    });
    drop = false;
    await Promise.all(pages.map(page => page.evaluate(() => window.dispatchEvent(new Event('online')))));
    await Promise.all(pages.map(async (page, i) => {
      await expect(page.locator('#status')).toBeHidden({ timeout: 30000 });
      await expect(page.frameLocator('#replica').locator('body')).toHaveClass(/label-idle/);
      await expect(page.frameLocator('#replica').locator('#journey-clock')).not.toHaveText(frozen[i]);
      expect(await page.locator('#replica').getAttribute('data-original')).toBe(i === 0 ? null : 'yes');
    }));
    expect(cues.map(cue => [cue.sequence, cue.type])).toEqual([[1, 'tunnel_enter']]);
  } finally {
    await context.close();
    operator?.terminate();
    await server.close();
    udp.close();
  }
});
