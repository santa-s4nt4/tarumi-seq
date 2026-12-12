import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import { LiveTimetable } from '../../src/live-timetable.js';
import { createRailProfile } from '../../src/rail-elevation.js';
import { positionAlong, timeAtDistance } from '../../src/simulation.js';

const read = name => JSON.parse(fs.readFileSync('public/data/' + name + '.json'));
const railway = read('railway-route');
const fleet = new LiveTimetable(read('timetable-reference'), railway, read('stations').stations);
const now = Date.parse('2026-11-20T15:30:00+09:00');
fleet.at(now);
const run = fleet.runs.find(r => r.train.id === '23');
const profile = createRailProfile(railway);
const mapRequests = url => url.hostname.endsWith('.mapbox.com') || url.pathname.startsWith('/performance/mapbox/');
const noTiles = page => page.route(mapRequests, route => route.abort());
// The train marker and map attribution are part of the map itself.
const viewerControls = 'button:visible:not(#map button, #line-map button), select:visible';

test('the wired iPad link is independent of the tethered GPS invitation', async ({ page }) => {
  let viewerOrigin = 'http://192.168.10.210:5173';
  let phoneReady = false;
  await noTiles(page);
  await page.route('**/performance/view-origin', route => route.fulfill({ json: { viewerOrigin } }));
  await page.route('**/performance/phone-links**', route => {
    if (!phoneReady) return route.fulfill({ status: 503 });
    const invitation = { id: 'paired', reader: 'reader', writer: 'writer', phoneOrigin: 'https://172.20.10.8:5174' };
    return route.fulfill({ json: route.request().method() === 'POST' ? invitation : {} });
  });
  await page.goto('/performance/');
  await page.locator('.performance-links summary').click();
  const viewer = page.getByLabel('iPad閲覧リンク');
  await expect(viewer).toHaveValue(viewerOrigin + '/performance/view/');
  await expect(page.locator('.performance-retry')).toBeVisible();
  phoneReady = true;
  await page.locator('.performance-retry').click();
  await expect(page.locator('.sender-link')).toHaveAttribute('href', /^https:\/\/172\.20\.10\.8:5174\//);
  await expect(viewer).toHaveValue(viewerOrigin + '/performance/view/');
  viewerOrigin = null;
  await page.locator('.performance-links summary').click();
  await page.locator('.performance-links summary').click();
  await expect(viewer).toHaveValue('');
  await expect(page.locator('.copy-view')).toBeDisabled();
  await expect(page.locator('.sender-link')).toBeVisible();
});

test('two consistent coarse measurements select a unique service and update the operator and iPad', async ({ page, context }) => {
  await noTiles(page);
  const planned = positionAlong(run, run.secondsAt(now)).s;
  const at = (seconds, meters) => {
    const [longitude, latitude] = profile.coordinateAt(planned + meters);
    return { timestamp: now + seconds * 1000, coords: { latitude, longitude, accuracy: 350, speed: 10 } };
  };
  let position = at(0, 85);
  await page.clock.setFixedTime(new Date(now));
  await page.route('**/performance/phone-links**', route => route.fulfill({ json: route.request().method() === 'POST'
    ? { id: 'test', reader: 'reader', writer: 'writer', phoneOrigin: 'https://localhost:5174' } : { position } }));
  await page.goto('/performance/');
  await page.getByRole('button', { name: /^往路/ }).click();
  await page.getByRole('button', { name: '運転画面へ' }).click();
  await expect(page.locator('#performance-status')).toHaveText('GPS確認中');
  await expect(page.locator('#performance-train')).toHaveValue('');
  position = at(2, 105);
  await page.clock.setFixedTime(new Date(position.timestamp));
  await expect(page.locator('#performance-train')).toHaveValue(run.train.id);
  await expect(page.locator('#journey-position-source')).toHaveText('GPS・ダイヤ補正');
  const speed = await page.locator('#journey-speed').textContent();
  const ipad = await context.newPage();
  await noTiles(ipad);
  await ipad.goto('/performance/view/');
  const display = ipad.frameLocator('#replica');
  await expect(display.locator('#journey-position-source')).toHaveText('GPS・ダイヤ補正');
  await expect(display.locator('#journey-speed')).toHaveText(speed);
});

test('a Mac without animation frames publishes a fresh snapshot and course on every connection', async ({ page }) => {
  await page.clock.setFixedTime(new Date(now));
  await noTiles(page);
  await page.route('**/performance/phone-links**', route => route.fulfill({ status: 503 }));
  await page.addInitScript(() => { window.requestAnimationFrame = () => 0; });
  const connections = [];
  await page.routeWebSocket('**/performance/publish', socket => {
    const packets = [];
    connections.push({ socket, packets });
    socket.onMessage(raw => packets.push(JSON.parse(raw)));
  });
  await page.goto('/performance/?train=' + run.train.id);
  await expect.poll(() => connections[0]?.packets.length).toBe(1);
  const first = connections[0].packets[0];
  expect(first.state).toMatchObject({ train: run.train.id, clock: now });
  expect(first.course.length).toBeGreaterThan(0);
  await page.clock.setFixedTime(new Date(now + 5000));
  await connections[0].socket.close();
  await expect.poll(() => connections[1]?.packets.length).toBe(1);
  const reconnected = connections[1].packets[0];
  expect(reconnected.state).toMatchObject({ train: run.train.id, epoch: first.state.epoch, clock: now + 5000 });
  expect(reconnected.course).toEqual(first.course);
});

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
    await expect(phone.locator('#sender-status')).toContainText('Macに送信しました');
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

test('the phone requests GPS every second during a slow read and streams faster watch fixes immediately', async ({ page, browser }) => {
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
      let index = 0, previous, watch, burst;
      window.readTimes = [];
      function next(ok) {
        if (index < samples.length) previous = { timestamp: Date.now() - 3400, coords: samples[index++] };
        ok(previous);
      }
      Object.defineProperty(navigator, 'geolocation', { value: {
        watchPosition(ok) { watch = ok; next(ok); return 1; },
        clearWatch() { clearInterval(burst); },
        getCurrentPosition(ok) {
          window.readTimes.push(performance.now());
          if (window.readTimes.length === 1) return setTimeout(() => next(ok), 1600);
          next(ok);
          if (window.readTimes.length === 3) {
            burst = setInterval(() => {
              next(watch);
              if (index === samples.length) clearInterval(burst);
            }, 100);
          }
        },
      } });
    }, samples);
    await phone.goto(invitation);
    await phone.getByRole('button', { name: 'GPSを送信する', exact: true }).click();
    await expect(page.locator('#journey-speed')).toHaveText('36.9');
    await expect(page.locator('#journey-position-source')).toHaveText('GPS');
    await expect.poll(() => motions.size).toBe(samples.length);
    await expect(phone.locator('[data-fix]')).toContainText('1秒ごとに測位を要求中');
    const reads = await phone.evaluate(() => window.readTimes.slice(0, 3));
    for (let i = 1; i < reads.length; i++) {
      expect(reads[i] - reads[i - 1]).toBeGreaterThan(750);
      expect(reads[i] - reads[i - 1]).toBeLessThan(1500);
    }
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

test('the latest real sample is retried and a returning phone automatically starts both maps moving off the platform', async ({ page, browser }) => {
  await noTiles(page);
  await page.goto('/performance/?train=' + run.train.id);
  await expect(page.locator('#performance-qr img')).toBeVisible();
  const invitation = await page.locator('.sender-link').getAttribute('href');
  const stop = run.stops[1], attempts = [];
  const phone = await browser.newPage({ ignoreHTTPSErrors: true });
  const ipad = await page.context().newPage();
  try {
    await phone.addInitScript(() => {
      window.starts = 0;
      Object.defineProperty(navigator, 'geolocation', { value: {
        watchPosition(ok) { window.report = ok; return ++window.starts; },
        clearWatch() { window.report = null; },
      } });
    });
    await phone.route('**/performance/phone-links/*', route => {
      if (route.request().method() === 'PUT') {
        attempts.push(route.request().postDataJSON());
        if (attempts.length === 1) return route.fulfill({ status: 503 });
      }
      return route.continue();
    });
    const report = async (offset, speed, age) => {
      const [longitude, latitude] = profile.coordinateAt(stop.s + offset);
      await phone.evaluate(({ longitude, latitude, speed, age }) => {
        window.report({ timestamp: Date.now() - age, coords: { longitude, latitude, speed, accuracy: 4 } });
      }, { longitude, latitude, speed, age });
    };
    await phone.goto(invitation);
    await phone.getByRole('button', { name: 'GPSを送信する' }).click();
    await report(0, 0, 5000);
    await expect.poll(() => attempts.length).toBe(2);
    expect(attempts[1]).toEqual(attempts[0]);
    await expect(page.locator('.cue-primary h2')).toHaveText(stop.name + '駅に停車');
    await noTiles(ipad);
    await ipad.goto('/performance/view/');
    const viewer = ipad.frameLocator('#replica');
    await expect(viewer.locator('.cue-primary h2')).toHaveText(stop.name + '駅に停車');
    await phone.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
    expect(await phone.evaluate(() => window.report === null)).toBe(true);
    await phone.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow')));
    await expect.poll(() => phone.evaluate(() => window.starts)).toBe(2);
    await phone.reload();
    await expect(phone.getByRole('button', { name: '送信を終了' })).toBeVisible();
    await report(2, 2, 2000);
    await expect.poll(() => attempts.length).toBe(3);
    await report(11, 4, 0);
    await expect(page.locator('#journey-speed')).toHaveText('14.4');
    await expect(viewer.locator('#journey-speed')).toHaveText('14.4');
    await expect(page.locator('.cue-primary h2')).not.toHaveText(stop.name + '駅に停車');
    await expect(viewer.locator('.cue-primary h2')).not.toHaveText(stop.name + '駅に停車');
    await phone.getByRole('button', { name: '送信を終了' }).click();
    await phone.reload();
    await expect(phone.locator('#sender-status')).toContainText('連携が終了');
    expect(await phone.evaluate(() => window.starts)).toBe(0);
  } finally { await phone.close(); await ipad.close(); }
});

test('the iPhone identifies failed stages and reconnects the same invitation without ending GPS', async ({ page, browser }) => {
  await noTiles(page);
  await page.goto('/performance/?train=' + run.train.id);
  await expect(page.locator('#performance-qr img')).toBeVisible();
  const invitation = await page.locator('.sender-link').getAttribute('href');
  const phone = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 375, height: 667 } });
  const decision = phone.locator('[data-decision]'), network = phone.locator('[data-network]'), sensor = phone.locator('[data-fix]');
  const reconnect = phone.getByRole('button', { name: '再接続', exact: true });
  const [longitude, latitude] = profile.coordinateAt(run.tunnels[0].start - 150);
  const fix = (accuracy, speed = 8) => phone.evaluate(coords => {
    window.watches.at(-1)({ timestamp: Date.now(), coords });
  }, { longitude, latitude, accuracy, speed });
  try {
    await phone.addInitScript(() => {
      window.watches = [];
      Object.defineProperty(navigator, 'geolocation', { value: {
        watchPosition(ok) { window.watches.push(ok); return window.watches.length; }, clearWatch() {},
      } });
    });
    await phone.goto(invitation);
    await reconnect.click();
    await expect(network).toContainText('接続中 · 応答');
    expect(await phone.evaluate(() => window.watches.length)).toBe(0);
    await phone.getByRole('button', { name: 'GPSを送信する' }).click();
    await fix(650);
    await expect(sensor).toContainText('±650 m');
    await expect(decision).toContainText('精度不足');
    await expect(sensor).toContainText('更新待ち');
    await expect(network).toContainText('接続中 · 応答');
    await phone.context().setOffline(true);
    await fix(4, 9);
    await expect(network).toContainText(/送信できません|応答待ち/);
    await reconnect.click();
    expect(await phone.evaluate(() => window.watches.length)).toBe(2);
    await phone.context().setOffline(false);
    await expect(decision).toContainText('位置を採用');
    await expect(page.locator('#journey-speed')).toHaveText('32.4');
    expect(phone.url()).toBe(invitation);
    await fix(5, 10);
    await expect(decision).toContainText(/位置を採用.*測位から約\d+ ms/);
    await expect(page.locator('#journey-speed')).toHaveText('36.0');
    const qr = new URL(invitation), keys = new URLSearchParams(qr.hash.slice(1));
    const url = qr.origin + '/performance/phone-links/' + keys.get('gps-send') + '/status';
    const headers = { Authorization: 'Bearer ' + keys.get('key') };
    expect((await phone.request.post(url, { headers, data: { decision: 'applied' } })).status()).toBe(404);
    const status = await (await phone.request.get(url, { headers })).json();
    expect(status.feedback.decision).toBe('applied');
    expect(status).not.toHaveProperty('position');
    await page.close();
    await expect(decision).toContainText('運転画面が未接続');
    await phone.getByRole('button', { name: '送信を終了' }).click();
    await expect(reconnect).toBeDisabled();
    expect((await phone.request.get(url, { headers })).status()).toBe(404);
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
  const ipad = await browser.newPage({ viewport: { width: 768, height: 1024 }, isMobile: true, hasTouch: true });
  try {
    await noTiles(ipad);
    await ipad.goto(baseURL + link.pathname, { waitUntil: 'domcontentloaded' });
    const display = ipad.frameLocator('#replica');
    await expect(display.locator('.cue-primary h2')).toHaveText(first);
    await expect(display.locator('#line-map .is-followed')).toBeVisible();
    await expect(ipad.locator('#play')).toBeHidden();
    await expect(display.locator('.performance-controls,#performance-qr')).toHaveCount(0);
    await expect(display.locator(viewerControls)).toHaveCount(0);
    await expect(display.locator('.cue-primary h2')).toBeVisible();
    await expect(display.locator('#journey-clock')).toBeVisible();
    await expect(display.locator('#journey-speed')).toBeVisible();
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
    await ipad.setViewportSize({ width: 1024, height: 768 });
    await ipad.reload();
    await expect(display.locator('#cue-list')).toContainText('120秒遅れ');
    await expect(display.locator('#line-map .is-followed')).toBeVisible();
    await expect(display.locator(viewerControls)).toHaveCount(0);
    await expect(display.locator('#journey-speed')).toBeVisible();
  } finally { await ipad.close(); }
});

test('tunnel countdown and manual portal transitions also work with the phone API offline', async ({ page, context }) => {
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
  const ipad = await context.newPage();
  await ipad.setViewportSize({ width: 1024, height: 768 });
  await noTiles(ipad);
  await ipad.goto('/performance/view/');
  const display = ipad.frameLocator('#replica');
  await expect(display.locator('#cue-countdown-focus')).toBeVisible();
  await expect(display.locator('#cue-countdown-focus')).toHaveAttribute('data-target', 'entrance');
  await expect(display.locator(viewerControls)).toHaveCount(0);
  const enter = page.getByRole('button', { name: 'スキップ トンネル1に入った', exact: true });
  const undoEntry = page.getByRole('button', { name: '巻き戻し トンネル1に入る前へ（坑外）' });
  await enter.hover();
  await page.mouse.down();
  await page.clock.setFixedTime(new Date(time + 6000));
  // The train enters naturally during the press. Releasing must still land
  // at the advertised entrance, not jump to the exit.
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(undoEntry).toBeVisible();
  await expect(enter).toBeVisible();
  await page.mouse.up();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(display.locator('html')).toHaveAttribute('data-theme', 'dark');
  await undoEntry.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(display.locator('html')).toHaveAttribute('data-theme', 'light');
  await enter.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('button', { name: 'スキップ トンネル1を出た', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.getByRole('button', { name: '巻き戻し トンネル1を出る前へ（出口の25 m手前）' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(display.locator('html')).toHaveAttribute('data-theme', 'dark');
});

test('GPS crossing a booked station holds both offline maps until departure is confirmed', async ({ page, context, baseURL }) => {
  const timestamp = Math.round(run.epoch + (run.tunnels[0].entryT + 3) * 1000);
  await page.clock.setFixedTime(new Date(timestamp));
  const station = run.stops.find(stop => stop.station === 9);
  let position, receivedFix;
  page.on('websocket', socket => {
    if (socket.url().endsWith('/performance/publish')) socket.on('framesent', ({ payload }) => {
      receivedFix = JSON.parse(payload).state?.motion?.fixAt;
    });
  });
  async function measure(seconds, meters, speed) {
    const [longitude, latitude] = profile.coordinateAt(station.s + meters);
    const time = timestamp + seconds * 1000;
    await page.clock.setFixedTime(new Date(time));
    position = { timestamp: time, coords: { longitude, latitude, accuracy: 4, speed } };
    await expect.poll(() => receivedFix).toBe(time);
  }
  const localOrigin = new URL(baseURL).origin;
  await context.route(/^https?:/, route => new URL(route.request().url()).origin === localOrigin ? route.fallback() : route.abort('internetdisconnected'));
  await noTiles(context);
  await page.route('**/performance/phone-links**', route => route.fulfill({ json: route.request().method() === 'POST'
    ? { id: 'test', reader: 'reader', writer: 'writer', phoneOrigin: 'https://localhost:5174' }
    : { position } }));
  await page.goto('/performance/');
  await page.getByRole('button', { name: '運転画面へ' }).click();
  await page.locator('#performance-train').selectOption(run.train.id);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await measure(0, -60, 9);
  await expect(page.locator('#journey-speed')).toHaveText('32.4');
  await measure(2, 40, 9); // Neither measurement is within 25 m of the platform.
  await expect(page.locator('#journey-speed')).toHaveText('0.0');
  await expect(page.locator('.cue-primary h2')).toHaveText('本巣駅に停車');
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
  await page.clock.setFixedTime(new Date(timestamp + 7000));
  await expect(page.locator('#journey-position-source')).toHaveText('位置推定');
  const ipad = await context.newPage();
  await ipad.setViewportSize({ width: 768, height: 1024 });
  await ipad.goto('/performance/view/');
  const viewer = ipad.frameLocator('#replica');
  await expect(viewer.locator('.cue-primary h2')).toHaveText('本巣駅に停車');
  await expect(viewer.locator('#journey-speed')).toHaveText('0.0');
  await expect(viewer.locator(viewerControls)).toHaveCount(0);
  await measure(7, 24, 0.6);
  await expect(page.locator('#journey-position-source')).toHaveText('GPS');
  await measure(8, -18, 12.5);
  await expect(page.locator('.cue-primary h2')).toHaveText('本巣駅に停車');
  await expect(later).toHaveText(remaining);
  await measure(9, 40, 12.5);
  await expect(page.locator('#journey-speed')).toHaveText('0.0');
  await measure(10, 53, 12.5);
  await expect(page.locator('#journey-speed')).toHaveText('45.0');
  await expect(viewer.locator('#journey-speed')).toHaveText('45.0');
  await expect(page.locator('.cue-primary h2')).not.toHaveText('本巣駅に停車');
  const track = page.locator('#line-map svg > g').first();
  const before = await track.getAttribute('style');
  await page.clock.setFixedTime(new Date(position.timestamp + 2000));
  await expect(track).not.toHaveAttribute('style', before);
});

test('at Hinata the station hold stays visible until departure towards the nearby tunnel', async ({ page }) => {
  const stop = run.stops.find(stop => stop.name === '日当');
  const timestamp = run.epoch + stop.arrivalSeconds * 1000;
  const [longitude, latitude] = profile.coordinateAt(stop.s + 10);
  const position = { timestamp, coords: { longitude, latitude, accuracy: 4, speed: 8 } };
  await page.clock.setFixedTime(new Date(timestamp));
  await noTiles(page);
  await page.route('**/performance/phone-links**', route => route.fulfill({ json: route.request().method() === 'POST'
    ? { id: 'test', reader: 'reader', writer: 'writer', phoneOrigin: 'https://localhost:5174' } : { position } }));
  await page.goto('/performance/?train=' + run.train.id);
  await page.getByRole('button', { name: '運転画面へ' }).click();
  const title = page.getByRole('heading', { name: '日当駅に停車' });
  await expect(title).toBeVisible();
  await expect(page.locator('#journey-speed')).toBeVisible();
  await expect(page.locator('#journey-speed')).toHaveText('0.0');
  await page.clock.setFixedTime(new Date(timestamp + 60000));
  await expect(title).toBeVisible();
  await expect(page.locator('#cue-countdown-focus')).toBeHidden();
  await page.getByRole('button', { name: '再生', exact: true }).click();
  await expect(page.locator('#countdown-target')).toHaveText('トンネル5開始まで');
  await expect(page.locator('#cue-countdown-focus')).toBeVisible();
});

for (const loss of ['browser offline', 'WAN loss on a connected LAN']) test('a running map retains cached terrain after ' + loss, async ({ page, context }) => {
  await page.clock.setFixedTime(new Date(now));
  await page.goto('/performance/?train=' + run.train.id);
  await page.getByRole('button', { name: '運転画面へ' }).click();
  await expect(page.locator('#map .current-marker')).toBeVisible();
  await expect(page.locator('#line-map')).toBeHidden();
  await page.waitForTimeout(1800);
  if (loss === 'browser offline') await context.setOffline(true);
  else await page.route('https://*.mapbox.com/**', route => route.abort('internetdisconnected'));
  const local = page.locator('#line-map');
  await page.getByRole('button', { name: '25 m進める' }).click();
  // Wait beyond the missing-tile grace period before asserting the warm map stayed visible.
  await page.waitForTimeout(1750);
  await expect(local).toBeHidden();
  await expect(page.locator('#map .current-marker')).toBeVisible();
  for (let n = 0; n < 3; n++) await page.locator('#next-spot').click();
  await expect(local).toBeVisible();
  await expect(local.locator('.is-followed')).toBeVisible();
  const track = local.locator('svg > g').first();
  const before = await track.getAttribute('style');
  await page.getByRole('button', { name: '25 m進める' }).click();
  await expect(track).not.toHaveAttribute('style', before);
  if (loss === 'WAN loss on a connected LAN') await page.unroute('https://*.mapbox.com/**');
  else await context.setOffline(false);
  await expect(local).toBeHidden({ timeout: 20000 });
  await expect(page.locator('#map .current-marker')).toBeVisible();
});

test('an iPad with only exhibition LAN access loads Mapbox terrain after the Mac uplink returns', async ({ page, browser, baseURL }) => {
  await noTiles(page);
  await page.clock.setFixedTime(new Date(now));
  await page.goto('/performance/?train=' + run.train.id);
  await page.getByRole('button', { name: '運転画面へ' }).click();
  const ipad = await browser.newPage({ viewport: { width: 1024, height: 768 }, isMobile: true, hasTouch: true });
  try {
    const origin = new URL(baseURL).origin;
    const loaded = new Set(), directMapbox = new Set();
    let uplink = false, missedStyle = false;
    await ipad.context().addInitScript(() => Object.defineProperty(navigator, 'onLine', { get: () => false }));
    await ipad.context().route(/^https?:/, route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) {
        if (url.hostname.endsWith('.mapbox.com')) directMapbox.add(url.hostname);
        return route.abort('internetdisconnected');
      }
      if (!uplink && url.pathname.startsWith('/performance/mapbox/')) {
        if (url.pathname.includes('/styles/v1/')) missedStyle = true;
        return route.fulfill({ status: 503, headers: { 'cache-control': 'no-store' } });
      }
      return route.continue();
    });
    ipad.on('response', response => {
      const { pathname } = new URL(response.url());
      if (!response.ok() || !pathname.startsWith('/performance/mapbox/')) return;
      if (pathname.includes('/styles/v1/')) loaded.add('style');
      if (pathname.includes('/map-sessions/v1')) loaded.add('session');
      if (pathname.endsWith('.vector.pbf')) loaded.add('vector');
      if (pathname.includes('terrain-dem') && /\/\d+\/\d+\/\d+/.test(pathname)) loaded.add('terrain');
    });
    await ipad.goto(origin + '/performance/view/');
    const replica = ipad.frameLocator('#replica');
    await expect.poll(() => missedStyle).toBe(true);
    await expect(replica.locator('#line-map')).toBeVisible();
    uplink = true;
    await expect.poll(() => [...loaded].sort(), { timeout: 30000 }).toEqual(['session', 'style', 'terrain', 'vector']);
    await expect(replica.locator('#line-map')).toBeHidden({ timeout: 15000 });
    await expect(replica.locator('#map .current-marker')).toBeVisible();
    expect([...directMapbox]).toEqual([]);
  } finally { await ipad.close(); }
});

test('an iPad keeps its warm Mapbox frame while disconnected from the Mac', async ({ page, browser, baseURL }) => {
  await page.clock.setFixedTime(new Date(now));
  await page.goto('/performance/?train=' + run.train.id);
  await page.getByRole('button', { name: '運転画面へ' }).click();
  const ipad = await browser.newPage({ viewport: { width: 1024, height: 768 }, isMobile: true, hasTouch: true });
  try {
    await ipad.goto(new URL('/performance/view/', baseURL).href);
    const replica = ipad.frameLocator('#replica');
    await expect(ipad.locator('#status')).toBeHidden();
    await expect(replica.locator('#map .current-marker')).toBeVisible();
    await expect(replica.locator('#line-map')).toBeHidden();
    await ipad.waitForTimeout(1800);
    await ipad.locator('#replica').evaluate(frame => { frame.dataset.original = 'yes'; });
    await ipad.context().setOffline(true);
    await expect(ipad.locator('#status')).toContainText('再接続中');
    await ipad.waitForTimeout(1750);
    await expect(replica.locator('#line-map')).toBeHidden();
    await expect(replica.locator('#map .current-marker')).toBeVisible();
    await ipad.context().setOffline(false);
    await expect(ipad.locator('#status')).toBeHidden();
    await expect(ipad.locator('#replica')).toHaveAttribute('data-original', 'yes');
    await expect(replica.locator('#line-map')).toBeHidden();
  } finally { await ipad.close(); }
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
  const diagramSpeed = positionAlong(run, run.tunnels[0].entryT).speed.toFixed(1);
  await expect(page.locator('#journey-speed')).toHaveText(diagramSpeed);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('button', { name: 'スキップ トンネル1を出た', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.setViewportSize({ width: 320, height: 844 });
  const rewind = page.getByRole('button', { name: '巻き戻し トンネル1を出る前へ（出口の25 m手前）' });
  await expect(rewind.locator('.spot-destination')).toBeInViewport({ ratio: 1 });
  expect(await rewind.evaluate(button => button.scrollWidth <= button.clientWidth)).toBe(true);
  await rewind.click();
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
    await expect(display.locator(viewerControls)).toHaveCount(0);
    await page.clock.setFixedTime(new Date(time + 90000));
    await expect(page.locator('.performance-progress')).toHaveAttribute('value', fixedValue);
    await expect(display.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.reload();
    await page.getByRole('button', { name: '運転画面へ' }).click();
    await expect(page.locator('#journey-position-source')).toHaveText('一時停止');
    await expect(page.locator('.performance-progress')).toHaveAttribute('value', fixedValue);
    await page.getByRole('button', { name: '再生', exact: true }).click();
    await expect(display.locator('#journey-speed')).toHaveText(diagramSpeed);
    await expect(display.locator('#journey-position-source')).toHaveText('位置推定');
    await page.clock.setFixedTime(new Date(time + 100000));
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

    const [lon, lat] = profile.coordinateAt(run.tunnels[0].start + 20);
    position = { timestamp: time + 101000, coords: { longitude: lon, latitude: lat, accuracy: 8, speed: 8 } };
    await page.clock.setFixedTime(new Date(position.timestamp));
    await expect(page.locator('#performance-estimate')).toContainText('GPS復帰を確認中');
    const [nextLon, nextLat] = profile.coordinateAt(run.tunnels[0].start + 28);
    position = { timestamp: time + 102000, coords: { longitude: nextLon, latitude: nextLat, accuracy: 8, speed: 8 } };
    await page.clock.setFixedTime(new Date(position.timestamp));
    await expect(page.locator('#journey-speed')).toHaveText('28.8');
    await page.clock.setFixedTime(new Date(position.timestamp + 1100));
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(display.locator('#journey-speed')).toHaveText('28.8');
    await expect(display.locator('html')).toHaveAttribute('data-theme', 'dark');
  } finally { await ipad.close(); }
});

test('the operator sees estimated travel and a distant GPS fix needs corroboration before either map follows it', async ({ page, context }) => {
  const startS = run.tunnels[0].start - 400;
  const time = Math.round(run.epoch + run.tunnels[0].entryT * 1000);
  let position;
  async function measure(seconds, meters, speed, offRoute = false) {
    const timestamp = time + seconds * 1000;
    const [longitude, latitude] = profile.coordinateAt(startS + meters);
    await page.clock.setFixedTime(new Date(timestamp));
    position = { timestamp, coords: { longitude, latitude: offRoute ? 0 : latitude, speed, accuracy: 4 } };
  }
  await measure(0, 0, 9);
  await noTiles(page);
  await page.route('**/performance/phone-links**', route => route.fulfill({ json: route.request().method() === 'POST'
    ? { id: 'test', reader: 'reader', writer: 'writer', phoneOrigin: 'https://localhost:5174' } : { position } }));
  await page.goto('/performance/?train=' + run.train.id);
  await page.getByRole('button', { name: '運転画面へ' }).click();
  const estimate = page.locator('#performance-estimate');
  await expect(page.locator('#journey-speed')).toHaveText('32.4');
  await expect(estimate).toBeHidden();
  await page.clock.setFixedTime(new Date(time + 20000));
  const diagramSpeed = positionAlong(run, timeAtDistance(run, startS)).speed.toFixed(1);
  await expect(estimate).toHaveText('最終測位から20秒／推定で215 m進行');
  const ipad = await context.newPage();
  await ipad.setViewportSize({ width: 768, height: 1024 });
  await noTiles(ipad);
  await ipad.goto('/performance/view/');
  const viewer = ipad.frameLocator('#replica');
  await expect(viewer.locator('#journey-speed')).toHaveText(diagramSpeed);
  await expect(viewer.locator('.performance-controls, #performance-estimate')).toHaveCount(0);
  await measure(20, 465, 17); // A single point inside the tunnel while still approaching it.
  await expect(estimate).toContainText('GPS復帰を確認中');
  await expect(page.locator('#journey-position-source')).toHaveText('位置推定');
  await expect(viewer.locator('#journey-speed')).toHaveText(diagramSpeed);
  await expect(viewer.locator('html')).toHaveAttribute('data-theme', 'light');
  for (const width of [1440, 1024, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const inset = await estimate.evaluate(node => {
      const bar = node.closest('footer'), style = getComputedStyle(bar);
      const bounds = bar.getBoundingClientRect(), text = node.getBoundingClientRect();
      return [bounds.right - text.right - parseFloat(style.paddingRight), bounds.bottom - text.bottom - parseFloat(style.paddingBottom)];
    });
    expect(Math.abs(inset[0])).toBeLessThan(1);
    expect(Math.abs(inset[1])).toBeLessThan(1);
  }
  await measure(21, 189, 10);
  await expect(estimate).toBeHidden();
  await expect(viewer.locator('#journey-speed')).toHaveText('36.0');
  await measure(40, 1000, 14);
  await expect(estimate).toContainText('GPS復帰を確認中');
  await measure(41, 1014, 14, true);
  await expect(page.locator('#performance-status')).toHaveText('路線外');
  await expect(estimate).not.toContainText('GPS復帰を確認中');
  await measure(42, 1028, 14);
  await expect(estimate).toContainText('GPS復帰を確認中');
  await expect(page.locator('#journey-speed')).toHaveText(diagramSpeed);
  await measure(43, 1042, 14);
  await expect(estimate).toBeHidden();
  await expect(page.locator('#journey-position-source')).toHaveText('GPS');
  await expect(viewer.locator('#journey-speed')).toHaveText('50.4');
});

test('Ogaki to Motosu locals can be picked, matched by GPS and followed to their terminus on iPad', async ({ page, browser, baseURL }) => {
  const time = Date.parse('2026-11-20T06:25:00+09:00');
  let position;
  function stoppedAt(order, timestamp) {
    const station = railway.stations.find(station => station.order === order);
    return { timestamp, coords: { longitude: station.lon, latitude: station.lat, accuracy: 4, speed: 0 } };
  }
  await page.clock.setFixedTime(new Date(time));
  await noTiles(page);
  await page.route('**/performance/phone-links**', route => route.fulfill({ json: route.request().method() === 'POST'
    ? { id: 'test', reader: 'reader', writer: 'writer', phoneOrigin: 'https://localhost:5174' } : { position } }));
  await page.goto('/performance/');
  await page.getByRole('button', { name: /^往路/ }).click();
  await page.getByRole('button', { name: '運転画面へ' }).click();
  const picker = page.locator('#performance-train');
  await expect(picker.locator('option[value="3"]')).toContainText('本巣行き');
  await expect(picker.locator('option[value="1001"]')).toHaveCount(0);
  await expect(page.locator('#line-map [data-train="3"]')).toBeVisible();
  await page.clock.setFixedTime(new Date(time - 180000));
  await picker.selectOption('3');
  await expect(page.locator('#previous-spot .spot-destination')).toHaveText('大垣駅の発車時点へ');
  await expect(page.locator('#next-spot .spot-destination')).toHaveText('東大垣駅の到着時点へ');
  await page.clock.setFixedTime(new Date(time));
  await expect(page.locator('.cue-primary h2')).toHaveText('横屋駅まで');
  await picker.selectOption('');
  position = stoppedAt(2, time);
  await expect(picker).toHaveValue('3');
  await expect(page.locator('#journey-position-source')).toHaveText('GPS');
  const arrival = Date.parse('2026-11-20T06:48:00+09:00');
  position = stoppedAt(8, arrival - 240000);
  await page.clock.setFixedTime(new Date(position.timestamp));
  await expect(page.locator('#performance-estimate')).toContainText('GPS復帰を確認中');
  position = stoppedAt(8, arrival - 239000);
  await page.clock.setFixedTime(new Date(position.timestamp));
  await expect(page.locator('#next-spot .spot-destination')).toHaveText('終点・本巣駅の到着時点へ');
  await page.clock.setFixedTime(new Date(arrival));
  position = stoppedAt(9, arrival);
  await expect(page.locator('#performance-estimate')).toContainText('GPS復帰を確認中');
  position = stoppedAt(9, arrival + 1000);
  await page.clock.setFixedTime(new Date(position.timestamp));
  await expect(page.locator('.cue-primary h2')).toHaveText('本巣駅に停車');
  await expect(page.locator('#next-spot')).toBeDisabled();
  await expect(page.locator('#next-spot .spot-destination')).toHaveText('移動先なし');
  const ipad = await browser.newPage();
  try {
    await noTiles(ipad);
    await ipad.goto(baseURL + '/performance/view/');
    const arrivalTitle = ipad.frameLocator('#replica').locator('.cue-primary h2');
    await expect(arrivalTitle).toHaveText('本巣駅に停車');
    await expect(arrivalTitle).toBeVisible();
  } finally { await ipad.close(); }
});
