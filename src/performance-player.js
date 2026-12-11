import { createIcons, TrainFront, ChevronDown, SkipBack, SkipForward, Play, Pause, Settings2, Radio } from 'lucide';
import { NUDGE_METERS } from '../dev/ommf/performance-run.js';
import { directionName } from './journey.js';
import { serviceTime } from './simulation.js';
import './performance-player.css';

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
      <button id="previous-spot" class="icon-button spot-button" type="button" aria-label="前のスポット" disabled><i data-lucide="skip-back"></i><span></span></button>
      <button id="nudge-back" class="nudge-button" type="button" aria-label="${NUDGE_METERS} m戻す" title="${NUDGE_METERS} m戻す" disabled>−${NUDGE_METERS} m</button>
      <button id="performance-play" class="play-button" type="button" aria-label="再生" disabled><i data-lucide="play"></i><i data-lucide="pause"></i></button>
      <button id="nudge-forward" class="nudge-button" type="button" aria-label="${NUDGE_METERS} m進める" title="${NUDGE_METERS} m進める" disabled>＋${NUDGE_METERS} m</button>
      <button id="next-spot" class="icon-button spot-button" type="button" aria-label="次のスポット" disabled><span></span><i data-lucide="skip-forward"></i></button>
    </div>
    <div class="performance-tools">
      <a class="icon-button" id="performance-output" href="/ommf/" target="_blank" rel="noopener" aria-label="キュー送信先設定" title="キュー送信先設定"><i data-lucide="settings-2"></i></a>
      <button class="performance-gps" type="button" aria-label="スマホのGPSと連携" aria-haspopup="dialog">
        <i data-lucide="radio"></i><span id="performance-status" role="status"></span>
      </button>
    </div>`;
  createIcons({ root: bar, icons: { TrainFront, ChevronDown, SkipBack, SkipForward, Play, Pause, Settings2, Radio }, attrs: { 'aria-hidden': 'true', 'stroke-width': 1.7 } });
  document.body.append(bar);
  const picker = bar.querySelector('select'), progress = bar.querySelector('progress');
  const previous = bar.querySelector('#previous-spot'), next = bar.querySelector('#next-spot');
  const back = bar.querySelector('#nudge-back'), forward = bar.querySelector('#nudge-forward');
  const playback = bar.querySelector('#performance-play');
  const gps = bar.querySelector('.performance-gps'), notice = bar.querySelector('#performance-status');
  const settings = bar.querySelector('#performance-output');
  const automatic = picker.options[0];
  function setDirection(direction) {
    const selected = picker.value;
    const choices = direction ? runs.filter(run => run.train.direction === direction) : runs;
    picker.replaceChildren(automatic, ...choices.map(run => new Option(`${run.train.id}列車 · ${directionName(run.train.direction)} ${serviceTime(run.start)}発`, run.train.id)));
    picker.value = choices.some(run => run.train.id === selected) ? selected : '';
  }
  setDirection('');
  picker.onchange = () => onTrain(picker.value);
  previous.onclick = () => onJump(-1);
  next.onclick = () => onJump(1);
  back.onclick = () => onNudge(-1);
  forward.onclick = () => onNudge(1);
  playback.onclick = onPlayback;
  gps.onclick = onPair;
  function spotButton(button, target, label) {
    button.disabled = !target;
    const caption = target?.type === 'inside' ? '坑内に戻す' : target?.type === 'tunnel_exit' && button === next ? '出口へ' : '';
    const span = button.querySelector('span');
    if (span.textContent !== caption) span.textContent = caption;
    const title = caption ? target.name + ' · ' + caption : label;
    if (button.title !== title) {
      button.title = title;
      button.setAttribute('aria-label', title);
    }
  }
  return {
    setDirection,
    select(run) { picker.value = run?.train.id ?? ''; },
    update(course, now) {
      spotButton(previous, course?.target(-1, now), '前のスポット');
      spotButton(next, course?.target(1, now), '次のスポット');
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
