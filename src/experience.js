import './style.css';
import './que.css';
import './live.css';
import { createModeMenu } from './mode-menu.js';
import { createJourneyMap } from './journey-map.js';
import { createStationTimeline } from './station-timeline.js';
import { createCueCountdown } from './countdown.js';
import { CueQueue } from './cues.js';
import { createCueCards } from './cue-cards.js';
import { createRailProfile } from './rail-elevation.js';
import { LiveTimetable } from './live-timetable.js';
import { LivePrediction } from './live-prediction.js';
import { activeServices, customPlan, nearestRun, serviceLabel, servesPerformanceRoute } from './journey.js';
import { positionAlong, scheduledEventsAt, serviceTime } from './simulation.js';
import { japanDate, serviceDayEpoch, serviceDayAt } from './timetable-reference.js';
import { mapDuration, timelineDuration } from './menu-motion.js';
import { debugClock } from './debug-clock.js';
import { createVideoMode } from './video-mode.js';
import './experience.css';

const base = import.meta.env.BASE_URL, url = new URL(location.href);
let route = url.pathname.slice(base.length).replace(/index\.html$/, '').split('/')[0] || 'home';
let isCustom = route === 'custom', isVideo = route === 'video';
const isPerformance = import.meta.env.DEV && route === 'performance';
let player, outputMessage = '';
let clock = debugClock(url.searchParams), exhibit, performanceHost, performanceRun, PerformanceRun, performanceGpsLimits;
if (import.meta.env.DEV) {
  let bridge = window.__ommfSync;
  if (!bridge && window.parent !== window) {
    try { bridge = window.parent.__ommfReplica; } catch { /* Cross-origin embeds run independently. */ }
    // An iPad left open across this upgrade can reconnect with the old outer
    // page. Load the new display shell when its same-origin map comes back.
    if (isPerformance && bridge?.role === 'viewer' && !('suspended' in bridge) &&
        window.parent.location.pathname.replace(/\/$/, '') === '/performance/view') window.parent.location.reload();
  }
  if (isPerformance) ({ PerformanceRun, PERFORMANCE_GPS_LIMITS: performanceGpsLimits } = await import('../dev/ommf/performance-run.js'));
  if (isPerformance && !bridge) {
    const { createPerformanceHost } = await import('../dev/ommf/performance-host.js');
    bridge = performanceHost = createPerformanceHost(message => {
      outputMessage = message;
      player?.setOutput(message);
    });
  }
  if (bridge) {
    const { createJourneySync } = await import('../dev/ommf/journey-sync.js');
    exhibit = createJourneySync(bridge, clock); clock = exhibit.clock;
  }
}
const replica = import.meta.env.DEV && exhibit?.viewer;
document.title = `${route === 'home' ? '' : route.toUpperCase() + ' | '}樽見OTO鉄道`;
document.body.className = `experience ${route}-experience`;
if (isPerformance && replica) document.body.classList.add('performance-viewer');
document.documentElement.dataset.theme = 'light';
// The loading logo from index.html stays in place, so its drawing is not restarted.
document.body.insertAdjacentHTML('afterbegin', `<main class="journey-workspace"><section class="map-panel" aria-label="樽見鉄道の路線地図">
  <div id="map"></div><div id="line-map" aria-label="全線路線図"><a class="line-attribution" href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap</a></div>
  <button id="journey-menu" aria-haspopup="dialog"></button>
  <div class="journey-views" role="group" aria-label="地図の視点" hidden>
    <button data-view="auto" aria-pressed="false">自動</button><button data-view="normal" aria-pressed="true">斜俯瞰</button><button data-view="bird" aria-pressed="false">鳥瞰</button>
  </div>
  <div id="journey-video" aria-label="車窓映像" hidden></div><div id="journey-reveal" aria-hidden="true"></div>
  <aside class="cue-overlay" aria-label="次の合図" hidden><div id="cue-list"></div></aside>
  <div class="journey-instruments" hidden><p aria-label="${isPerformance ? '列車の速度' : 'ダイヤからの推定速度'}"><strong id="journey-speed">0.0</strong><span>km/h</span>${isPerformance ? '<small id="journey-position-source"></small>' : ''}</p><time id="journey-clock" aria-label="${isCustom ? '再生時刻' : '現在時刻'}"></time></div>
  <div class="journey-legend" aria-label="地図の凡例"><span><i class="river"></i>河川</span><span><i class="bridge"></i>橋梁</span><span><i class="tunnel"></i>トンネル</span></div>
  <p id="journey-status" role="status"></p>
  </section></main>
  <div id="timeline-slot" hidden></div>
`);
const $ = id => document.getElementById(id), panel = document.querySelector('.map-panel');
const cueOverlay = panel.querySelector('.cue-overlay');
const legend = panel.querySelector('.journey-legend');
const phoneLayout = matchMedia('(max-width:760px), (pointer:coarse) and (max-width:1024px)');
let cueStation;
function fitCues() {
  if (!phoneLayout.matches || cueOverlay.hidden) return;
  const width = cueOverlay.offsetWidth, height = cueOverlay.offsetHeight;
  if (!width || !height) return;
  const marker = panel.querySelector('#line-map:not([hidden]) .is-followed, #map .current-marker:not([hidden])');
  const clearance = (marker?.offsetWidth || 52) / 2 + 6;
  const station = cueStation && panel.querySelector(`#map [data-station="${cueStation}"]`);
  const stationWidth = station ? station.offsetWidth - station.querySelector('.station-tick').offsetWidth / 2 : 0;
  const right = cueOverlay.offsetLeft + width, top = cueOverlay.offsetTop;
  // With the top-right corner fixed, either axis can clear the centred train.
  const horizontal = (right - panel.clientWidth / 2 - Math.max(clearance, stationWidth + 6)) / width;
  const vertical = (panel.clientHeight / 2 - clearance - top) / height;
  const clearTrain = top >= panel.clientHeight / 2 + clearance ? 1 : Math.max(horizontal, vertical);
  const bottom = legend.offsetHeight ? legend.offsetTop - 6 : panel.clientHeight;
  cueOverlay.style.setProperty('--cue-scale', Math.max(0, Math.min(1, clearTrain, (bottom - top) / height)));
}
const cueSizer = new ResizeObserver(fitCues);
for (const node of [panel, cueOverlay, $('line-map')]) cueSizer.observe(node);
phoneLayout.addEventListener('change', fitCues);
$('reload-data').onclick = () => location.reload();
// The timeline lies over the map, so the overlays along the bottom ride above it.
new ResizeObserver(([entry]) => document.body.style.setProperty('--timeline-height', `${entry.contentRect.height}px`)).observe($('timeline-slot'));
// The menu label slides up out of view while nothing is being operated and
// comes back down on any input. Input over the VIDEO player never reaches this
// page, so there the pointer entering the player, the player changing state
// and a strip where the hidden label was bring it back.
let labelTimer;
function showLabel() {
  if (replica) return;
  document.body.classList.remove('label-idle'); clearTimeout(labelTimer);
  labelTimer = setTimeout(() => document.body.classList.add('label-idle'), 3000);
}
for (const type of ['pointerdown', 'pointermove', 'pointerover', 'keydown', 'wheel']) window.addEventListener(type, showLabel, { passive: true });
$('journey-menu').addEventListener('focus', showLabel);
showLabel();
const countdown = createCueCountdown(panel);
const queue = new CueQueue();
let profile, map, fleet, timetable, railway, stations, selected, plan, timeline, menu, phone, gps, video;
let performanceDirection = '', latestPhonePosition, tentativeTrain, lastSavedAt = -Infinity, lastControlsAt = -Infinity;
let time = 0, playing = false, resumeAfterMenu = false, view = 'normal', lastFrame, lastMap = -Infinity;
let holdTerminal = false, menuHasTrain = false, menuTransitionDuration = 0;
let selection, returnTimer, timelineMotion = 0, timelineAnimations = [], seekRevision = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden && isCustom && !replica) {
    playing = false; resumeAfterMenu = false; lastFrame = undefined;
    // A minimized exhibit may receive no more animation frames to publish its pause.
    if (import.meta.env.DEV && exhibit) exhibit.sample(performance.now(), true);
  }
});
const text = (element, value) => { if (element.textContent !== value) element.textContent = value; };
function tunnelTarget(target) {
  if (isCustom) return target === 'exit' ? '出口' : '入口';
  return target === 'exit' ? '終了' : '開始';
}
const renderCueCards = createCueCards($('cue-list'));
const renderCards = events => renderCueCards(events, {
  title: event => event.stopped ? event.name + '駅に停車'
    : `${event.name}${event.type === 'station' ? '駅' : tunnelTarget(event.target)}まで`,
  note: event => event.stopped ? '' : event.arrived ? '停車中' : !isCustom && selected?.delay ? `${Math.round(Math.abs(selected.delay))}秒${selected.delay < 0 ? '早め' : '遅れ'}` : '',
});
function navigate(route, params) {
  const target = new URL(base + route + '/', location.origin);
  for (const [key, value] of Object.entries(params)) target.searchParams.set(key, value);
  for (const key of ['debug', 'time']) if (url.searchParams.has(key)) target.searchParams.set(key, url.searchParams.get(key));
  configureRoute(target);
  history.pushState(null, '', target);
  menu.close();
}

async function slideTimeline(show, immediate = false) {
  const slot = $('timeline-slot'), footer = $('custom-timeline');
  const token = ++timelineMotion, from = slot.hidden ? 0 : slot.getBoundingClientRect().height;
  for (const animation of timelineAnimations) animation.cancel();
  timelineAnimations = [];
  document.body.classList.remove('timeline-moving');
  if (!footer || !plan) { slot.hidden = true; return; }
  const duration = immediate ? 0 : timelineDuration();
  if (!duration || (!show && !from)) {
    slot.hidden = !show; slot.style.height = ''; footer.style.transform = ''; slot.dataset.state = show ? 'visible' : 'hidden'; return;
  }
  slot.hidden = false; slot.dataset.state = show ? 'entering' : 'leaving';
  document.body.classList.add('timeline-moving');
  slot.style.height = `${from}px`;
  const height = footer.offsetHeight;
  const options = { duration, easing: 'cubic-bezier(.4,0,.2,1)', fill: 'forwards' };
  timelineAnimations = [slot.animate([{ height: `${from}px` }, { height: `${show ? height : 0}px` }], options)];
  await Promise.all(timelineAnimations.map(animation => animation.finished.catch(() => {})));
  if (token !== timelineMotion) return;
  slot.hidden = !show; slot.style.height = ''; footer.style.transform = '';
  slot.dataset.state = show ? 'visible' : 'hidden';
  for (const animation of timelineAnimations) animation.cancel();
  timelineAnimations = [];
  document.body.classList.remove('timeline-moving');
}

function configureRoute(target) {
  clearTimeout(returnTimer); resumeAfterMenu = playing = false;
  ++timelineMotion; for (const animation of timelineAnimations) animation.cancel(); timelineAnimations = [];
  timeline?.destroy(); timeline = plan = selected = null;
  video?.destroy(); video = null;
  $('timeline-slot').replaceChildren(); $('timeline-slot').hidden = true; $('timeline-slot').style.height = '';
  $('timeline-slot').dataset.state = 'hidden';
  route = target.pathname.slice(base.length).replace(/index\.html$/, '').split('/')[0] || 'home'; isCustom = route === 'custom'; isVideo = route === 'video';
  document.title = `${route === 'home' ? '' : route.toUpperCase() + ' | '}樽見OTO鉄道`;
  document.body.classList.remove('home-experience', 'live-experience', 'custom-experience', 'video-experience', 'menu-returning', 'timeline-moving');
  document.body.classList.add(`${route}-experience`);
  $('journey-clock').setAttribute('aria-label', isCustom ? '再生時刻' : '現在時刻');
  menu?.setDismissible(route !== 'home');
  selection = { trainId: target.searchParams.get('train'), day: target.searchParams.get('day') === 'holiday' ? 'holiday' : 'weekday' };
  queue.reset(); countdown.update(null); map.reset(); setView('normal', false); lastMap = -Infinity;
  if (isVideo) {
    const direction = target.searchParams.get('direction') === 'front' ? 'front' : 'back';
    video = createVideoMode({ container: $('journey-video'), base, direction, onActivity: showLabel }); menu?.setVideo(direction);
  }
  else if (isCustom && selection.trainId) {
    try {
      plan = customPlan(timetable, railway, stations, selection);
      const footer = document.createElement('footer'); footer.id = 'custom-timeline'; $('timeline-slot').append(footer);
      timeline = createStationTimeline({ container: footer, plan, from: target.searchParams.get('from'), to: target.searchParams.get('to'),
        onSeek: seek, onRange: updateRange, onPlay(value) { if (value && time >= timeline.range.end) seek(timeline.range.start); resumeAfterMenu = playing = value; lastFrame = undefined; } });
      time = timeline.range.start;
      if (target.searchParams.has('from') || target.searchParams.has('to')) {
        const currentRoute = target.href === location.href;
        target.searchParams.set('from', plan.stops[timeline.range.first].station);
        target.searchParams.set('to', plan.stops[timeline.range.last].station);
        if (currentRoute) history.replaceState(null, '', target);
      }
    } catch { plan = null; }
  } else if (selection.trainId) {
    const now = clock();
    if (isPerformance) selected = fleet.runs.find(run => run.train.id === selection.trainId);
    else if (activeServices(timetable, now).some(train => train.id === selection.trainId)) {
      selected = fleet.at(now).active.find(run => run.train.id === selection.trainId);
    }
  }
  const menuLabel = plan ? serviceLabel(plan.train, stations) : route.toUpperCase();
  text($('journey-menu'), menuLabel); $('journey-menu').setAttribute('aria-label', `${menuLabel}　メニューを開く`);
}

function startReturn() {
  menuTransitionDuration = mapDuration();
  document.body.classList.remove('menu-open', 'menu-preparing'); document.body.classList.add('menu-returning');
  clearTimeout(returnTimer);
  returnTimer = setTimeout(() => {
    playing = isCustom && resumeAfterMenu; lastFrame = undefined; video?.resume();
    document.body.classList.remove('menu-returning', 'menu-following');
  }, mapDuration());
}
function setView(mode, share = true) {
  view = mode; map.setMode(mode);
  for (const button of document.querySelectorAll('[data-view]')) button.setAttribute('aria-pressed', String(button.dataset.view === mode));
  if (share) publishView();
}
function savePerformanceRun() {
  const state = { epoch: selected?.epoch, train: selected?.train.id, direction: performanceDirection, delay: selected?.delay, view, holdTerminal,
    manualSince: performanceRun?.manualSince, motion: performanceRun?.motion,
    gpsAnchor: performanceRun?.gpsAnchor };
  try { sessionStorage.setItem('performance-run', JSON.stringify(state)); } catch { /* storage optional */ }
  lastSavedAt = performance.now();
}
function publishView({ gpsUpdate = false } = {}) {
  if (!performanceHost) return;
  if (!gpsUpdate || performance.now() - lastSavedAt >= 1000) savePerformanceRun();
  exhibit.sample(performance.now(), true);
}
function resetPosition() {
  map.reset(); queue.reset(); countdown.update(null); lastMap = lastControlsAt = -Infinity;
  player?.update(performanceRun, clock());
}
function selectTrain(run, share = true, trackedRun) {
  tentativeTrain = null;
  selected = run; holdTerminal = false;
  run?.clearFixes();
  if (!trackedRun) {
    if (run) gps?.setDirection(run.train.direction);
    else gps?.reset();
  }
  if (isPerformance) performanceRun = trackedRun ?? (run ? new PerformanceRun(run) : null);
  resetPosition();
  if (performanceHost) {
    performanceHost.course = performanceRun?.points ?? [];
    player.select(run);
  }
  if (share) publishView();
}
function isMenuOpen() { return menu?.active; }
function directionRuns(runs) {
  return performanceDirection ? runs.filter(run => run.train.direction === performanceDirection) : runs;
}
function setPerformanceDirection(direction) {
  performanceDirection = direction;
  player.setDirection(direction);
  if (direction && selected && selected.train.direction !== direction) {
    selectTrain(null, false);
    const target = new URL(location.href);
    target.searchParams.delete('train');
    history.replaceState(null, '', target);
  }
  let result;
  if (!selected && latestPhonePosition && Date.now() - latestPhonePosition.timestamp <= performanceGpsLimits.maxAgeMs) result = acceptFix(latestPhonePosition);
  lastMap = -Infinity;
  publishView();
  return result;
}
function acceptFix(position) {
  const received = Date.now(), now = clock(), { active } = fleet.at(now);
  latestPhonePosition = position;
  // Keep real GPS age intact even with a different service time on the demo clock.
  position = { ...position, timestamp: now - (received - position.timestamp) };
  if (!selected) {
    const match = nearestRun(directionRuns(active), profile, position, now, performanceGpsLimits);
    if (match && position.coords.accuracy > performanceGpsLimits.singleFixAccuracy) {
      if (tentativeTrain?.run !== match) {
        tentativeTrain = new PerformanceRun(match);
        gps.setDirection(match.train.direction);
      }
    } else if (match) selectTrain(match, false);
    else tentativeTrain = null;
  }
  const course = performanceRun ?? tentativeTrain;
  if (!course) return { message: 'GPS受信中 · 乗車列車を選んでください', notice: '列車未特定', decision: 'unselected' };
  if (position.timestamp <= (course.manualSince ?? -Infinity)) {
    return { message: '手動操作後のGPS測位を待っています', notice: 'GPS更新待ち', decision: 'manual' };
  }
  const heldStationS = course.heldStationS(course.positionAt(now));
  const recovering = course.gpsLost(now);
  const fix = gps.projectFix(position, now, { ...performanceGpsLimits, heldStationS,
    reacquireAfterSeconds: recovering ? 0 : performanceGpsLimits.reacquireAfterSeconds });
  if (!fix) {
    course.rejectFix(position.timestamp);
    const notice = gps.status === 'accuracy' ? 'GPS精度不足' : gps.status === 'off-route' ? '路線外' : 'GPS確認中';
    return { message: 'GPSを補正に使用できません · ' + notice, notice, decision: gps.status === 'tracking' ? 'confirming' : gps.status };
  }
  if ((fix.measuredS < course.minS - fix.accuracy || fix.measuredS > course.maxS + fix.accuracy) && !course.platformAt(fix.measuredS)) {
    course.rejectFix(position.timestamp);
    return { message: '選択列車の運行区間外の測位です', notice: '区間外', decision: 'outside' };
  }
  if (!course.track(fix, now)) return { message: '次のGPS測位を待っています', notice: 'GPS確認中', decision: 'confirming' };
  if (course === tentativeTrain) selectTrain(course.run, false, course);
  gps.commitFix(course.latestFix, recovering, 15000);
  holdTerminal = false;
  publishView({ gpsUpdate: true });
  const assisted = fix.accuracy > performanceGpsLimits.singleFixAccuracy;
  return { message: (assisted ? 'GPS・ダイヤ補正中' : 'スマホGPS受信中') + ' · 測位精度 ±' + Math.round(fix.accuracy) + ' m' + (performanceRun.motion?.paused ? ' · 一時停止中' : ''),
    decision: performanceRun.motion?.paused ? 'paused' : assisted ? 'assisted' : 'applied' };
}
function finishCorrection(changed) {
  if (!changed) return;
  holdTerminal = performanceRun.landed?.type === 'terminal_arrival';
  seekRevision++;
  gps.reset();
  resetPosition(); publishView();
}
function togglePerformancePlayback() {
  performanceRun?.togglePlayback(clock());
  lastControlsAt = -Infinity;
  publishView();
}
function seek(value) {
  if (import.meta.env.DEV && exhibit && !replica) seekRevision++;
  time = timeline.range.clamp(value); if (time >= timeline.range.end) playing = false; map.reset(); queue.reset(); countdown.update(null);
}
function updateRange(range) {
  seek(time);
  const current = new URL(location.href);
  current.searchParams.set('from', plan.stops[range.first].station); current.searchParams.set('to', plan.stops[range.last].station);
  history.replaceState(null, '', current);
}
function render(frame) {
  requestAnimationFrame(render);
  if (replica && exhibit.suspended) return;
  const elapsed = lastFrame === undefined ? 0 : Math.max(0, (frame - lastFrame) / 1000); lastFrame = frame;
  if (replica && timeline) {
    time = timeline.range.clamp(exhibit.playbackTime()); if (time >= timeline.range.end) playing = false;
  } else if (playing && timeline && !isMenuOpen()) {
    time = timeline.range.clamp(time + elapsed); if (time >= timeline.range.end) playing = false;
  }
  const now = clock(), { active } = fleet.at(now);
  if (import.meta.env.DEV && exhibit && menu.active) menu.updateExhibitClock(now);
  let prediction = null, seconds = (now - serviceDayEpoch(japanDate(now))) / 1000;
  if (plan) {
    seconds = time;
    const p = positionAlong(plan, time), events = scheduledEventsAt(plan, time, p.s);
    if (phoneLayout.matches) {
      const station = plan.stops.find(stop => Math.abs(stop.s - p.s) < 10)?.station;
      if (cueStation !== station) { cueStation = station; fitCues(); }
    }
    const upcoming = events.upcoming.filter(event => timeline.range.contains(event) && (event.type === 'station' || event.target === (event.featureId === events.tunnel?.id ? 'exit' : 'entrance')));
    prediction = { direction: plan.train.direction, position: { s: p.s, speedKmh: p.speed, inTunnel: Boolean(events.tunnel), tunnelId: events.tunnel?.id }, upcoming, next: { station: upcoming.find(event => event.type === 'station') } };
    timeline.update(time, playing);
  } else if (performanceRun?.motion) {
    prediction = performanceRun.snapshot(now);
  } else if (selected && (selected.activeAt(now) || holdTerminal)) {
    prediction = selected.snapshot(selected.secondsAt(now));
  }
  if (player && frame - lastControlsAt >= 80) {
    player.update(performanceRun, now);
    lastControlsAt = frame;
  }
  const overview = isMenuOpen() || !prediction;
  // A late-joining display uses the same remaining running times at a platform.
  if (isPerformance && !performanceRun?.motion && prediction?.next.station?.arrived) {
    const stop = prediction.next.station;
    for (const event of prediction.upcoming) event.etaSeconds = Math.max(0, event.t - (stop.departureT ?? stop.t));
  }
  const visibleEvents = queue.cards(prediction);
  if (prediction) {
    const [longitude, latitude] = profile.coordinateAt(prediction.position.s);
    Object.assign(prediction.position, { longitude, latitude });
  }
  map.setPrediction(prediction);
  map.setOverview(overview, menuTransitionDuration);
  document.body.classList.toggle('overview-mode', overview);
  for (const node of document.querySelectorAll('.journey-views,.cue-overlay')) if (node.hidden !== overview) node.hidden = overview;
  document.querySelector('.journey-instruments').hidden = !prediction || (overview && !(menu?.active && menuHasTrain));
  video?.render(frame);
  text($('journey-status'), !overview || isMenuOpen() || (replica && isPerformance) || route === 'home' || isVideo ? '' : isPerformance ?
    selected ? '選択した列車は現在ダイヤ上の運行時間外です。' : '' :
    'この列車の運行は終了しています。メニューから別の列車を選んでください。');
  const dark = !overview && Boolean(prediction?.position.inTunnel);
  const theme = dark ? 'dark' : 'light';
  if (document.documentElement.dataset.theme !== theme) document.documentElement.dataset.theme = theme;
  map.setDark(dark);
  if (prediction) {
    if (!overview) renderCards(visibleEvents);
    if (isPerformance) {
      const motion = performanceRun?.motion;
      let source = 'ダイヤ';
      if (motion) {
        source = performanceRun.hasFreshGps(now) ? (motion.assisted ? 'GPS・ダイヤ補正' : motion.estimatedSpeed ? 'GPS・速度推定' : 'GPS') : '位置推定';
        if (motion.paused) source = '一時停止';
      }
      text($('journey-position-source'), source);
    }
    text($('journey-speed'), prediction.position.speedKmh?.toFixed(1) ?? '—'); text($('journey-clock'), serviceTime(seconds, true));
  }
  const countdownEvent = prediction?.next.station?.stopped ? null : visibleEvents.find(event => event.type === 'tunnel');
  if (!overview && !isCustom && countdownEvent?.etaSeconds > 0 && countdownEvent.etaSeconds <= 10) {
    selected.lastCountdownTime = Math.max(selected.lastCountdownTime, countdownEvent.t);
  }
  const transitioning = document.body.classList.contains('menu-returning') || document.body.classList.contains('menu-preparing');
  countdown.update(!overview && !transitioning && countdownEvent ? { ...countdownEvent, key: countdownEvent.id, portalLabel: tunnelTarget(countdownEvent.target) } : null);
  // Current position follows the display clock; fleet annotations below
  // can update less often without reducing the camera's motion cadence.
  if (frame - lastMap > 80 || (performanceRun?.motion && !overview && map.usingLineMap)) {
    const liveChoices = menu?.visibleLiveChoices;
    const showFollowed = !overview || (menu?.active && menuHasTrain);
    const runs = liveChoices ? active.filter(run => liveChoices.some(train => train.id === run.train.id))
      : showFollowed ? [selected ?? plan] : directionRuns(active);
    const trains = runs.map(run => {
      const p = prediction && (run === selected || run === plan) ? prediction.position : run.snapshot(run.secondsAt(now)).position;
      const [longitude, latitude] = profile.coordinateAt(p.s); return { run, longitude, latitude };
    });
    map.update(prediction, trains); lastMap = frame;
    if (import.meta.env.DEV && isPerformance && replica) exhibit.didRender();
  }
  if (import.meta.env.DEV && exhibit && !replica) exhibit.sample(frame);
}
try {
  const data = await Promise.all(['timetable-reference', 'railway-route', 'stations', 'map-data'].map(async name => {
    const response = await fetch(`${base}data/${name}.json`, { cache: 'no-store' });
    if (!response.ok) throw new Error(); return response.json();
  }));
  [timetable, railway, stations] = data;
  stations = stations.stations;
  profile = createRailProfile(railway);
  fleet = new LiveTimetable(timetable, railway, stations, isPerformance ? servesPerformanceRoute : undefined);
  fleet.at(clock());
  gps = new LivePrediction(railway, stations);
  const mappedStations = railway.stations.map(station => ({ ...station, ...stations.find(item => item.order === station.order) }));
  const relayMapboxUrl = import.meta.env.DEV && isPerformance && replica
    ? (await import('../dev/ommf/mapbox-relay.js')).useViewerMapboxRelay() : undefined;
  map = createJourneyMap({ profile, stations: mappedStations, keepCachedMap: isPerformance, relayMapboxUrl, firstOverviewStation: isPerformance ? 1 : 9, river: data[3].front.river,
    onSelect(run) { if (!isPerformance) menu.open('live', { trainId:run.train.id,day:serviceDayAt(clock()) }); else if (performanceHost) selectTrain(run); } });
  menu = createModeMenu({ timetable, stations, now: clock, dismissible: route !== 'home',
    onLive(train) { navigate('live', { train: train.id }); }, onCustom(selection) { navigate('custom', { train: selection.trainId, day: selection.day }); },
    onVideo(direction) { navigate('video', { direction }); },
    async beforeOpen() {
      clearTimeout(returnTimer); resumeAfterMenu = playing; playing = false; video?.pause();
      document.body.classList.remove('menu-returning'); document.body.classList.add('menu-preparing');
      await slideTimeline(false); document.body.classList.remove('menu-preparing');
    },
    onOpen() {
      menuHasTrain = Boolean(plan || selected?.activeAt(clock())); menuTransitionDuration = mapDuration();
      document.body.classList.remove('menu-returning'); document.body.classList.add('menu-open');
      document.body.classList.toggle('menu-following', menuHasTrain);
    },
    onCloseStart: startReturn,
    onClose() { if (!replica) slideTimeline(Boolean(plan)); } });
  configureRoute(url);
  await slideTimeline(Boolean(plan), true);
  for (const button of document.querySelectorAll('[data-view]')) button.onclick = () => setView(button.dataset.view);
  $('journey-menu').onclick = () => isPerformance ? phone?.open() : menu.open(isVideo ? 'video' : isCustom ? 'custom' : 'live', plan ? selection : selected ? {trainId:selected.train.id,day:serviceDayAt(clock())} : undefined);
  if (!replica) await window.splashShown;
  if (performanceHost) {
    const [{ createPerformancePlayer }, { createPerformanceLink }] = await Promise.all([
      import('./performance-player.js'), import('./performance-link.js'),
    ]);
    player = createPerformancePlayer({ runs: fleet.runs, onPair: () => phone.open(),
      onJump: (step, point) => finishCorrection(performanceRun?.jump(step, clock(), point)),
      onNudge: step => finishCorrection(performanceRun?.nudge(step, clock())),
      onPlayback: togglePerformancePlayback,
      onTrain: id => selectTrain(fleet.runs.find(run => run.train.id === id)) });
    player.setOutput(outputMessage);
    let saved;
    try { saved = JSON.parse(sessionStorage.getItem('performance-run')); } catch { /* storage optional */ }
    if (['front', 'back'].includes(saved?.direction)) {
      performanceDirection = selected?.train.direction ?? saved.direction;
      player.setDirection(performanceDirection);
    }
    phone = createPerformanceLink({ onFix: acceptFix, onState: player.setGps, direction: performanceDirection, onDirection: setPerformanceDirection });
    const run = selected ?? directionRuns(fleet.runs).find(run => run.train.id === saved?.train && run.epoch === saved.epoch);
    if (run) {
      selectTrain(run, false);
      if (saved?.train === run.train.id && saved.epoch === run.epoch) {
        run.delay = saved.delay; holdTerminal = Boolean(saved.holdTerminal);
        performanceRun.manualSince = saved.manualSince;
        if (Number.isFinite(saved.motion?.at)) performanceRun.restoreMotion(saved.motion, saved.gpsAnchor);
        setView(saved.view, false);
      }
    }
    window.addEventListener('pagehide', savePerformanceRun);
    void phone.open();
  } else if (!replica && (route === 'home' || (isCustom && !plan) || (!isCustom && !isVideo && !selected))) await menu.open(isCustom ? 'custom' : 'live', selection.trainId ? selection : undefined);
  if (import.meta.env.DEV && exhibit) {
    const body = document.body.classList;
    if (isPerformance && !replica) exhibit.track(() => ({
      mode: 'performance', train: selected?.train.id, epoch: selected?.epoch, delay: selected?.delay, direction: performanceDirection,
      start: selected?.start, holdTerminal, landed: performanceRun?.operatorCue?.t, view, seekRevision, motion: performanceRun?.motion, labelIdle: body.contains('label-idle'),
    }));
    else if (isPerformance) exhibit.follow((state, previous) => {
      performanceDirection = state.direction ?? '';
      if (selected?.train.id !== state.train || selected?.epoch !== state.epoch) {
        if (state.train) fleet.at(state.epoch);
        selectTrain(fleet.runs.find(run => run.train.id === state.train && run.epoch === state.epoch), false);
      }
      if (selected) selected.delay = state.delay;
      holdTerminal = state.holdTerminal;
      if (!previous || state.seekRevision !== previous.seekRevision) resetPosition();
      if (performanceRun) performanceRun.motion = state.motion;
      if (view !== state.view) setView(state.view, false);
      body.toggle('label-idle', state.labelIdle);
    });
    else if (!replica) exhibit.track(() => ({
      mode: route === 'home' ? 'top' : route, train: selection.trainId, day: selection.day,
      from: plan?.stops[timeline.range.first].station, to: plan?.stops[timeline.range.last].station,
      time, playing, seekRevision, view, menu: menu.getExhibitDraft(), menuHasTrain,
      preparing: body.contains('menu-preparing'), returning: body.contains('menu-returning'),
      labelIdle: body.contains('label-idle'), timelineVisible: ['entering', 'visible'].includes($('timeline-slot').dataset.state),
    }));
    else exhibit.follow((state, previous) => {
      if (state.mode === 'video') {
        if (previous?.mode !== 'video') { menu.showExhibitDraft(null, true); map.setPrediction(null); }
        return;
      }
      const fresh = !previous || previous.mode === 'video';
      const next = state.mode === 'top' ? 'home' : state.mode;
      const routeChanged = fresh || route !== next || selection.trainId !== state.train || selection.day !== state.day;
      if (routeChanged) {
        const target = new URL(base + (next === 'home' ? '' : next + '/'), location.origin);
        for (const key of ['train', 'day', 'from', 'to']) if (state[key] != null) target.searchParams.set(key, state[key]);
        configureRoute(target);
      }
      if (view !== state.view) setView(state.view, false);
      const menuChanged = Boolean(state.menu) !== menu.active;
      menuTransitionDuration = fresh ? 0 : mapDuration();
      menuHasTrain = state.menuHasTrain;
      body.toggle('menu-open', Boolean(state.menu)); body.toggle('menu-following', Boolean(state.menu || state.returning) && menuHasTrain);
      body.toggle('menu-preparing', state.preparing); body.toggle('menu-returning', state.returning);
      body.toggle('label-idle', state.labelIdle);
      menu.showExhibitDraft(state.menu, fresh);
      if (timeline) {
        if (plan.stops[timeline.range.first].station !== state.from || plan.stops[timeline.range.last].station !== state.to) {
          timeline.setExhibitRange(state.from, state.to);
        }
        if (fresh || previous.seekRevision !== state.seekRevision || Math.abs(time - exhibit.playbackTime()) > .5) seek(exhibit.playbackTime());
        time = timeline.range.clamp(exhibit.playbackTime()); playing = state.playing;
        if (routeChanged || previous.timelineVisible !== state.timelineVisible) slideTimeline(state.timelineVisible, fresh);
      }
      if (menuChanged || fresh) lastMap = -Infinity;
    });
  }
  window.addEventListener('popstate', async () => {
    await slideTimeline(false);
    configureRoute(new URL(location.href));
    if (route === 'home' || (!plan && !selected && !isVideo)) await menu.open(isCustom ? 'custom' : 'live', selection.trainId ? selection : undefined);
    else if (menu.active) menu.close();
    else { startReturn(); slideTimeline(Boolean(plan)); }
  });
  $('loading').hidden = true;
  requestAnimationFrame(render);
} catch (error) {
  console.error(error);
  $('loading').querySelector('h2').textContent = '画面を読み込めませんでした';
  $('loading').querySelector('p').textContent = '通信状況を確認して再読み込みしてください。';
  $('reload-data').hidden = false;
}
