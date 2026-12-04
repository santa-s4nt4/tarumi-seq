import { test, expect } from '@playwright/test';
import { existsSync } from 'node:fs';
import { createServer } from 'vite';
import { ommfShow } from '../../scripts/ommf-show.mjs';
import { createShowTransport } from '../../scripts/ommf-show-transport.mjs';

const hasMovies = ['front', 'side'].every(role => existsSync('mov/261127_樽見OTO鉄道_' + role + '.mp4'));
const movie = page => page.locator('video');
const mediaTime = page => movie(page).evaluate(el => el.currentTime);
const brightness = page => page.locator('#stage').evaluate(el => Number(getComputedStyle(el).opacity));
async function centeredMarkerError(page) {
  return page.locator('#line-map .line-train.is-followed').evaluate(marker => {
    const map = marker.closest('#line-map').getBoundingClientRect();
    const point = marker.getBoundingClientRect();
    return Math.hypot(point.left + point.width / 2 - map.left - map.width / 2, point.top + point.height / 2 - map.top - map.height / 2);
  });
}

test('exhibit starts, pauses, holds the short front film and fades both projectors and a LAN map through the terminus', async ({ browser }, testInfo) => {
  test.skip(!hasMovies, 'Place both exhibition MP4s in mov/ to test the actual projector outputs.');
  test.setTimeout(90000);
  let transport, advanceBy = 0;
  const server = await createServer({
    configFile: false, envDir: false, logLevel: 'error', cacheDir: testInfo.outputPath('vite-cache'),
    server: { host: '0.0.0.0', port: 0, strictPort: true, hmr: false, watch: null },
    plugins: [ommfShow({ createTransport(options) {
      transport = createShowTransport({ ...options, destination: { host: '', port: 9000 }, monotonicNow: () => performance.now() + advanceBy });
      return transport;
    } })],
  });
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 } });
  try {
    await server.listen();
    const origin = 'http://127.0.0.1:' + server.httpServer.address().port;
    await context.route('https://**/*', route => route.abort());
    const controls = await context.newPage();
    await controls.goto(origin + '/ommf');
    await controls.locator('#host').fill('300.300.300.300');
    await controls.locator('#save').click();
    await expect(controls.locator('#error')).toContainText('IPv4');
    await controls.locator('#host').fill('127.0.0.1');
    await controls.locator('#save').click();
    await expect(controls.locator('#target-state')).toContainText('127.0.0.1:9000');
    await controls.locator('#host').fill('');
    await controls.locator('#save').click();
    await expect(controls.locator('#target-state')).toContainText('リハーサル');
    const [front, side] = await Promise.all([context.newPage(), context.newPage()]);
    await Promise.all([front.goto(origin + '/ommf-front-view/'), side.goto(origin + '/ommf-side-view')]);
    const errors = [];
    for (const page of [controls, front, side]) page.on('pageerror', e => errors.push(e.message));
    for (const page of [front, side]) {
      await expect(page.getByRole('status')).toContainText('展示開始を待っています');
      await expect.poll(() => movie(page).evaluate(el => [el.videoWidth, el.videoHeight])).toEqual([1920, 1080]);
    }
    await expect(controls.locator('#front-count')).toHaveText('接続 1');
    await expect(controls.locator('#side-count')).toHaveText('接続 1');
    await controls.getByRole('button', { name: '展示を開始' }).click();
    await expect.poll(() => mediaTime(side)).toBeGreaterThan(1.2);
    await expect.poll(async () => Math.abs(await mediaTime(front) - await mediaTime(side) - transport.state().offset)).toBeLessThan(0.18);
    await controls.getByRole('button', { name: '緊急停止' }).click();
    await expect(controls.locator('#status')).toHaveText('緊急停止中');
    await expect.poll(() => movie(side).evaluate(el => el.paused)).toBe(true);
    const held = await mediaTime(side);
    await side.waitForTimeout(250);
    expect(await mediaTime(side)).toBe(held);
    await expect(controls.locator('#cue')).toContainText('緊急停止');

    const map = await context.newPage();
    map.on('pageerror', e => errors.push(e.message));
    await map.addInitScript(() => {
      const now = Date.now.bind(Date);
      Date.now = () => now() + 7200000;
      window.WebSocket = class extends WebSocket {
        constructor(...args) {
          super(...args);
          if (this.url.endsWith('/ommf-show/ws')) window.exhibitPeer = this;
        }
      };
    });
    const mapLink = await controls.locator('#lan-map').getAttribute('href');
    await map.goto(mapLink || origin + '/ommf-map');
    await expect(map.locator('#journey-status')).toHaveText('緊急停止中');
    await expect.poll(() => brightness(map)).toBe(1);
    await expect.poll(() => centeredMarkerError(map)).toBeLessThan(2);
    const routeDrawing = map.locator('#line-map > svg > g').first();
    const departureTransform = await routeDrawing.evaluate(el => el.style.transform);
    expect(departureTransform).toContain('translate');
    await map.evaluate(() => window.exhibitPeer.close());
    await expect.poll(() => brightness(map)).toBe(0);
    await expect.poll(() => brightness(map)).toBe(1);
    await expect(map.locator('#journey-status')).toHaveText('緊急停止中');
    await controls.getByRole('button', { name: '停止から復帰' }).click();
    await expect.poll(() => mediaTime(side)).toBeGreaterThan(held + 0.15);
    await expect(map.locator('#journey-status')).toBeEmpty();

    // Move only the simulated server clock. Real media retains its original
    // end, seek points, decode latency and measured 28.662s camera offset.
    const { duration, position } = transport.state();
    advanceBy += (duration - 7 - position) * 1000;
    await expect.poll(() => movie(front).evaluate(el => el.paused && el.duration - el.currentTime < 0.12)).toBe(true);
    await expect.poll(() => mediaTime(side)).toBeGreaterThan(duration - 7.5);
    await expect.poll(() => routeDrawing.evaluate(el => el.style.transform)).not.toBe(departureTransform);
    await expect.poll(() => centeredMarkerError(map)).toBeLessThan(2);
    const outputs = [front, side, map];
    await Promise.all(outputs.map(page => page.evaluate(() => {
      window.fadeValues = [];
      const stage = document.getElementById('stage');
      new MutationObserver(() => window.fadeValues.push(Number(stage.style.opacity))).observe(stage, { attributes: true, attributeFilter: ['style'] });
    })));
    await expect(controls.locator('#loop')).toHaveText('2 周目', { timeout: 11000 });
    await expect.poll(() => mediaTime(front)).toBeLessThan(35);
    await expect.poll(() => mediaTime(side)).toBeLessThan(6);
    for (const page of outputs) {
      await expect.poll(() => brightness(page)).toBe(1);
      const samples = await page.evaluate(() => window.fadeValues);
      const dark = samples.findIndex(x => x < .12);
      expect(dark).toBeGreaterThan(0);
      expect(samples.slice(0, dark).some(x => x > .25 && x < .8)).toBe(true);
      expect(samples.slice(dark).some(x => x > .25 && x < .8)).toBe(true);
    }
    await controls.getByRole('button', { name: '展示を終了' }).click();
    await expect(controls.locator('#status')).toHaveText('待機中');
    await Promise.all(outputs.map(page => expect.poll(() => brightness(page)).toBe(0)));
    expect(errors).toEqual([]);
  } finally {
    await context.close();
    await server.close();
  }
});
