// Geolocation is requested only after an explicit Start action. A generation
// token prevents late permission/fix callbacks from restarting a stopped run.
export class LiveSession {
  constructor({ onFix, onStatus, sampleIntervalMs = 0, geolocation = navigator.geolocation, wakeLock = navigator.wakeLock, secure = window.isSecureContext }) {
    Object.assign(this, { onFix, onStatus, sampleIntervalMs, geolocation, wakeLock, secure });
    this.active = false; this.generation = 0; this.watchId = null; this.lock = null;
  }
  async start() {
    if (this.active) return;
    if (!this.secure) { this.onStatus('insecure'); return; }
    if (!this.geolocation) { this.onStatus('unsupported'); return; }
    this.active = true;
    const generation = ++this.generation;
    const current = () => this.active && generation === this.generation;
    const options = { enableHighAccuracy: true, maximumAge: 0, timeout: 10000 };
    let lastTimestamp = -Infinity;
    const receive = position => {
      if (!current()) return;
      if (this.sampleIntervalMs > 0) {
        if (!Number.isFinite(position.timestamp) || position.timestamp <= lastTimestamp) return;
        lastTimestamp = position.timestamp;
      }
      this.onFix(position);
    };
    this.onStatus('waiting');
    try {
      const id = this.geolocation.watchPosition(receive, error => {
        if (!current()) return;
        if (error.code === 1) this.stop('denied');
        else this.onStatus(error.code === 3 ? 'timeout' : 'unavailable');
      }, options);
      if (current()) this.watchId = id;
      else this.geolocation.clearWatch(id);
      if (current() && this.sampleIntervalMs > 0 && this.geolocation.getCurrentPosition) {
        let pending = false;
        this.sampleTimer = setInterval(() => {
          if (pending || !current()) return;
          pending = true;
          this.geolocation.getCurrentPosition(position => {
            pending = false;
            receive(position);
          }, error => {
            pending = false;
            if (current() && error.code === 1) this.stop('denied');
          }, options);
        }, this.sampleIntervalMs);
      }
    } catch { this.stop('unavailable'); return; }
    if (!this.active || generation !== this.generation) return;
    try {
      const lock = await this.wakeLock?.request('screen');
      if (!lock) return;
      if (!this.active || generation !== this.generation) await lock.release();
      else this.lock = lock;
    } catch { /* Screen wake lock is optional; GPS remains usable. */ }
  }
  stop(reason = 'stopped') {
    this.active = false; this.generation++;
    clearInterval(this.sampleTimer);
    if (this.watchId !== null) this.geolocation?.clearWatch(this.watchId);
    this.watchId = null;
    const lock = this.lock; this.lock = null;
    if (lock) Promise.resolve(lock.release()).catch(() => {});
    this.onStatus(reason);
  }
}
