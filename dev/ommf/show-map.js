import '../../src/style.css';
import '../../src/que.css';
import '../../src/live.css';
import '../../src/experience.css';
import { createJourneyMap } from '../../src/journey-map.js';
import { createRailProfile } from '../../src/rail-elevation.js';
import { createCueCards } from '../../src/cue-cards.js';
import { createCueCountdown } from '../../src/countdown.js';
import { formatClock } from '../../src/video-overlay.js';
import { showPositionAt } from './show-timeline.js';

const headings = {
  station_arrival: '駅まで',
  station_departure: '駅 発車まで',
  tunnel_enter: '入口まで',
  tunnel_exit: '出口まで',
  terminal_arrival: '駅（終点）まで',
};

async function readData(name) {
  const response = await fetch('/data/' + name + '.json');
  if (!response.ok) throw new Error('地図のデータを読み込めませんでした。');
  return response.json();
}

export async function createShowMap(container, timeline, railway) {
  const [names, mapData] = await Promise.all([readData('stations'), readData('map-data')]);
  const stations = railway.stations.map(station => ({ ...station, ...names.stations.find(item => item.order === station.order) }));
  const profile = createRailProfile(railway);
  container.classList.add('experience');
  container.innerHTML = `<section class="journey-workspace map-panel" aria-label="樽見から本巣までの路線地図">
    <div id="map"></div><div id="line-map" aria-label="全線路線図"><a class="line-attribution" href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap</a></div>
    <aside class="cue-overlay" aria-label="次の合図"><div id="cue-list"></div></aside>
    <div class="journey-instruments"><p aria-label="推定速度"><strong id="journey-speed">0.0</strong><span>km/h</span></p><time id="journey-clock" aria-label="映像の再生時刻"></time></div>
    <div class="journey-legend" aria-label="地図の凡例"><span><i class="river"></i>河川</span><span><i class="bridge"></i>橋梁</span><span><i class="tunnel"></i>トンネル</span></div>
    <p id="journey-status" role="status"></p>
  </section>`;
  const panel = container.querySelector('.map-panel');
  const map = createJourneyMap({ profile, stations, river: mapData.front.river, onSelect() {} });
  map.setMode('normal');
  map.setOverview(false);
  const cards = createCueCards(panel.querySelector('#cue-list'));
  const countdown = createCueCountdown(panel);
  const speedLabel = panel.querySelector('#journey-speed'), clockLabel = panel.querySelector('#journey-clock');
  const message = panel.querySelector('#journey-status');
  const events = timeline.events.map(event => ({ ...event, id: event.featureId + ':' + event.type }));
  const start = events.find(event => event.type === 'station_departure');
  const end = events.find(event => event.type === 'terminal_arrival');
  // The line-map marker reuses the ordinary app's route and tooltip format.
  const run = {
    train: { id: 'ommf', direction: 'back', stops: [{ departure: formatClock(start?.at ?? 0) }, { arrival: formatClock(end?.at ?? timeline.duration) }] },
    stops: [{ name: '樽見' }],
  };
  let lastUpdate = -Infinity, lastTime = -Infinity;
  function reset() {
    map.setPrediction(null);
    map.reset();
    countdown.update(null);
    lastUpdate = lastTime = -Infinity;
  }
  function render(t, { status = 'playing' } = {}) {
    if (t < lastTime) reset();
    lastTime = t;
    const position = showPositionAt(timeline, t);
    const [longitude, latitude] = profile.coordinateAt(position.s);
    Object.assign(position, { longitude, latitude });
    const nextIndex = events.findIndex(event => event.at > t);
    const pending = nextIndex < 0 ? [] : events.slice(nextIndex);
    const lastEvent = nextIndex < 0 ? events.at(-1) : events[nextIndex - 1];
    const inTunnel = lastEvent?.type === 'tunnel_enter';
    const nextStation = pending.find(event => event.type === 'terminal_arrival' || event.type === 'station_arrival');
    const prediction = { direction: 'back', position, next: { station: nextStation } };
    map.setPrediction(prediction);
    map.setDark(inTunnel);
    const theme = inTunnel ? 'dark' : 'light';
    if (document.documentElement.dataset.theme !== theme) document.documentElement.dataset.theme = theme;
    const now = performance.now();
    if (now - lastUpdate >= 80) {
      map.update(prediction, [{ run, longitude, latitude }]);
      const seen = new Set(), upcoming = [];
      for (const event of pending) {
        if (seen.has(event.featureId)) continue;
        seen.add(event.featureId);
        upcoming.push({ ...event, etaSeconds: event.at - t });
        if (upcoming.length === 3) break;
      }
      cards(upcoming, { title: event => event.name + headings[event.type] });
      const speed = (status === 'playing' ? position.speedKmh : 0).toFixed(1);
      if (speedLabel.textContent !== speed) speedLabel.textContent = speed;
      const clock = formatClock(t);
      if (clockLabel.textContent !== clock) clockLabel.textContent = clock;
      const text = status === 'emergency' ? '緊急停止中' : '';
      if (message.textContent !== text) message.textContent = text;
      lastUpdate = now;
    }
    const portal = pending[0];
    if (portal && (portal.type === 'tunnel_enter' || portal.type === 'tunnel_exit') && status !== 'emergency') {
      const entrance = portal.type === 'tunnel_enter';
      countdown.update({ key: portal.id, type: 'tunnel', name: portal.name, target: entrance ? 'entrance' : 'exit',
        portalLabel: entrance ? '入口' : '出口', etaSeconds: portal.at - t });
    } else countdown.update(null);
    container.classList.toggle('countdown-mode', panel.classList.contains('countdown-active'));
  }
  return { render, reset };
}
