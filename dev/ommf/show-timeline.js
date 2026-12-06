// The exhibition runs from Tarumi (19) to Motosu (9). Positions are metres
// along the existing railway geometry. Labels use side time, the show clock
// starts at the first instant present in both recordings.
const originId = 'station-19';
const terminalId = 'station-9';

function readEdge(side, cab, edge, offset, duration) {
  // A confirmed label wins. For equal confidence use the master recording.
  const candidates = [[side, 'side', 0], [cab, 'cab', offset]];
  for (const confirmed of [true, false]) {
    for (const [feature, source, correction] of candidates) {
      const value = feature?.[edge];
      if (!Number.isFinite(value) || Boolean(feature[edge + 'Ok']) !== confirmed) continue;
      const at = Math.round((value - correction) * 1000) / 1000;
      // A label beyond the edit can still locate the train just before the cut.
      if (at >= 0 && at <= duration) return { at, confirmed, source };
    }
  }
  return null;
}

export function buildShowTimeline(sync, cabLabels, sideLabels, railway, mediaDurations = {}) {
  const declaredSide = sync.videos['back-side'].duration;
  const sideDuration = mediaDurations.side ?? declaredSide;
  const cabDuration = mediaDurations.front ?? sync.videos['back-cab'].duration;
  const offset = sync.offsetSeconds;
  if (![sideDuration, cabDuration, declaredSide].every(value => Number.isFinite(value) && value > 0) || !Number.isFinite(offset)) {
    throw new Error('収録の長さと同期オフセットを確認してください。');
  }
  const sideStart = Math.max(0, -offset);
  const sideEnd = Math.min(sideDuration, cabDuration - offset);
  const duration = sideEnd - sideStart;
  if (duration <= 0) throw new Error('正面映像と側面映像の再生区間が重なりません。同期オフセットを確認してください。');
  const routeDuration = Math.max(declaredSide, sideDuration);
  const stations = new Map(railway.stations.map(station => ['station-' + station.order, station.s]));
  const tunnels = new Map(railway.tunnels.map(tunnel => [tunnel.id, tunnel]));
  const side = new Map(sideLabels.features.map(feature => [feature.id, feature]));
  const cab = new Map(cabLabels.features.map(feature => [feature.id, feature]));
  const events = [];
  const anchors = [{ at: 0, s: stations.get(originId) }];
  for (const featureId of new Set([...cab.keys(), ...side.keys()])) {
    const feature = side.get(featureId) ?? cab.get(featureId);
    const station = stations.get(featureId), tunnel = tunnels.get(featureId);
    if (station === undefined && !tunnel) throw new Error('線路上にキューの位置がありません: ' + featureId);
    for (const edge of ['in', 'out']) {
      const label = readEdge(side.get(featureId), cab.get(featureId), edge, offset, routeDuration);
      if (!label) continue;
      let type, s;
      if (tunnel) {
        type = edge === 'in' ? 'tunnel_enter' : 'tunnel_exit';
        s = edge === 'in' ? tunnel.end : tunnel.start;
      } else {
        type = edge === 'out' ? 'station_departure' : 'station_arrival';
        if (featureId === terminalId && edge === 'in') type = 'terminal_arrival';
        s = station;
      }
      if (label.at >= sideStart && label.at <= sideEnd) {
        events.push({ type, featureId, name: feature.name, ...label, at: label.at - sideStart });
      }
      anchors.push({ at: label.at, s });
    }
  }
  anchors.push({ at: routeDuration, s: stations.get(terminalId) });
  anchors.sort((a, b) => a.at - b.at);
  for (const [index, point] of anchors.entries()) {
    const previous = anchors[index - 1];
    if (!Number.isFinite(point.s) || (previous && (point.s > previous.s || (point.at === previous.at && point.s !== previous.s)))) {
      throw new Error('樽見から本巣へのキュー位置と時刻の順序を確認してください。');
    }
  }
  events.sort((a, b) => a.at - b.at);
  // Interpolate on the original GPS timeline, then crop it. Moving the
  // terminal anchor to the cut would make the train race ahead of the film.
  const route = { duration: routeDuration, anchors };
  const clipped = [
    { at: 0, s: showPositionAt(route, sideStart).s },
    ...anchors.filter(point => point.at > sideStart && point.at < sideEnd)
      .map(point => ({ at: point.at - sideStart, s: point.s })),
    { at: duration, s: showPositionAt(route, sideEnd).s },
  ];
  return { duration, offset, sideStart, events, anchors: clipped };
}

export function showPositionAt(timeline, seconds) {
  const time = Math.min(timeline.duration, Math.max(0, seconds));
  const { anchors } = timeline;
  let low = 0, high = anchors.length - 1;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (anchors[middle].at <= time) low = middle;
    else high = middle;
  }
  const a = anchors[low], b = anchors[high];
  if (time >= b.at) return { s: b.s, speedKmh: 0 };
  const metresPerSecond = (b.s - a.s) / (b.at - a.at);
  return { s: a.s + (time - a.at) * metresPerSecond, speedKmh: Math.abs(metresPerSecond) * 3.6 };
}
