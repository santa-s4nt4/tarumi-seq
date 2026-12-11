import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import { LiveTimetable } from '../../src/live-timetable.js';
import { createRailProfile } from '../../src/rail-elevation.js';
import { positionAlong } from '../../src/simulation.js';

const read = name => JSON.parse(fs.readFileSync('public/data/' + name + '.json'));
const railway = read('railway-route');
const fleet = new LiveTimetable(read('timetable-reference'), railway, read('stations').stations);
const now = Date.parse('2026-11-20T15:30:00+09:00');
fleet.at(now);
const run = fleet.runs.find(r => r.train.id === '23');
const profile = createRailProfile(railway);
const noTiles = page => page.route('https://*.mapbox.com/**', route => route.abort());

test('PERFORMANCE pairs the iPhone over its QR HTTPS address with the external API offline', async ({ page, browser }) => {
  await page.route('**/local-api/**', route => route.fulfill({ status: 502 }));
  await noTiles(page);
  await page.goto('/performance/');
  await expect(page.locator('#performance-qr img')).toBeVisible();
  const direction = page.getByRole('group', { name: '進行方向' });
  await expect(direction.getByRole('button', { name: '自動判定', pressed: true })).toBeVisible();
  await direction.getByRole('button', { name: /^復路/ }).click();
  const selectedButton = direction.getByRole('button', { name: /^復路/, pressed: true });
  await expect(selectedButton).toHaveCSS('background-color', 'rgb(0, 255, 91)');
  await expect(direction.getByRole('button', { name: /^往路/, pressed: false })).not.toHaveCSS('background-color', 'rgb(0, 255, 91)');
  await expect(page.locator('#performance-train option', { hasText: '樽見行き' })).toHaveCount(0);
  const invitation = new URL(await page.locator('.sender-link').getAttribute('href'));
  expect(new URLSearchParams(invitation.hash.slice(1)).get('direction')).toBe('back');
  expect(invitation.protocol).toBe('https:');
  expect(await page.locator('#performance-qr img').evaluate(img => img.complete && img.naturalWidth > 0)).toBe(true);
  const phone = await browser.newPage({ ignoreHTTPSErrors: true });
  try {
    await phone.addInitScript(() => {
      window.starts = 0;
      Object.defineProperty(navigator, 'geolocation', { value: {
        watchPosition(ok) {
          window.starts++;
          setTimeout(() => ok({ timestamp: Date.now(), coords: { latitude: 35.5, longitude: 136.6, accuracy: 5, speed: 0 } }), 50);
          return 1;
        }, clearWatch() {},
      } });
    });
    // The sender role can submit a fix, but cannot issue invitations or read locations.
    const keys = new URLSearchParams(invitation.hash.slice(1));
    const resource = invitation.origin + '/performance/phone-links/' + keys.get('gps-send');
    const headers = { Authorization: 'Bearer ' + keys.get('key') };
    expect((await phone.request.post(invitation.origin + '/performance/phone-links')).status()).toBe(403);
    expect((await phone.request.get(resource, { headers })).status()).toBe(404);
    await phone.goto(invitation.href);
    await expect(phone.locator('main > p').first()).toContainText('復路（本巣方面）');
    await expect(page.locator('#performance-qr')).toBeHidden();
    expect(await phone.evaluate(() => window.starts)).toBe(0);
    await phone.getByRole('button', { name: 'GPSを送信する', exact: true }).click();
    await expect(phone.locator('#sender-status')).toContainText('PCに送信中');
    await expect(page.locator('#performance-qr')).toBeHidden();
    expect(await phone.evaluate(() => window.starts)).toBe(1);
    await expect(page.locator('.performance-gps')).toHaveAttribute('title', /GPS受信中|GPSを補正/);
    await page.getByRole('button', { name: 'スマホのGPSと連携', exact: true }).click();
    await direction.getByRole('button', { name: /^往路/ }).click();
    const outbound = new URL(await page.locator('.sender-link').getAttribute('href'));
    await phone.evaluate(hash => { location.hash = hash; }, outbound.hash);
    await expect(phone.locator('main > p').first()).toContainText('往路（樽見方面）');
    await expect(page.locator('#performance-qr')).toBeHidden();
    expect(await phone.evaluate(() => window.starts)).toBe(1);
    await phone.getByRole('button', { name: '送信を終了', exact: true }).click();
    await expect(page.locator('#performance-status')).toHaveText('GPS未接続');
    expect((await phone.request.head(resource, { headers })).status()).toBe(404);
    await page.getByRole('button', { name: 'スマホのGPSと連携', exact: true }).click();
    await expect(page.locator('#performance-qr img')).toBeVisible();
    const renewed = new URL(await page.locator('.sender-link').getAttribute('href'));
    expect(new URLSearchParams(renewed.hash.slice(1)).get('gps-send')).not.toBe(keys.get('gps-send'));
    await page.reload();
    await expect(direction.getByRole('button', { name: /^往路/, pressed: true })).toBeVisible();
    await expect(page.locator('#performance-train option', { hasText: '大垣行き' })).toHaveCount(0);
  } finally { await phone.close(); }
});

test('the phone streams a 10 Hz burst and the host advances delayed GPS to the current rail position', async ({ page, browser }) => {
  const motions = new Map(), streamResponses = [];
  page.on('websocket', socket => {
    if (!socket.url().endsWith('/performance/publish')) return;
    socket.on('framesent', ({ payload }) => {
      const { state } = JSON.parse(payload);
      if (state?.motion?.fixAt) motions.set(state.motion.speed, state.motion);
    });
  });
  page.on('response', response => {
    if (response.request().method() === 'GET' && response.url().includes('/performance/phone-links/')) {
      streamResponses.push(response.headers()['content-type']);
    }
  });
  await noTiles(page);
  await page.goto('/performance/?train=' + run.train.id);
  await expect(page.locator('#performance-qr img')).toBeVisible();
  await page.getByRole('group', { name: '進行方向' }).getByRole('button', { name: /^往路/ }).click();
  const invitation = await page.locator('.sender-link').getAttribute('href');
  const start = run.tunnels[0].start - 200;
  const samples = Array.from({ length: 10 }, (_, i) => {
    const [longitude, latitude] = profile.coordinateAt(start + i);
    return { longitude, latitude, speed: 8 + i * 0.25, accuracy: 4 };
  });
  const phone = await browser.newPage({ ignoreHTTPSErrors: true });
  try {
    await phone.addInitScript(samples => {
      // The phone's wall clock is 20 s behind the Mac, and each physical
      // measurement was captured 3.4 s before the browser delivers it.
      const realNow = Date.now.bind(Date);
      Date.now = () => realNow() - 20000;
      let index = 0, previous;
      function next(ok) {
        if (index < samples.length) previous = { timestamp: Date.now() - 3400, coords: samples[index++] };
        ok(previous);
      }
      Object.defineProperty(navigator, 'geolocation', { value: {
        watchPosition(ok) { next(ok); return 1; }, clearWatch() {}, getCurrentPosition: next,
      } });
    }, samples);
    await phone.goto(invitation);
    await phone.getByRole('button', { name: 'GPSを送信する', exact: true }).click();
    await expect(page.locator('#journey-speed')).toHaveText('36.9');
    await expect(page.locator('#journey-position-source')).toHaveText('GPS');
    await expect.poll(() => motions.size).toBe(samples.length);
    expect(streamResponses).toEqual(['application/x-ndjson']);
    samples.forEach((sample, i) => {
      const motion = motions.get(sample.speed);
      const age = (motion.at - motion.fixAt) / 1000;
      expect(age).toBeGreaterThan(3);
      expect(age).toBeLessThan(4.4);
      expect(motion.s).toBeCloseTo(start + i + sample.speed * age, 2);
    });
  } finally { await phone.close(); }
});

test('the direction on the QR selects the matching train when both directions meet at Motosu', async ({ page }) => {
  const time = Date.parse('2026-11-20T07:40:00+09:00');
  const station = railway.stations.find(station => station.order === 9);
  const position = { timestamp: time, coords: { latitude: station.lat, longitude: station.lon, accuracy: 4, speed: 0 } };
  await page.clock.setFixedTime(new Date(time));
  await noTiles(page);
  await page.route('**/performance/phone-links**', route => route.fulfill({ json: route.request().method() === 'POST'
    ? { id: 'test', reader: 'reader', writer: 'writer', phoneOrigin: 'https://localhost:5174' } : { position } }));
  await page.goto('/performance/');
  await expect(page.locator('#performance-status')).toHaveText('列車未特定');
  const direction = page.getByRole('group', { name: '進行方向' });
  await direction.getByRole('button', { name: /^復路/ }).click();
  await expect(page.locator('#performance-train')).toHaveValue('10');
  await expect(page.locator('#journey-position-source')).toHaveText('GPS');
  await direction.getByRole('button', { name: /^往路/ }).click();
  await expect(page.locator('#performance-train')).toHaveValue('5');
  await expect(page.locator('#journey-speed')).toHaveText('0.0');
});

test('offline operator jumps are mirrored, then the first fresh fix restores GPS tracking', async ({ page, browser, baseURL }) => {
  const id = '00000000-0000-0000-0000-000000000001';
  let position = null;
  await page.clock.setFixedTime(new Date(now));
  await noTiles(page);
  await page.route('**/performance/phone-links**', route => route.fulfill({ json: route.request().method() === 'POST'
    ? { id, reader: 'a'.repeat(64), writer: 'b'.repeat(64), phoneOrigin: 'https://127.0.0.1:5174', expiresAt: now + 7200000 }
    : { position, expiresAt: now + 7200000 } }));
  await page.goto('/performance/');
  await expect(page.locator('#performance-qr img')).toBeVisible();
  const link = new URL(await page.locator('#performance-qr input').inputValue());
  expect(link.hash).toBe('');
  await page.getByRole('button', { name: '運転画面へ' }).click();
  await page.locator('#performance-train').selectOption('23');
  await expect(page.locator('#performance-status')).toContainText('GPS未受信');
  await page.locator('#next-spot').click();
  const first = await page.locator('.cue-primary h2').textContent();
  await page.locator('#next-spot').click();
  await expect(page.locator('.cue-primary h2')).not.toHaveText(first);
  await page.locator('#previous-spot').click();
  await expect(page.locator('.cue-primary h2')).toHaveText(first);
  const ipad = await browser.newPage({ viewport: { width: 768, height: 1024 } });
  try {
    await noTiles(ipad);
    await ipad.goto(baseURL + link.pathname, { waitUntil: 'domcontentloaded' });
    const display = ipad.frameLocator('#replica');
    await expect(display.locator('.cue-primary h2')).toHaveText(first);
    await expect(display.locator('.performance-controls,#performance-qr')).toHaveCount(0);
    await expect(display.locator('#cue-countdown-focus')).toBeHidden();
    await page.getByRole('button', { name: '鳥瞰', exact: true }).click();
    await expect(display.locator('[data-view="bird"]')).toHaveAttribute('aria-pressed', 'true');
    const timestamp = now + 1000, point = positionAlong(run, run.secondsAt(timestamp) - 120);
    const [longitude, latitude] = profile.coordinateAt(point.s);
    position = { timestamp, coords: { longitude, latitude, accuracy: 5, speed: 8.5 } };
    await page.clock.setFixedTime(new Date(timestamp));
    await expect(page.locator('.performance-gps')).toHaveAttribute('title', /GPS受信中/);
    await expect(page.locator('#performance-status')).toHaveText('');
    await expect(page.locator('#journey-speed')).toHaveText('30.6');
    await expect(display.locator('#journey-speed')).toHaveText('30.6');
    await expect(page.locator('#cue-list')).toContainText('120秒遅れ');
    await expect(display.locator('#cue-list')).toContainText('120秒遅れ');
    await ipad.reload();
    await expect(display.locator('#cue-list')).toContainText('120秒遅れ');
  } finally { await ipad.close(); }
});

test('tunnel countdown and manual portal transitions also work with the phone API offline', async ({ page }) => {
  const tunnel = run.tunnels[0];
  const time = run.epoch + (tunnel.entryT - 5) * 1000;
  await page.clock.setFixedTime(new Date(time));
  await noTiles(page);
  await page.route('**/performance/phone-links**', route => route.fulfill({ status: 502 }));
  await page.goto('/performance/');
  await page.getByRole('button', { name: '運転画面へ' }).click();
  await page.locator('#performance-train').selectOption(run.train.id);
  await expect(page.locator('#cue-countdown-focus')).toBeVisible();
  await expect(page.locator('#cue-countdown-focus')).toHaveAttribute('data-target', 'entrance');
  await page.locator('#next-spot').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.locator('#next-spot').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.locator('#previous-spot').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});

test('with the WAN blocked at startup GPS drives the local map, holds the station and resumes at the measured speed', async ({ page, context, baseURL }) => {
  const timestamp = run.epoch + (run.tunnels[0].entryT + 3) * 1000;
  await page.clock.setFixedTime(new Date(timestamp));
  const station = run.stops.find(stop => stop.station === 9);
  const [longitude, latitude] = profile.coordinateAt(station.s - 25);
  let position;
  const localOrigin = new URL(baseURL).origin;
  await context.route(/^https?:/, route => new URL(route.request().url()).origin === localOrigin ? route.fallback() : route.abort('internetdisconnected'));
  await page.route('**/performance/phone-links**', route => route.fulfill({ json: route.request().method() === 'POST'
    ? { id: 'test', reader: 'reader', writer: 'writer', phoneOrigin: 'https://localhost:5174' }
    : { position } }));
  await page.goto('/performance/');
  await page.getByRole('button', { name: '運転画面へ' }).click();
  await page.locator('#performance-train').selectOption(run.train.id);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  position = { timestamp, coords: { longitude, latitude, accuracy: 4, speed: 0 } };
  await expect(page.locator('#journey-speed')).toHaveText('0.0');
  await expect(page.locator('.cue-primary h2')).toHaveText('本巣駅に到着');
  await expect(page.locator('.cue-primary strong')).toHaveText('0');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(page.locator('.gps-marker')).toHaveCount(0);
  for (const segment of ['.line-track', '.line-river', '.line-bridge', '.line-tunnel']) {
    await expect(page.locator('#line-map ' + segment).first()).toBeVisible();
  }
  const followed = page.locator('#line-map .is-followed');
  const atStation = page.locator('#line-map [data-station="9"] circle');
  await expect.poll(async () => {
    const marker = await followed.boundingBox(), stop = await atStation.boundingBox();
    return Math.hypot(marker.x + marker.width / 2 - stop.x - stop.width / 2,
      marker.y + marker.height / 2 - stop.y - stop.height / 2);
  }).toBeLessThan(2);
  const later = page.locator('#cue-list .cue-card strong').nth(1);
  const remaining = await later.textContent();
  await page.clock.setFixedTime(new Date(timestamp + 4000));
  await expect(page.locator('#journey-position-source')).toHaveText('位置推定');
  const [jitterLon, jitterLat] = profile.coordinateAt(station.s + 24);
  position = { timestamp: timestamp + 4000, coords: { longitude: jitterLon, latitude: jitterLat, accuracy: 4, speed: 0.6 } };
  await expect(page.locator('#journey-position-source')).toHaveText('GPS');
  await expect(page.locator('.cue-primary h2')).toHaveText('本巣駅に到着');
  await expect(later).toHaveText(remaining);
  const [lon, lat] = profile.coordinateAt(station.s - 18);
  position = { timestamp: timestamp + 5000, coords: { longitude: lon, latitude: lat, accuracy: 4, speed: 12.5 } };
  await page.clock.setFixedTime(new Date(position.timestamp));
  await expect(page.locator('#journey-speed')).toHaveText('45.0');
  await expect(page.locator('.cue-primary h2')).not.toHaveText('本巣駅に到着');
  const track = page.locator('#line-map svg > g').first();
  const before = await track.getAttribute('style');
  await page.clock.setFixedTime(new Date(position.timestamp + 2000));
  await expect(track).not.toHaveAttribute('style', before);
});

for (const loss of ['browser offline', 'WAN loss on a connected LAN']) test('a running map keeps following the train after ' + loss, async ({ page, context }) => {
  await page.clock.setFixedTime(new Date(now));
  await page.goto('/performance/?train=' + run.train.id);
  await page.getByRole('button', { name: '運転画面へ' }).click();
  await expect(page.locator('#map .current-marker')).toBeVisible();
  await expect(page.locator('#line-map')).toBeHidden();
  if (loss === 'browser offline') await context.setOffline(true);
  else {
    await page.route('https://*.mapbox.com/**', route => route.abort('internetdisconnected'));
    await page.locator('#next-spot').click();
    expect(await page.evaluate(() => navigator.onLine)).toBe(true);
  }
  const local = page.locator('#line-map');
  await expect(local).toBeVisible();
  await expect(local.locator('.is-followed')).toBeVisible();
  const track = local.locator('svg > g').first();
  const before = await track.getAttribute('style');
  await page.getByRole('button', { name: '25 m進める' }).click();
  await expect(track).not.toHaveAttribute('style', before);
  if (loss === 'WAN loss on a connected LAN') {
    await page.unroute('https://*.mapbox.com/**');
    await page.locator('#next-spot').click();
    await expect(local).toBeHidden({ timeout: 15000 });
    await expect(page.locator('#map .current-marker')).toBeVisible();
  }
});

test('tunnel corrections, dead reckoning and an emergency pause stay in sync with the read-only viewer', async ({ page, browser, baseURL }) => {
  const time = run.epoch + run.tunnels[0].entryT * 1000;
  const [longitude, latitude] = profile.coordinateAt(run.tunnels[0].start + 12);
  let position = { timestamp: time, coords: { longitude, latitude, accuracy: 5, speed: 3 } };
  await page.clock.setFixedTime(new Date(time));
  await noTiles(page);
  await page.route('**/performance/phone-links**', route => route.fulfill({ json: route.request().method() === 'POST'
    ? { id: 'test', reader: 'reader', writer: 'writer', phoneOrigin: 'https://localhost:5174' } : { position } }));
  await page.goto('/performance/?train=' + run.train.id);
  await page.getByRole('button', { name: '運転画面へ' }).click();
  await expect(page.locator('#journey-speed')).toHaveText('10.8');
  await page.clock.setFixedTime(new Date(time + 8000));
  await expect(page.locator('#journey-position-source')).toHaveText('位置推定');
  await expect(page.locator('#journey-speed')).toHaveText('10.8');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('button', { name: /トンネル1 · 出口へ/ }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.getByRole('button', { name: /トンネル1 · 坑内に戻す/ }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '一時停止', exact: true }).click();
  await page.getByRole('button', { name: '25 m進める' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.getByRole('button', { name: '25 m戻す' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const fixedValue = await page.locator('.performance-progress').getAttribute('value');
  const ipad = await browser.newPage({ viewport: { width: 768, height: 1024 } });
  try {
    await noTiles(ipad);
    await ipad.goto(baseURL + '/performance/view/');
    const display = ipad.frameLocator('#replica');
    await expect(display.locator('#journey-position-source')).toHaveText('一時停止');
    await expect(display.locator('#journey-speed')).toHaveText('0.0');
    await expect(display.locator('.performance-controls')).toHaveCount(0);
    await page.clock.setFixedTime(new Date(time + 90000));
    await expect(page.locator('.performance-progress')).toHaveAttribute('value', fixedValue);
    await expect(display.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.reload();
    await page.getByRole('button', { name: '運転画面へ' }).click();
    await expect(page.locator('#journey-position-source')).toHaveText('一時停止');
    await expect(page.locator('.performance-progress')).toHaveAttribute('value', fixedValue);
    await page.getByRole('button', { name: '再生', exact: true }).click();
    await expect(display.locator('#journey-speed')).toHaveText('10.8');
    await expect(display.locator('#journey-position-source')).toHaveText('位置推定');
    await page.clock.setFixedTime(new Date(time + 100000));
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

    const [lon, lat] = profile.coordinateAt(run.tunnels[0].start + 20);
    position = { timestamp: time + 101000, coords: { longitude: lon, latitude: lat, accuracy: 8, speed: 8 } };
    await page.clock.setFixedTime(new Date(position.timestamp));
    await expect(page.locator('#journey-speed')).toHaveText('28.8');
    await page.clock.setFixedTime(new Date(position.timestamp + 1100));
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(display.locator('#journey-speed')).toHaveText('28.8');
    await expect(display.locator('html')).toHaveAttribute('data-theme', 'dark');
  } finally { await ipad.close(); }
});
