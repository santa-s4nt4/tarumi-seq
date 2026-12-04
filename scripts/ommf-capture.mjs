import { startExhibitVideo } from './ommf-video.mjs';

const exhibitHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
const exhibitPath = /^\/(?:index\.html|(?:live|custom|video)(?:\/(?:index\.html)?)?)?$/;

export async function openExhibit({ origin, port = 5173, onState, onInit, onSegment, onClose, signal, headless = false }) {
  const target = new URL(origin);
  if (target.origin !== origin || target.protocol !== 'http:' || target.port !== String(port) || !exhibitHosts.has(target.hostname)) {
    throw new Error('展示画面はローカルの開発サーバーで開いてください。');
  }
  function isExhibit(url) {
    if (!URL.canParse(url)) return false;
    const location = new URL(url);
    return location.origin === origin && exhibitPath.test(location.pathname)
      && !new URLSearchParams(location.hash.slice(1)).has('gps-send');
  }

  signal?.throwIfAborted();
  const { chromium } = await import('playwright-core');
  signal?.throwIfAborted();
  let context;
  try {
    context = await chromium.launchPersistentContext('', {
      channel: 'chrome', headless, viewport: null, timeout: 15000,
      // An empty profile belongs solely to this exhibit. Chrome creates just
      // the app window and Playwright communicates over its private pipe.
      ignoreDefaultArgs: ['--enable-automation', 'about:blank'],
      args: ['--app=' + origin + '/ommf/window/', '--window-size=1280,800', '--force-device-scale-factor=2'],
    });
  } catch (cause) {
    throw new Error('展示用ウィンドウを起動できません。PCにGoogle Chromeがインストールされていることを確認してください。', { cause });
  }

  let closing, encoder, watching = false;
  let encoderExit = Promise.resolve();
  function stopEncoder() {
    if (encoder) encoderExit = encoder.close();
    encoder = undefined;
    return encoderExit;
  }
  const abort = () => { void close(); };
  function close(error) {
    if (!closing) {
      watching = false;
      signal?.removeEventListener('abort', abort);
      closing = Promise.all([context.close().catch(() => {}), stopEncoder()]);
      onClose(error);
    }
    return closing;
  }

  try {
    signal?.addEventListener('abort', abort, { once: true });
    signal?.throwIfAborted();
    const page = context.pages()[0];
    page.once('close', abort);
    page.once('crash', () => close(new Error('展示用ウィンドウが終了しました。')));
    // Install the state bridge before the app starts, including on a reload.
    // Only this isolated window can publish; a YouTube child frame never can.
    await page.exposeBinding('__ommfPublishState', ({ frame }, state, at) => {
      if (!closing && frame === page.mainFrame() && isExhibit(frame.url())) onState(state, at);
    });
    await page.addInitScript(allowedOrigin => {
      if (window !== window.top || location.origin !== allowedOrigin) return;
      window.__ommfSync = {
        role: 'host',
        // Use the same system clock as the relay's ping replies, including after sleep.
        publish(state) { return window.__ommfPublishState(state, Date.now()); },
      };
    }, origin);
    await page.goto(target.href, { waitUntil: 'commit', timeout: 12000 });
    const session = await context.newCDPSession(page);
    await session.send('Page.enable');
    const { frameTree } = await session.send('Page.getFrameTree');
    session.on('Page.frameStartedNavigating', ({ frameId, url }) => {
      if (frameId === frameTree.frame.id && !isExhibit(url)) abort();
    });
    page.on('framenavigated', frame => {
      if (frame === page.mainFrame() && !isExhibit(frame.url())) abort();
    });

    let latest, lastImage;
    function getFrame() {
      if (!watching || !isExhibit(page.url()) || !/^\/video(?:\/|$)/.test(new URL(page.url()).pathname)) return;
      if (latest) {
        lastImage = Buffer.from(latest, 'base64');
        latest = undefined;
      }
      return lastImage;
    }
    session.on('Page.screencastFrame', ({ data, sessionId }) => {
      if (closing) return;
      if (encoder) latest = data;
      // Release Chrome immediately. The encoder samples only the latest frame
      // on its own clock, even when a previous FFmpeg write is draining.
      void session.send('Page.screencastFrameAck', { sessionId }).catch(close);
    });

    // Each new audience needs its own initialization segment and media
    // timeline, including a rejoin while the previous capture is stopping.
    let recording = false, generation = 0, transition = Promise.resolve();
    function setWatching(value) {
      if (closing || watching === value) return;
      watching = value;
      const version = ++generation;
      const previous = stopEncoder();
      latest = lastImage = undefined;
      transition = transition.then(async () => {
        await previous;
        if (closing) return;
        if (recording) {
          await session.send('Page.stopScreencast');
          recording = false;
        }
        if (version === generation && watching && !closing) {
          encoder = startExhibitVideo({ getFrame, onInit, onSegment, onError: close });
          await session.send('Page.startScreencast', { format: 'jpeg', quality: 95, maxWidth: 1920, maxHeight: 1080 });
          recording = true;
        }
      }).catch(close);
    }
    return { page, setWatching, close };
  } catch (error) {
    await close(error);
    throw error;
  }
}
