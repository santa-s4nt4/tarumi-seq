// The exhibition runs from Tarumi (19) to Motosu (9). Positions are metres
// along the existing railway geometry; time is seconds on the side recording.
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
      // Cab annotations can extend past the cab edit and still be valid on
      // the longer side recording. Use the master's bounds for both sources.
      if (at >= 0 && at <= duration) return { at, confirmed, source };
    }
  }
  return null;
}

export function buildShowTimeline(sync, cabLabels, sideLabels, railway) {
  const duration = sync.videos['back-side'].duration;
  const offset = sync.offsetSeconds;
  if (!(Number.isFinite(duration) && duration > 0 && Number.isFinite(offset))) {
    throw new Error('収録の長さと同期オフセットを確認してください。');
  }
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
      const label = readEdge(side.get(featureId), cab.get(featureId), edge, offset, duration);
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
      events.push({ type, featureId, name: feature.name, ...label });
      anchors.push({ at: label.at, s });
    }
  }
  anchors.push({ at: duration, s: stations.get(terminalId) });
  anchors.sort((a, b) => a.at - b.at);
  for (const [index, point] of anchors.entries()) {
    const previous = anchors[index - 1];
    if (!Number.isFinite(point.s) || (previous && (point.s > previous.s || (point.at === previous.at && point.s !== previous.s)))) {
      throw new Error('樽見から本巣へのキュー位置と時刻の順序を確認してください。');
    }
  }
  events.sort((a, b) => a.at - b.at);
  return { duration, offset, events, anchors };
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
