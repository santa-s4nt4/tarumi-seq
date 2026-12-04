import { expect, test as base } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createServer } from 'vite';
import { openExhibit } from '../../scripts/ommf-capture.mjs';
import { ommfMirror } from '../../scripts/ommf-mirror.mjs';

// Every source repaint gets an eight-bit number. Reading it back from decoded
// video distinguishes new motion from an encoder repeating its last picture.
async function markSource(page, color) {
  return page.evaluate(color => {
    let marker = document.getElementById('motion-test');
    if (!marker) {
      marker = document.createElement('canvas');
      marker.id = 'motion-test';
      marker.width = 8; marker.height = 2;
      Object.assign(marker.style, {
        position: 'fixed', left: '30%', top: '45%', width: '40%', height: '10%', zIndex: '2147483647',
        pointerEvents: 'none', imageRendering: 'pixelated',
      });
      document.body.append(marker);
      const context = marker.getContext('2d');
      let sequence = 0;
      function paint() {
        sequence++;
        context.fillStyle = marker.dataset.color;
        context.fillRect(0, 0, 8, 1);
        for (let bit = 0; bit < 8; bit++) {
          context.fillStyle = (sequence >> bit) & 1 ? '#fff' : '#000';
          context.fillRect(bit, 1, 1, 1);
        }
        requestAnimationFrame(paint);
      }
      requestAnimationFrame(paint);
    }
    marker.dataset.color = color;
    return innerWidth / innerHeight;
  }, color);
}

async function receivedColor(viewer) {
  return viewer.locator('#screen').evaluate(video => {
    if (video.hidden || video.readyState < 2) return 'waiting';
    const context = document.createElement('canvas').getContext('2d');
    context.drawImage(video, video.videoWidth / 2, video.videoHeight * 0.48, 1, 1, 0, 0, 1, 1);
    const [r, , b] = context.getImageData(0, 0, 1, 1).data;
    if (r - b > 150) return 'red';
    if (b - r > 150) return 'blue';
    return 'other';
  });
}

async function measurePlayback(viewer, sourceAspect) {
  return viewer.locator('#screen').evaluate((video, aspect) => new Promise(resolve => {
    const width = Math.min(video.videoWidth, video.videoHeight * aspect);
    const height = Math.min(video.videoHeight, video.videoWidth / aspect);
    const sample = document.createElement('canvas');
    sample.width = 80; sample.height = 1;
    const context = sample.getContext('2d', { willReadFrequently: true });
    const start = performance.now(), startBytes = window.exhibitBytes;
    let previousId, firstPresented, lastPresented, changed = 0, callback;
    function read(now, metadata) {
      firstPresented ??= metadata.presentedFrames;
      lastPresented = metadata.presentedFrames;
      context.drawImage(video, video.videoWidth / 2 - 0.2 * width, video.videoHeight / 2 + 0.025 * height,
        0.4 * width, 1, 0, 0, 80, 1);
      const pixels = context.getImageData(0, 0, 80, 1).data;
      let id = 0;
      for (let bit = 0; bit < 8; bit++) {
        if (pixels[(bit * 10 + 5) * 4] > 128) id |= 1 << bit;
      }
      if (id !== previousId) changed++;
      previousId = id;
      callback = video.requestVideoFrameCallback(read);
    }
    callback = video.requestVideoFrameCallback(read);
    setTimeout(() => {
      video.cancelVideoFrameCallback(callback);
      const seconds = (performance.now() - start) / 1000;
      resolve({
        size: [video.videoWidth, video.videoHeight],
        mime: window.exhibitMime,
        presentedFps: (lastPresented - firstPresented + 1) / seconds,
        changedFps: changed / seconds,
        megabitsPerSecond: (window.exhibitBytes - startBytes) * 8 / (seconds * 1e6),
      });
    }, 5000);
  }), sourceAspect);
}

const test = base.extend({
  exhibition: async ({ browser, page: host }, use, testInfo) => {
    let capture, encodedStreams = 0;
    const server = await createServer({
      configFile: false, envDir: false, logLevel: 'error', cacheDir: testInfo.outputPath('vite-cache'),
      server: { host: '0.0.0.0', port: 0, strictPort: true, hmr: false, watch: null },
      plugins: [ommfMirror({ port: 0, openExhibit: async options => {
        capture = await openExhibit({
          ...options, port: Number(new URL(options.origin).port), headless: true,
          onInit(...args) { encodedStreams++; options.onInit(...args); },
        });
        await capture.page.context().route('https://**/*', route => route.abort());
        return capture;
      } })],
    });
    const viewers = [];
    try {
      await server.listen();
      const origin = 'http://127.0.0.1:' + server.httpServer.address().port;
      await host.addInitScript(() => {
        navigator.mediaDevices.getDisplayMedia = () => { throw new Error('Unexpected browser sharing prompt'); };
      });
      await host.goto(origin + '/ommf/mirror/');
      const link = host.locator('#address a');
      const url = await link.count() ? await link.getAttribute('href') : origin + '/ommf/view/';
      expect(new URL(url).port).toBe(new URL(origin).port);
      async function join(offset = 0, viewport = { width: 1024, height: 768 }) {
        const page = await browser.newPage({ viewport, hasTouch: true, isMobile: true, reducedMotion: 'reduce' });
        viewers.push(page);
        await page.route('https://**/*', route => route.abort());
        await page.addInitScript(offset => {
          const now = Date.now;
          Date.now = () => now() + offset;
          const epoch = performance.timeOrigin;
          window.exhibitMeasuredEpoch = epoch;
          Object.defineProperty(performance, 'timeOrigin', { get: () => epoch + offset });
          window.exhibitBytes = 0;
          window.WebSocket = class extends WebSocket {
            constructor(...args) {
              super(...args);
              if (this.url.endsWith('/ommf/subscribe')) this.addEventListener('message', ({ data }) => {
                if (typeof data === 'string' && data.startsWith('{')) {
                  const message = JSON.parse(data);
                  if (message.type === 'stream') window.exhibitMime = message.mime;
                } else window.exhibitBytes += data.size ?? data.byteLength ?? 0;
              });
            }
          };
        }, offset);
        await page.goto(url);
        await expect(page.getByRole('button', { name: '展示を開始' })).toHaveCount(0);
        return page;
      }
      async function start() {
        await host.getByRole('button', { name: '展示を開始' }).click();
        await expect(host.getByRole('status')).toContainText('展示中', { timeout: 12000 });
        await capture.page.emulateMedia({ reducedMotion: 'reduce' });
      }
      await use({ host, origin, join, start, viewers, get source() { return capture.page; }, get encodedStreams() { return encodedStreams; } });
    } finally {
      await Promise.all(viewers.map(page => page.close()));
      await host.close();
      await capture?.close();
      await server.close();
    }
  },
});

const replica = page => page.frameLocator('#replica');
async function openMenu(source) {
  const center = await source.evaluate(() => innerWidth / 2);
  await source.mouse.move(center, 30);
  await source.locator('#journey-menu').click();
}

// Train 23 takes 90 seconds between the first two stops: 10% of this timeline.
async function readRunningTime(target) {
  return target.locator('.station-progress').evaluate(bar => ({
    time: parseFloat(bar.style.width) * 9000,
    sampledAt: (window.exhibitMeasuredEpoch ?? performance.timeOrigin) + performance.now(),
  }));
}

test('native top, LIVE and CUSTOM follow the exhibit across four read-only screens with different clocks', async ({ exhibition }) => {
  test.setTimeout(75000);
  const { viewers, host, origin } = exhibition;
  const first = await exhibition.join(120000);
  await expect(first.getByRole('status')).toHaveText('PCで展示が始まるのを待っています。');
  await exhibition.start();
  const source = exhibition.source;
  await expect(replica(first).locator('#mode-menu')).toBeVisible();
  await source.goto(origin + '/?debug=weekday&time=15:43:12');
  await expect(source.locator('#loading')).toBeHidden();
  await source.locator('#menu-trains [data-train="23"]').click();
  await expect(replica(first).locator('#menu-trains [data-train="23"]')).toHaveAttribute('aria-selected', 'true');
  await source.locator('#mode-live .mode-confirm').click();
  await Promise.all([exhibition.join(-600000), exhibition.join(86400000), exhibition.join(0, { width: 768, height: 1024 })]);
  await expect(host.getByRole('status')).toContainText('閲覧端末 4 台');
  await Promise.all(viewers.map(async viewer => {
    await expect(replica(viewer).locator('body')).toHaveClass(/live-experience/);
    await expect(replica(viewer).locator('#journey-clock')).toBeVisible();
    await expect(replica(viewer).locator('#journey-clock')).toHaveText(/^15:43:/);
    const frame = viewer.locator('#replica');
    await expect(frame).toHaveAttribute('inert', '');
    expect(await frame.boundingBox()).toEqual({ x: 0, y: 0, ...viewer.viewportSize() });
    expect(await frame.evaluate(el => el.contentWindow.innerWidth)).toBe(viewer.viewportSize().width);
    await expect(viewer.locator('#screen')).toBeHidden();
  }));
  await source.locator('[data-view="bird"]').click();
  await Promise.all(viewers.map(viewer => expect(replica(viewer).locator('[data-view="bird"]')).toHaveAttribute('aria-pressed', 'true')));

  await openMenu(source);
  await source.locator('#tab-custom').click();
  await source.getByRole('radio', { name: '樽見行き', exact: true }).check();
  await source.locator('#custom-service [data-train="23"]').click();
  await Promise.all(viewers.map(async viewer => {
    await expect(replica(viewer).locator('#tab-custom')).toHaveAttribute('aria-selected', 'true');
    await expect(replica(viewer).locator('#custom-service [data-train="23"]')).toHaveAttribute('aria-selected', 'true');
  }));
  await source.locator('#mode-custom .mode-confirm').click();
  await Promise.all(viewers.map(viewer => expect(replica(viewer).locator('#journey-clock')).toHaveText('15:43:00')));
  const clocks = [source, ...viewers.map(replica)].map(target => target.locator('#journey-clock'));
  await Promise.all(clocks.map(clock => clock.evaluate(el => {
    const observer = new MutationObserver(() => {
      if (el.textContent === '15:44:30') {
        el.dataset.reachedAt = (window.exhibitMeasuredEpoch ?? performance.timeOrigin) + performance.now();
        observer.disconnect();
      }
    });
    observer.observe(el, { characterData: true, subtree: true, childList: true });
  })));
  await source.locator('#custom-next').click();
  await Promise.all(viewers.map(viewer => expect(replica(viewer).locator('#journey-clock')).toHaveText('15:44:30')));
  const [pcTime, ...viewerTimes] = await Promise.all(clocks.map(clock => clock.evaluate(el => Number(el.dataset.reachedAt))));
  const seekLag = viewerTimes.map(t => Math.round(t - pcTime));
  console.info('CUSTOM native seek propagation (ms) on four viewers', seekLag);
  expect(Math.max(...seekLag)).toBeLessThan(500);
  await source.locator('.range-out').press('ArrowLeft');
  await Promise.all(viewers.map(viewer => expect(replica(viewer).locator('#section-name')).toHaveText('本巣 → 水鳥')));
  await source.locator('#custom-prev').click();
  await source.locator('#custom-play').click();
  await first.reload();
  await Promise.all(viewers.map(viewer => expect(replica(viewer).locator('#custom-play')).toHaveAttribute('aria-pressed', 'true')));
  await expect(source.locator('#journey-clock')).not.toHaveText('15:43:00');
  const drifts = [];
  for (let sample = 0; sample < 12; sample++) {
    const [pc, ...ipads] = await Promise.all([source, ...viewers.map(replica)].map(readRunningTime));
    drifts.push(...ipads.map(ipad => Math.abs((pc.time - ipad.time) - (pc.sampledAt - ipad.sampledAt))));
    await source.waitForTimeout(80);
  }
  drifts.sort((a, b) => a - b);
  console.info('CUSTOM native timing difference (ms), median and 95th percentile', drifts[24], drifts[45]);
  expect(drifts[45]).toBeLessThan(350);
  await source.locator('#custom-play').click();
  const pausedAt = await source.locator('#journey-clock').textContent();
  await Promise.all(viewers.map(async viewer => {
    await expect(replica(viewer).locator('#custom-play')).toHaveAttribute('aria-pressed', 'false');
    await expect(replica(viewer).locator('#journey-clock')).toHaveText(pausedAt);
    expect(await viewer.evaluate(() => window.exhibitBytes)).toBe(0);
  }));
  expect(exhibition.encodedStreams).toBe(0);
  await host.getByRole('button', { name: '展示を終了' }).click();
  await Promise.all(viewers.map(async viewer => {
    await expect(viewer.locator('#replica')).toHaveCount(0);
    await expect(viewer.getByRole('status')).toHaveText('PCで展示が始まるのを待っています。');
  }));
  await exhibition.start();
  await Promise.all(viewers.map(viewer => expect(replica(viewer).locator('#mode-menu')).toBeVisible()));
  expect(exhibition.encodedStreams).toBe(0);
});

test('VIDEO alone switches four viewers to the moving 1080p stream and back to native drawing', async ({ exhibition }) => {
  test.setTimeout(75000);
  const { viewers, host } = exhibition;
  const first = await exhibition.join();
  await exhibition.start();
  const source = exhibition.source;
  // Exercise a playing iframe and the app's ordinary cue overlay even when
  // YouTube is unavailable. Generate the clip in memory on this test run.
  const clip = execFileSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30',
    '-t', '3', '-c:v', 'libx264', '-preset', 'ultrafast',
    '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1',
  ], { maxBuffer: 4 * 1024 * 1024 });
  await source.route('**/__test-carriage.mp4', route => route.fulfill({ contentType: 'video/mp4', body: clip }));
  function installPlayer() {
    window.YT = { Player: function (element, options) {
      const frame = document.createElement('iframe');
      frame.srcdoc = '<body style="margin:0"><video muted autoplay loop playsinline style="width:100%;height:100%" src="/__test-carriage.mp4"></video>';
      frame.onload = () => options.events.onReady();
      const video = () => frame.contentDocument.querySelector('video');
      Object.assign(this, {
        getCurrentTime: () => video().currentTime, getDuration: () => video().duration || 3,
        getPlaybackRate: () => 1, getPlayerState: () => video().paused ? 2 : 1,
        playVideo: () => video().play(), pauseVideo: () => video().pause(), destroy: () => frame.remove(),
      });
      element.replaceWith(frame);
    } };
    window.onYouTubeIframeAPIReady();
  }
  await source.route('https://www.youtube.com/iframe_api', route => route.fulfill({
    contentType: 'text/javascript', body: '(' + installPlayer.toString() + ')()',
  }));
  await expect(source.locator('#loading')).toBeHidden();
  await source.locator('#tab-video').click();
  await expect(replica(first).locator('#tab-video')).toHaveAttribute('aria-selected', 'true');
  expect(exhibition.encodedStreams).toBe(0);
  await source.locator('#mode-video .mode-confirm').click();
  await expect(source.locator('body')).toHaveClass(/video-experience/);
  await expect.poll(() => source.frameLocator('.video-stage iframe').locator('video').evaluate(el => el.currentTime)).toBeGreaterThan(0);
  const sourceAspect = await markSource(source, 'red');
  const colors = () => Promise.all(viewers.map(receivedColor));
  await expect.poll(colors, { timeout: 12000 }).toEqual(['red']);
  await expect(first.locator('#replica')).toBeHidden();
  await Promise.all([exhibition.join(), exhibition.join(), exhibition.join()]);
  await expect(host.getByRole('status')).toContainText('閲覧端末 4 台');
  for (const late of viewers.filter(page => page !== first)) await expect(late.locator('#replica')).toHaveCount(0);
  await expect.poll(colors, { timeout: 10000 }).toEqual(Array(4).fill('red'));
  const playback = await Promise.all(viewers.map(viewer => measurePlayback(viewer, sourceAspect)));
  console.info('VIDEO distinct source frames per second on four viewers', playback.map(sample => sample.changedFps.toFixed(1)));
  for (const sample of playback) {
    expect(sample.size).toEqual([1920, 1080]);
    expect(sample.mime).toMatch(/^video\/mp4; codecs="avc1\.[0-9a-f]{6}"$/i);
    expect(sample.presentedFps).toBeGreaterThan(24);
    expect(sample.changedFps).toBeGreaterThan(24);
    expect(sample.megabitsPerSecond).toBeGreaterThan(0);
  }
  await markSource(source, 'blue');
  await first.reload();
  await expect.poll(colors, { timeout: 10000 }).toEqual(Array(4).fill('blue'));
  expect(exhibition.encodedStreams).toBe(1);

  await openMenu(source);
  await source.locator('#tab-custom').click();
  await source.locator('#mode-custom .mode-confirm').click();
  await Promise.all(viewers.map(async viewer => {
    await expect(replica(viewer).locator('#custom-seek')).toBeVisible();
    await expect(replica(viewer).locator('#motion-test')).toHaveCount(0);
    await expect(viewer.locator('#screen')).toBeHidden();
    expect(await viewer.locator('#screen').evaluate(video => video.getAttribute('src'))).toBeNull();
  }));
  const bytes = () => Promise.all(viewers.map(viewer => viewer.evaluate(() => window.exhibitBytes)));
  const counts = await bytes();
  await source.waitForTimeout(650);
  expect(await bytes()).toEqual(counts);

  await Promise.all(viewers.splice(0).map(viewer => viewer.close()));
  await expect(host.getByRole('status')).toContainText('閲覧端末 0 台');
  await exhibition.join();
  await expect(replica(viewers[0]).locator('#custom-seek')).toBeVisible();
  expect(exhibition.encodedStreams).toBe(1);
  await source.close();
  await expect(viewers[0].getByRole('status')).toHaveText('PCで展示が始まるのを待っています。');
});
