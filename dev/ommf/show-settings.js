import { connectShow } from './show-client.js';

const byId = id => document.getElementById(id);
const time = seconds => {
  const whole = Math.max(0, Math.floor(seconds));
  return [Math.floor(whole / 60), whole % 60].map(part => String(part).padStart(2, '0')).join(':');
};
const statusNames = { stopped: '待機中', playing: '再生中', emergency: '緊急停止中' };
const cueNames = {
  station_arrival: '駅に到着', station_departure: '駅を発車', terminal_arrival: '終着駅に到着',
  tunnel_enter: 'トンネルに進入', tunnel_exit: 'トンネルを退出',
  emergency_stop: '緊急停止', emergency_resume: '停止から復帰',
};
function message(id, value) {
  byId(id).hidden = !value;
  byId(id).textContent = value ?? '';
}
let destinationKey, mediaReady = false;
function update(state) {
  const status = state?.status;
  byId('status').textContent = statusNames[status] ?? '再接続中';
  byId('status').dataset.status = status ?? '';
  byId('loop').textContent = status && status !== 'stopped' ? state.loop + ' 周目' : '';
  byId('start').disabled = status !== 'stopped' || !mediaReady;
  byId('emergency').disabled = status !== 'playing';
  byId('emergency').hidden = status === 'emergency';
  byId('resume').hidden = status !== 'emergency';
  byId('resume').disabled = status !== 'emergency';
  byId('stop').disabled = !status || status === 'stopped';
  byId('save').disabled = !status;
  if (!state) return;
  byId('duration').textContent = time(state.duration);
  for (const role of ['front', 'side', 'map']) byId(role + '-count').textContent = '接続 ' + (state.connections?.[role] ?? 0);
  const destination = state.destination;
  if (destination) {
    const key = [destination.host, destination.port].join(':');
    if (key !== destinationKey) {
      destinationKey = key;
      byId('host').value = destination.host ?? '';
      byId('port').value = destination.port;
    }
    byId('target-state').textContent = destination.host ? 'UDP送信先  ' + key + '（IPを空欄にして設定すると送信を止めます）' : 'IPが空欄の間は、キューを送信せずにリハーサルできます。';
  }
  const cue = state.lastCue;
  byId('cue').textContent = cue ? [time(cue.sideSeconds), cueNames[cue.type] || cue.type, cue.name].filter(Boolean).join(' · ') : '—';
  message('cue-error', state.sendError);
}
const client = connectShow('settings', { onState: update, onConnection(connected) { if (!connected) update(); }, onError(value) { message('error', value); } });
function command(action, options) {
  message('error', '');
  client.command(action, options);
}
for (const [id, action] of [['start', 'start'], ['stop', 'stop'], ['emergency', 'emergency_stop'], ['resume', 'emergency_resume']]) {
  byId(id).onclick = () => command(action);
}
byId('destination').onsubmit = event => {
  event.preventDefault();
  command('destination', { host: byId('host').value.trim(), port: Number(byId('port').value) });
};
setInterval(() => {
  const position = client.position();
  if (position !== null) byId('position').textContent = time(position);
}, 150);
try {
  const response = await fetch('/ommf-show/data', { cache: 'no-store' });
  if (!response.ok) throw new Error();
  const { lanOrigin, mediaAvailable } = await response.json();
  if (lanOrigin) {
    const mapURL = new URL('/ommf-map', lanOrigin);
    byId('lan-map').href = byId('lan-map').textContent = mapURL.href;
    byId('lan-instruction').hidden = false;
  }
  const filenames = { front: '261127_樽見OTO鉄道_front.mp4', side: '261127_樽見OTO鉄道_side.mp4' };
  const missing = Object.keys(filenames).filter(role => !mediaAvailable[role]);
  mediaReady = !missing.length;
  message('missing', missing.length ? 'Mac mini 1の mov/ に ' + missing.map(role => filenames[role]).join('、') + ' を配置し、このページを再読み込みしてください。' : '');
  if (client.state) update(client.state);
} catch {
  message('missing', '展示用ファイルの情報を取得できません。ページを再読み込みしてください。');
}
