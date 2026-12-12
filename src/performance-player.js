import { createIcons, TrainFront, ChevronDown, SkipBack, SkipForward, Play, Pause, Settings2, Radio } from 'lucide';
import { NUDGE_METERS } from '../dev/ommf/performance-run.js';
import { serviceTime } from './simulation.js';
import './performance-player.css';

function spotDestination(point) {
  switch (point?.type) {
    case 'station_departure': return `${point.name}駅の発車時点へ`;
    case 'station_arrival': return `${point.name}駅の到着時点へ`;
    case 'terminal_arrival': return `終点・${point.name}駅の到着時点へ`;
    case 'tunnel_enter': return `${point.name}に入った`;
    case 'tunnel_exit': return `${point.name}を出た`;
    case 'before_entrance': return `${point.name}に入る前へ（坑外）`;
    case 'inside': return `${point.name}を出る前へ（出口の${Math.round(point.metersToExit)} m手前）`;
    default: return '移動先なし';
  }
}

export function createPerformancePlayer({ runs, onTrain, onJump, onNudge, onPlayback, onPair }) {
  const bar = document.createElement('footer');
  bar.className = 'performance-controls';
  bar.setAttribute('aria-label', 'PERFORMANCE 運転操作');
  bar.innerHTML = `
    <progress class="performance-progress" aria-label="選択列車の運行進捗" value="0" max="1000"></progress>
    <label class="performance-picker">
      <i data-lucide="train-front"></i>
      <select id="performance-train" aria-label="乗車列車"><option value="">列車を自動選択</option></select>
      <i data-lucide="chevron-down"></i>
    </label>
    <div class="transport" role="group" aria-label="走行・位置補正">
      <button id="previous-spot" class="spot-button" type="button" disabled>
        <span class="spot-action"><i data-lucide="skip-back"></i>巻き戻し</span>
        <span class="spot-destination">移動先なし</span>
      </button>
      <button id="nudge-back" class="nudge-button" type="button" aria-label="${NUDGE_METERS} m戻す" title="${NUDGE_METERS} m戻す" disabled>−${NUDGE_METERS} m</button>
      <button id="performance-play" class="play-button" type="button" aria-label="再生" disabled><i data-lucide="play"></i><i data-lucide="pause"></i></button>
      <button id="nudge-forward" class="nudge-button" type="button" aria-label="${NUDGE_METERS} m進める" title="${NUDGE_METERS} m進める" disabled>＋${NUDGE_METERS} m</button>
      <button id="next-spot" class="spot-button" type="button" disabled>
        <span class="spot-action">スキップ<i data-lucide="skip-forward"></i></span>
        <span class="spot-destination">移動先なし</span>
      </button>
    </div>
    <div class="performance-tools">
      <a class="icon-button" id="performance-output" href="/ommf/" target="_blank" rel="noopener" aria-label="キュー送信先設定" title="キュー送信先設定"><i data-lucide="settings-2"></i></a>
      <button class="performance-gps" type="button" aria-label="スマホのGPSと連携" aria-haspopup="dialog">
        <i data-lucide="radio"></i><span id="performance-status" role="status"></span>
      </button>
    </div>
    <small id="performance-estimate" class="performance-estimate"></small>`;
  createIcons({ root: bar, icons: { TrainFront, ChevronDown, SkipBack, SkipForward, Play, Pause, Settings2, Radio }, attrs: { 'aria-hidden': 'true', 'stroke-width': 1.7 } });
  document.body.append(bar);
  const picker = bar.querySelector('select'), progress = bar.querySelector('progress');
  const showPrevious = bindSpotButton(bar.querySelector('#previous-spot'), -1);
  const showNext = bindSpotButton(bar.querySelector('#next-spot'), 1);
  const back = bar.querySelector('#nudge-back'), forward = bar.querySelector('#nudge-forward');
  const playback = bar.querySelector('#performance-play');
  const gps = bar.querySelector('.performance-gps'), notice = bar.querySelector('#performance-status');
  const settings = bar.querySelector('#performance-output');
  const estimate = bar.querySelector('#performance-estimate');
  const automatic = picker.options[0];
  function setDirection(direction) {
    const selected = picker.value;
    const choices = direction ? runs.filter(run => run.train.direction === direction) : runs;
    picker.replaceChildren(automatic, ...choices.map(run => new Option(`${run.train.id}列車 · ${run.stops.at(-1).name}行き ${serviceTime(run.start)}発`, run.train.id)));
    picker.value = choices.some(run => run.train.id === selected) ? selected : '';
  }
  setDirection('');
  picker.onchange = () => onTrain(picker.value);
  back.onclick = () => onNudge(-1);
  forward.onclick = () => onNudge(1);
  playback.onclick = onPlayback;
  gps.onclick = onPair;
  function bindSpotButton(button, step) {
    const caption = button.querySelector('.spot-destination');
    let displayedCourse, displayedPoint;
    button.onclick = () => { if (displayedPoint) onJump(step, displayedPoint); };
    return (course, now) => {
      // GPS can cross the portal while the operator is pressing the button.
      if (course === displayedCourse && displayedPoint && button.matches(':active')) return;
      displayedCourse = course;
      displayedPoint = course?.target(step, now);
      button.disabled = !displayedPoint;
      const destination = spotDestination(displayedPoint);
      if (caption.textContent !== destination) caption.textContent = destination;
    };
  }
  return {
    setDirection,
    select(run) { picker.value = run?.train.id ?? ''; },
    update(course, now) {
      showPrevious(course, now);
      showNext(course, now);
      const status = course?.estimateStatus(now);
      const detail = status ? `${status.confirming ? 'GPS復帰を確認中 · ' : ''}最終測位から${status.seconds}秒／推定で${status.meters} m進行` : '';
      if (estimate.textContent !== detail) estimate.textContent = detail;
      const run = course?.run;
      const active = Boolean(course?.motion || run?.activeAt(now));
      const s = active ? course.positionAt(now).s : null;
      back.disabled = !active || s === course.startS;
      forward.disabled = !active || s === course.endS;
      const play = !active || course.needsPlay(now);
      playback.disabled = !active || (s === course.endS && !course.motion?.paused);
      const label = play ? '再生' : '一時停止';
      if (playback.title !== label) {
        playback.title = label;
        playback.setAttribute('aria-label', label);
        playback.toggleAttribute('data-playing', !play);
      }
      const fraction = run ? (course.timeAt(now) - run.start) / (run.end - run.start) : 0;
      const value = Math.round(Math.max(0, Math.min(1, fraction)) * progress.max);
      if (progress.value !== value) progress.value = value;
    },
    setGps(message, short = '') {
      if (gps.title === message && notice.textContent === short) return;
      if (notice.textContent !== short) notice.textContent = short;
      gps.title = message;
      gps.setAttribute('aria-description', message);
      gps.toggleAttribute('data-notice', Boolean(short));
    },
    setOutput(message) {
      settings.title = message ? 'キュー送信先設定 · ' + message : 'キュー送信先設定';
      settings.setAttribute('aria-description', message);
      settings.toggleAttribute('data-notice', /再接続中|エラー|使用中/.test(message));
    },
  };
}
