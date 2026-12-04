// The Mac mini's clock is shared by all outputs. Estimate its offset from each
// browser's monotonic clock so the display machine's wall clock can be different.
export function connectShow(role, { onState, onConnection, onError } = {}) {
  let socket, timer, reconnect, state, offset;
  function connect() {
    if (socket) return;
    const peer = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ommf-show/ws');
    socket = peer;
    let pending, sequence = 0;
    const samples = [];
    function ping() {
      if (peer.readyState !== WebSocket.OPEN) return;
      pending = { id: ++sequence, sent: performance.now() };
      peer.send(JSON.stringify({ type: 'ping', id: pending.id }));
    }
    peer.onopen = () => {
      if (socket !== peer) return;
      peer.send(JSON.stringify({ type: 'hello', role }));
      ping();
      timer = setInterval(ping, 3000);
      onConnection?.(true);
    };
    peer.onmessage = ({ data }) => {
      if (peer !== socket) return;
      const message = JSON.parse(data);
      if (message.type === 'pong' && pending && message.id === pending.id && Number.isFinite(message.now)) {
        const received = performance.now();
        const sample = { roundTrip: received - pending.sent, offset: message.now - (received + pending.sent) / 2 };
        // A Mac waking from sleep can resume its monotonic clock with a new
        // offset. Discard pre-sleep samples instead of replaying stale time.
        if (offset !== undefined && Math.abs(sample.offset - offset) > Math.max(250, sample.roundTrip)) samples.length = 0;
        samples.push(sample);
        if (samples.length > 6) samples.shift();
        offset = samples.reduce((best, sample) => sample.roundTrip < best.roundTrip ? sample : best).offset;
        pending = undefined;
      } else if (message.type === 'state') {
        state = message.state;
        onState?.(state);
      } else if (message.type === 'error') {
        onError?.(message.message);
      }
    };
    peer.onclose = () => {
      if (socket !== peer) return;
      reset();
      reconnect = setTimeout(connect, 800);
    };
  }
  function reset() {
    clearInterval(timer);
    clearTimeout(reconnect);
    const old = socket;
    socket = state = offset = undefined;
    old?.close();
    onConnection?.(false);
  }
  window.addEventListener('pagehide', reset);
  window.addEventListener('pageshow', connect);
  connect();
  return {
    get state() { return state; },
    position() {
      if (!state || offset === undefined) return null;
      const elapsed = state.status === 'playing' ? Math.max(0, (performance.now() + offset - state.at) / 1000) : 0;
      return Math.max(0, Math.min(state.duration, state.position + elapsed));
    },
    command(action, options = {}) {
      if (socket?.readyState !== WebSocket.OPEN) return;
      socket.send(JSON.stringify({ type: 'command', action, ...options }));
    },
  };
}
