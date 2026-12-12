// The exhibit host and native iPad views share the timetable locally. Only
// actions and clock anchors travel over the LAN, independently of the map FPS.
export function createJourneySync(bridge, localClock) {
  const viewer = bridge.role === 'viewer';
  let rendered, anchor, reference, lastCheck = -Infinity, lastSent = -Infinity, signature, readState;
  const elapsed = () => (performance.now() - reference) / 1000;
  return {
    viewer,
    get suspended() { return viewer && (bridge.suspended || !anchor || anchor.mode === 'video'); },
    clock: () => viewer && anchor ? anchor.clock + elapsed() * 1000 : localClock(),
    playbackTime: () => anchor.time + (anchor.playing ? elapsed() : 0),
    follow(apply) {
      const unsubscribe = bridge.subscribe((state, age, acknowledge) => {
        const previous = anchor;
        anchor = state;
        reference = performance.now() - Math.max(0, age || 0) * 1000;
        apply(state, previous);
        rendered = acknowledge;
      });
      window.addEventListener('pagehide', event => { if (!event.persisted) unsubscribe?.(); });
    },
    didRender() { rendered?.(); rendered = undefined; },
    track(read) {
      readState = read;
      // A reconnect needs the current clock and train even when the Mac's
      // background tab is receiving no animation frames.
      bridge.start?.(() => ({ ...read(), clock: localClock() }));
    },
    sample(frame, force = false) {
      if (!readState || (!force && frame - lastCheck < 30)) return;
      lastCheck = frame;
      const { time, ...fields } = readState();
      const key = JSON.stringify(fields);
      if (key === signature && frame - lastSent < 1000) return;
      signature = key;
      lastSent = frame;
      bridge.publish({ ...fields, time, clock: localClock() });
    },
  };
}
