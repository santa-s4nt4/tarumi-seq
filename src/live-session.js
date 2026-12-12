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
    const sampling = this.sampleIntervalMs > 0;
    let lastTimestamp = -Infinity, lastActivity = Date.now(), watchVersion = 0, retryWatchAt = Infinity;
    const receive = position => {
      if (!current()) return;
      if (sampling) {
        if (!Number.isFinite(position.timestamp) || position.timestamp <= lastTimestamp) return;
        lastTimestamp = position.timestamp;
        lastActivity = Date.now();
        retryWatchAt = Infinity;
      }
      this.onFix(position);
    };
    const watch = () => {
      const version = ++watchVersion;
      if (this.watchId !== null) this.geolocation.clearWatch(this.watchId);
      this.watchId = null;
      lastActivity = Date.now();
      retryWatchAt = Infinity;
      const id = this.geolocation.watchPosition(position => {
        if (version === watchVersion) receive(position);
      }, error => {
        if (!current() || version !== watchVersion) return;
        if (error.code === 1) this.stop('denied');
        else {
          if (sampling) retryWatchAt = Math.min(retryWatchAt, Date.now() + 2000);
          this.onStatus(error.code === 3 ? 'timeout' : 'unavailable');
        }
      }, sampling ? { ...options, timeout: 30000 } : options);
      if (current()) this.watchId = id;
      else this.geolocation.clearWatch(id);
    };
    this.onStatus('waiting');
    try {
      watch();
      if (current() && sampling) {
        const pending = new Set();
        const readOptions = { ...options, timeout: 3000 };
        const maxPending = Math.ceil(readOptions.timeout / this.sampleIntervalMs) + 1;
        const sample = () => {
          if (!current()) return;
          // A suspended provider can stay silent on both APIs even after its timeout.
          const now = Date.now();
          if (now >= retryWatchAt || now - lastActivity >= 35000) {
            if (now - lastActivity >= 35000) pending.clear();
            try { watch(); } catch { this.stop('unavailable'); return; }
          }
          // A slow read should not skip the next second. Bound outstanding reads
          // when a permission prompt or a suspended provider delays callbacks.
          if (!current() || pending.size >= maxPending || !this.geolocation.getCurrentPosition) return;
          const request = {};
          pending.add(request);
          try {
            this.geolocation.getCurrentPosition(position => {
              if (pending.delete(request)) receive(position);
            }, error => {
              if (pending.delete(request) && current() && error.code === 1) this.stop('denied');
            }, readOptions);
          } catch {
            pending.delete(request);
          }
        };
        this.sampleTimer = setInterval(sample, this.sampleIntervalMs);
        sample();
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
