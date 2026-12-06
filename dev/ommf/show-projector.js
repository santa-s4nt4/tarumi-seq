// Each projector follows the exhibition clock independently. Recovering its
// local media element must never issue a transport command or repeat a cue.
const stallTimeout = 5000;
const stillBeforeEnd = 0.2;

export function createProjector(stage, role, source, title) {
  const video = document.createElement('video');
  const front = role === 'front';
  video.muted = !front;
  video.playsInline = true;
  video.preload = 'auto';
  video.setAttribute('aria-label', title);

  let needsAlign = true, hasPicture = false, blocked = false, recovering = false;
  let playRequest, frameCallback, frameTime;
  let progressAt = performance.now(), seekFinishedAt = -Infinity;
  let retryAt = 0, retryDelay = 1000;

  // The audio clock can continue while the video decoder stops presenting
  // pictures. Where available, watch the actual frames sent to the screen.
  function observeFrames(now, frame) {
    if (frame.mediaTime !== frameTime) progressAt = now;
    frameTime = frame.mediaTime;
    frameCallback = video.requestVideoFrameCallback(observeFrames);
  }
  function watchFrames() {
    if (frameCallback !== undefined) video.cancelVideoFrameCallback(frameCallback);
    frameTime = undefined;
    frameCallback = video.requestVideoFrameCallback?.(observeFrames);
  }
  function realign() {
    needsAlign = true;
    hasPicture = false;
    progressAt = performance.now();
  }
  function reload(now = performance.now()) {
    retryAt = now + retryDelay;
    retryDelay = Math.min(15000, retryDelay * 2);
    recovering = true;
    realign();
    blocked = false;
    playRequest = undefined;
    seekFinishedAt = -Infinity;
    // Reuse the element so its audio permission, mute setting and fullscreen
    // window survive. A fresh load also aborts a pending seek or play promise.
    video.src = source;
    video.load();
    watchFrames();
  }
  function play(fromGesture = false) {
    if (!fromGesture && (playRequest || blocked || !video.paused || video.ended)) return;
    const request = video.play();
    playRequest = request;
    request.catch(error => {
      if (playRequest !== request || error.name !== 'NotAllowedError') return;
      if (front && !video.muted) video.muted = true;
      else blocked = true;
    }).finally(() => { if (playRequest === request) playRequest = undefined; });
  }
  function allowPlayback() {
    blocked = false;
    if (front) video.muted = false;
    play(true);
  }
  document.addEventListener('visibilitychange', () => { progressAt = performance.now(); });
  video.addEventListener('seeked', () => { seekFinishedAt = performance.now(); });
  video.src = source;
  stage.append(video);
  watchFrames();

  function sync(t, state, now) {
    const mediaTime = Math.max(0, t + (front ? state.offset : 0));
    const metadata = video.readyState >= HTMLMediaElement.HAVE_METADATA && Number.isFinite(video.duration);
    const shouldPlay = state.status === 'playing' && metadata && mediaTime < video.duration;
    const hasData = video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
    if (!video.requestVideoFrameCallback && !video.seeking && hasData && video.currentTime !== frameTime) {
      frameTime = video.currentTime;
      progressAt = now;
    }
    // A paused or held picture, a hidden tab and an autoplay prompt are all
    // legitimate. A stuck seek/load still needs recovery, even while paused.
    if (document.hidden || blocked || (!shouldPlay && !video.seeking && hasData)) progressAt = now;
    if (video.error || now - progressAt >= stallTimeout) {
      recovering = true;
      if (now >= retryAt) reload(now);
      return hasPicture;
    }
    if (!metadata) return false;
    const holdFront = front && mediaTime >= video.duration;
    // The cab recording ends on black. Finish its original soundtrack, then
    // park on the preceding station picture for the remainder of this lap.
    if (holdFront && mediaTime - video.duration < 0.35 && state.status === 'playing' && !video.paused && !video.ended &&
        video.duration - video.currentTime < 0.28) return hasPicture;
    const target = holdFront ? Math.max(0, video.duration - stillBeforeEnd) : Math.min(video.duration, mediaTime);
    if (!shouldPlay && !video.paused) video.pause();
    if (video.seeking) return hasPicture;

    const delta = target - video.currentTime;
    // Give a slow keyframe seek time to finish AND play before correcting again.
    // Keep the last picture visible across ordinary drift corrections.
    const correctDrift = shouldPlay && !video.paused && Math.abs(delta) > 0.65 && now - seekFinishedAt > 2000;
    const align = needsAlign && Math.abs(delta) > 0.025;
    needsAlign = false;
    if (align || correctDrift || (!shouldPlay && (Math.abs(delta) > 0.05 || (holdFront && video.ended)))) {
      video.currentTime = target;
      return hasPicture;
    }
    if (shouldPlay && !blocked) {
      const speed = Math.abs(delta) < 0.025 ? 1 : 1 + Math.max(-0.08, Math.min(0.08, delta * 0.4));
      if (Math.abs(video.playbackRate - speed) > 0.005) video.playbackRate = speed;
      play();
    }
    if (hasData) {
      hasPicture = true;
      if (now - progressAt < 500) {
        recovering = false;
        if (now > retryAt + 2000) retryDelay = 1000;
      }
    }
    return hasPicture;
  }

  return {
    sync, realign, reload, allowPlayback,
    pause() { video.pause(); realign(); },
    get recovering() { return recovering; },
    needsGesture(t, state) {
      return state.status === 'playing' && t + (front ? state.offset : 0) < video.duration &&
        (blocked || (front && video.muted));
    },
  };
}
