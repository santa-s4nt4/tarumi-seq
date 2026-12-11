import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PerformanceRun, NUDGE_METERS, PERFORMANCE_GPS_LIMITS } from '../dev/ommf/performance-run.js';
import { LivePrediction } from '../src/live-prediction.js';
import { LiveTimetable } from '../src/live-timetable.js';
import { timeAtDistance } from '../src/simulation.js';
import { xy, latLon } from '../src/geometry.js';

const read = name => JSON.parse(readFileSync(new URL('../public/data/' + name + '.json', import.meta.url)));
const railway = read('railway-route'), stations = read('stations').stations, timetable = read('timetable-reference');
const now = Date.parse('2026-11-21T12:00:00+09:00');
function courseFor(direction = 'front') {
  const fleet = new LiveTimetable(timetable, railway, stations);
  fleet.at(now);
  return new PerformanceRun(fleet.runs.find(run => run.train.direction === direction));
}
const near = (value, expected) => assert.ok(Math.abs(value - expected) < 0.01, `${value} ≈ ${expected}`);

for (const direction of ['front', 'back']) {
  test(direction + ' recognises a stopped train 25 m from a platform, holds through scatter and releases on departure', () => {
    const course = courseFor(direction), { sign } = course;
    const stop = course.run.stops[1];
    const fix = (meters, speed, elapsed, speedSource = 'device') => {
      const timestamp = now + elapsed;
      course.track({ s: stop.s + sign * meters, speed, speedSource, accuracy: 3, timestamp }, timestamp);
      return course.snapshot(timestamp);
    };
    assert.equal(fix(-25, 8, 0).next.station.arrived, false);
    assert.equal(fix(-26, 0, 1000).next.station.arrived, false);
    const arrived = fix(-25, 0, 2000);
    assert.equal(arrived.next.station.name, stop.name);
    assert.equal(arrived.next.station.arrived, true);
    assert.equal(arrived.next.station.etaSeconds, 0);
    const next = arrived.upcoming.find(event => event.type === 'station' && !event.arrived);
    near(next.etaSeconds, next.t - stop.departureSeconds);
    for (const [elapsed, meters, speed, source] of [[3000, 25, 0.5, 'device'], [4000, 31, 1, 'device'], [5000, -18, 4, 'position-difference']]) {
      const snapshot = fix(meters, speed, elapsed, source);
      near(snapshot.position.s, stop.s);
      assert.equal(snapshot.position.speedKmh, 0);
      assert.equal(snapshot.next.station.arrived, true);
      near(snapshot.upcoming.find(event => event.id === next.id).etaSeconds, next.etaSeconds);
    }
    const leaving = fix(-12, 5, 6000);
    assert.equal(leaving.next.station.name, next.name);
    near(leaving.next.station.etaSeconds, next.etaSeconds);
    assert.equal(leaving.position.speedKmh, 18);
    assert.ok(sign * (course.positionAt(now + 7000).s - stop.s) > 0);
  });

  test(direction + ' recognises the origin and terminus from either side, even without a timetable dwell', () => {
    for (const which of [0, -1]) {
      const course = courseFor(direction), stop = course.run.stops.at(which);
      course.track({ s: stop.s + (which === 0 ? -1 : 1) * course.sign * 25, speed: 0, accuracy: 3, timestamp: now }, now);
      const snapshot = course.snapshot(now);
      assert.equal(snapshot.next.station.name, stop.name);
      assert.equal(snapshot.next.station.arrived, true);
      assert.equal(snapshot.next.station.etaSeconds, 0);
      near(snapshot.position.s, stop.s);
    }
  });

  test(direction + ' accepts stationary fixes alternating across the platform without reversing the train', () => {
    const course = courseFor(direction), gps = new LivePrediction(railway, stations, direction);
    const stop = course.run.stops[1];
    for (const [i, offset] of [24, -24, 22, -23].entries()) {
      const [longitude, latitude] = gps.profile.coordinateAt(stop.s + course.sign * offset);
      const timestamp = now + 100 * i;
      assert.ok(gps.accept({ timestamp, coords: { longitude, latitude, accuracy: 3, speed: 0 } }, timestamp, PERFORMANCE_GPS_LIMITS));
      assert.ok(course.track(gps.fix, timestamp));
      near(course.positionAt(timestamp).s, stop.s);
      assert.equal(course.snapshot(timestamp).next.station.arrived, true);
    }
  });

  test(direction + ' uses the remaining timetable interval despite fluctuating GPS speeds', () => {
    const course = courseFor(direction), { sign } = course;
    const [a, b] = course.run.stops, s = (a.s + b.s) / 2;
    let previous;
    for (const [i, speed] of [1, 15, 0.2, 12, 0, 9].entries()) {
      const time = now + 200 * i;
      course.track({ s: s + sign * i, speed, accuracy: 5, timestamp: time }, time);
      const { next, position } = course.snapshot(time);
      const planned = b.arrivalSeconds - timeAtDistance(course.run, position.s);
      assert.ok(Math.abs(next.station.etaSeconds - planned) <= 3);
      if (previous !== undefined) assert.ok(Math.abs(next.station.etaSeconds - previous) < 1);
      else near(next.station.etaSeconds, planned);
      near(position.speedKmh, speed * 3.6);
      previous = next.station.etaSeconds;
    }
  });

  test(direction + ' keeps moving through GPS corrections received every 100 ms', () => {
    const course = courseFor(direction), { sign } = course, speed = 10;
    const s = (course.startS + course.endS) / 2;
    course.track({ s, speed, timestamp: now, accuracy: 5 }, now);
    let previous = course.positionAt(now + 980).s;
    for (let elapsed = 0; elapsed <= 5000; elapsed += 20) {
      const time = now + 1000 + elapsed;
      if (elapsed % 100 === 0) {
        const before = course.positionAt(time).s;
        // The estimate is initially one second ahead of the measured train.
        course.track({ s: s + sign * speed * elapsed / 1000, speed, timestamp: time, accuracy: 5 }, time);
        near(course.positionAt(time).s, before);
      }
      const position = course.positionAt(time);
      assert.ok(sign * (position.s - previous) >= 0.069);
      assert.equal(position.speed, 36);
      previous = position.s;
    }
    near(previous, s + sign * 50);
  });

  test(direction + ' uses the capture time of a delayed fix to locate the train at display time', () => {
    const course = courseFor(direction), gps = new LivePrediction(railway, stations, direction);
    const s = (course.startS + course.endS) / 2;
    const [longitude, latitude] = gps.profile.coordinateAt(s);
    const position = { timestamp: now - 3600, coords: { longitude, latitude, accuracy: 5, speed: 12 } };
    assert.ok(gps.accept(position, now, PERFORMANCE_GPS_LIMITS));
    assert.ok(course.track(gps.fix, now));
    near(course.positionAt(now).s, s + course.sign * 12 * 3.6);
    near(course.positionAt(now + 2000).s, s + course.sign * 12 * 5.6);
    assert.ok(course.hasFreshGps(now));
    assert.equal(course.hasFreshGps(now + 3100), false);
    const expired = now + PERFORMANCE_GPS_LIMITS.maxAgeMs + 100;
    assert.equal(gps.accept({ ...position, timestamp: now }, expired, PERFORMANCE_GPS_LIMITS), false);
    assert.equal(course.track({ ...gps.fix, timestamp: now }, expired), false);
  });

  test(direction + ' coasts at the measured speed through long gaps and blends back to GPS', () => {
    const course = courseFor(direction), sign = course.sign;
    const s = (course.run.stops[0].s + course.run.stops[1].s) / 2;
    course.track({ s, speed: 10, timestamp: now, accuracy: 5 }, now);
    assert.deepEqual(course.positionAt(now + 30000), { s: s + sign * 300, speed: 36 });

    const received = now + 30500;
    const before = course.positionAt(received).s;
    course.track({ s: s + sign * 240, speed: 12.5, timestamp: now + 30000, accuracy: 5 }, received);
    near(course.positionAt(received).s, before);
    near(course.positionAt(received + 1000).s, s + sign * 258.75);
    const replica = new PerformanceRun(course.run);
    replica.motion = JSON.parse(JSON.stringify(course.motion));
    assert.deepEqual(replica.snapshot(received + 60000), course.snapshot(received + 60000));
    assert.deepEqual(course.positionAt(received + 3600000), { s: course.endS, speed: 0 });
  });

  test(direction + ' corrects either side of a tunnel exit and takes the next fresh fix', () => {
    const course = courseFor(direction), { sign } = course;
    const tunnel = course.run.tunnels[0];
    const exit = sign > 0 ? tunnel.end : tunnel.start;
    course.track({ s: exit - sign * 70, speed: 6, timestamp: now, accuracy: 5 }, now);
    const time = now + 6000;
    assert.equal(course.snapshot(time).position.inTunnel, true);
    assert.ok(course.jump(1, time));
    assert.equal(course.operatorCue.type, 'tunnel_exit');
    assert.equal(course.positionAt(time).s, exit);
    assert.equal(course.snapshot(time).position.inTunnel, false);
    assert.ok(course.jump(-1, time + 800));
    assert.equal(course.operatorCue.type, 'tunnel_enter');
    assert.equal(course.positionAt(time + 800).s, exit - sign * NUDGE_METERS);
    assert.equal(course.snapshot(time + 800).position.inTunnel, true);
    assert.ok(course.nudge(-1, time + 800));
    assert.equal(course.operatorCue, null);
    assert.equal(course.positionAt(time + 800).s, exit - sign * NUDGE_METERS * 2);
    assert.equal(course.track({ s: exit, speed: 9, timestamp: time, accuracy: 5 }, time + 1000), false);
    assert.ok(course.track({ s: exit + sign * 8, speed: 9, timestamp: time + 1100, accuracy: 5 }, time + 1100));
    near(course.positionAt(time + 2100).s, exit + sign * 17);
    assert.equal(course.snapshot(time + 2100).position.inTunnel, false);
  });
}

test('a lateral offset snaps to the track and a rejected outlier does not influence the estimate', () => {
  const course = courseFor(), gps = new LivePrediction(railway, stations);
  const s = (course.run.stops[0].s + course.run.stops[1].s) / 2;
  const at = distance => {
    const [lon, lat] = gps.profile.coordinateAt(distance);
    return xy(lat, lon);
  };
  const [x, y] = at(s), [aheadX, aheadY] = at(s + 1);
  const dx = aheadX - x, dy = aheadY - y, length = Math.hypot(dx, dy);
  function put(offset, timestamp) {
    const location = latLon([x - offset * dy / length, y + offset * dx / length]);
    return gps.accept({ timestamp, coords: { ...location, accuracy: 60, speed: 8 } }, timestamp, PERFORMANCE_GPS_LIMITS);
  }
  assert.ok(put(110, now));
  near(gps.fix.s, s);
  near(gps.fix.offsetMeters, 110);
  course.track(gps.fix, now);
  assert.equal(put(400, now + 1000), false);
  near(course.positionAt(now + 6000).s, s + 48);
});

test('an explicit pause freezes position and countdown; a paused nudge becomes the new starting point', () => {
  const course = courseFor();
  const s = course.run.tunnels[0].start - 90;
  course.track({ s, speed: 10, timestamp: now, accuracy: 5 }, now);
  course.togglePlayback(now + 1000);
  const held = course.snapshot(now + 1000);
  assert.equal(held.position.speedKmh, 0);
  assert.deepEqual(course.snapshot(now + 7000), held);
  assert.ok(course.track({ s: s + 50, speed: 12, timestamp: now + 7000, accuracy: 3 }, now + 7000));
  assert.deepEqual(course.snapshot(now + 7000), held);
  course.nudge(-1, now + 7100);
  assert.deepEqual(course.positionAt(now + 30000), { s: s + 10 - NUDGE_METERS, speed: 0 });
  course.togglePlayback(now + 30000);
  assert.deepEqual(course.positionAt(now + 32000), { s: s + 30 - NUDGE_METERS, speed: 36 });
});

test('resume uses a fresh fix received while paused, including inside a tunnel', () => {
  const course = courseFor(), s = course.run.tunnels[0].start;
  course.track({ s: s - 20, speed: 10, timestamp: now, accuracy: 5 }, now);
  course.togglePlayback(now + 500);
  course.track({ s: s + 1, speed: 4, timestamp: now + 12000, accuracy: 4 }, now + 12000);
  assert.equal(course.positionAt(now + 12100).s, s - 15);
  course.togglePlayback(now + 12100);
  const prediction = course.snapshot(now + 13100);
  near(prediction.position.s, s + 5.4);
  near(prediction.position.speedKmh, 14.4);
  assert.equal(prediction.position.inTunnel, true);
});

test('position differences supply missing speed and a stopped GPS stays stopped until departure', () => {
  const course = courseFor(), gps = new LivePrediction(railway, stations);
  const start = (course.run.stops[0].s + course.run.stops[1].s) / 2;
  function fix(distance, elapsed, speed) {
    const [longitude, latitude] = gps.profile.coordinateAt(start + distance);
    const timestamp = now + elapsed;
    assert.ok(gps.accept({ coords: { longitude, latitude, speed, accuracy: 5 }, timestamp }, timestamp));
    course.track(gps.fix, timestamp);
    return course.snapshot(timestamp).position.speedKmh;
  }
  assert.ok(fix(0, 0, null) > 0);
  assert.equal(course.motion.estimatedSpeed, true);
  near(fix(30, 2000, null), 54);
  assert.equal(fix(45, 3000, 0), 0);
  const stopped = course.positionAt(now + 4000);
  assert.equal(fix(47, 4000, 0), 0);
  assert.deepEqual(course.positionAt(now + 60000), stopped);
  course.togglePlayback(now + 60000);
  near(course.positionAt(now + 63000).s, stopped.s + 45);
});

test('widely spaced fixes without device speed re-establish a measured pace', () => {
  const course = courseFor(), gps = new LivePrediction(railway, stations);
  const start = course.startS + 500;
  for (const seconds of [0, 25]) {
    const timestamp = now + seconds * 1000;
    const [longitude, latitude] = gps.profile.coordinateAt(start + seconds * 6);
    assert.ok(gps.accept({ timestamp, coords: { longitude, latitude, speed: null, accuracy: 5 } }, timestamp, PERFORMANCE_GPS_LIMITS));
    course.track(gps.fix, timestamp);
  }
  near(course.positionAt(now + 30000).speed, 21.6);
  near(course.positionAt(now + 30000).s, start + 180);
});

test('a fresh zero-speed fix can be paused and retains measured zero on resume', () => {
  const course = courseFor();
  const s = course.startS + 100;
  course.track({ s, speed: 0, timestamp: now, accuracy: 3 }, now);
  course.togglePlayback(now + 500);
  assert.equal(course.motion.paused, true);
  course.track({ s: s + 1, speed: 0, timestamp: now + 2000, accuracy: 3 }, now + 2000);
  course.togglePlayback(now + 2500);
  assert.equal(course.motion.paused, false);
  assert.equal(course.positionAt(now + 3500).speed, 0);
  course.track({ s: s + 7, speed: 5, timestamp: now + 4000, accuracy: 3 }, now + 4000);
  near(course.positionAt(now + 10000).s, s + 37);
});
