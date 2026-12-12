import * as mapboxgl from 'mapbox-gl';
import 'mapbox-gl/dist/mapbox-gl.css';
import { elevatedLineFeature, railLineZOffsetWithClearance, createLineProgress } from './rail-elevation.js';
import { JourneyCamera, cameraEye, FORWARD_ZOOM, BIRD_ZOOM, PHONE_ZOOM_OFFSET } from './journey-camera.js';
import { createLineMap, trainMarkerButton } from './line-map.js';
import { fadeMapTheme } from './theme.js';
import { overviewPadding, overviewRightEdge, easeCamera } from './menu-motion.js';
import { placeOverviewLabels } from './overview-labels.js';
import { turnTowards } from './camera.js';
import { createMapTileCoverage } from './map-tile-coverage.js';

const collection = features => ({ type: 'FeatureCollection', features: features.filter(Boolean) });
export function createJourneyMap({ profile, stations, river, onSelect, firstOverviewStation = 9, keepCachedMap = false, relayMapboxUrl, onError = () => {} }) {
  const fallback = document.getElementById('line-map');
  const line = createLineMap(fallback, profile, stations, river, onSelect, firstOverviewStation);
  const camera = new JourneyCamera();
  const phoneLayout = matchMedia('(max-width:760px), (pointer:coarse) and (max-width:1024px)');
  const progressAt = createLineProgress(profile), mapElement = document.getElementById('map');
  const first = stations.find(station => station.order === firstOverviewStation), last = stations.find(station => station.order === 19);
  const section = profile.section(first.s, last.s);
  let map, ready = false, overview = true, latest, dark = false, previousTime, marker, lastS, lastTheme;
  let paintedS, lastPaintAt = -Infinity, lastStations = -Infinity, mapHeight = 1, visibleHeight = 1, lastDirection;
  const heights = new WeakMap();
  const labelSizes = new Map();
  document.fonts.ready.then(() => labelSizes.clear());
  const stationMarkers = [], tunnelMarkers = [], trainMarkers = new Map();
  let fleet = [], layoutKey, returning;
  // An iPad on the exhibition LAN can reach the Mac even when iPadOS reports no internet.
  const canRequestMap = () => Boolean(relayMapboxUrl) || navigator.onLine;
  let networkFailed = !canRequestMap(), receivedTile = false, nextTerrainCheck = 0;
  const coverage = keepCachedMap && typeof WeakRef === 'function' ? createMapTileCoverage() : null;
  const retryMap = Boolean(coverage || relayMapboxUrl);
  let checkAfter = 0, missingSince, retryMissingMap;
  function drawLineMap() {
    const focus = !overview && latest ? { ...latest.position, run: fleet[0]?.run } : null;
    line.update(fleet, focus, camera.mode);
  }
  function useLineMap() {
    networkFailed = true;
    receivedTile = false;
    if (fallback.hidden) {
      fallback.hidden = false;
      drawLineMap();
    }
  }
  function networkProblem() {
    if (!coverage || !ready) { useLineMap(); return; }
    networkFailed = true;
    receivedTile = false;
  }
  function checkCoverage(now) {
    if (!coverage || !networkFailed || !ready || now < checkAfter) return;
    checkAfter = now + 250;
    const focus = !overview && latest ? profile.coordinateAt(latest.position.s) : map.getCenter();
    const point = mapboxgl.MercatorCoordinate.fromLngLat(focus);
    if (coverage.covers(point, map.getZoom()) && (overview || Number.isFinite(map.queryTerrainElevation(focus)))) {
      missingSince = undefined;
      if (!fallback.hidden) {
        fallback.hidden = true;
        lastS = paintedS = undefined;
        showFleet();
      }
    } else {
      missingSince ??= now;
      if (now - missingSince >= 1000 && fallback.hidden) useLineMap();
    }
  }
  function fit(duration = 0) {
    if (!ready) return;
    map.stop();
    const bounds = new mapboxgl.LngLatBounds();
    for (const point of section) bounds.extend(point);
    map.fitBounds(bounds, { padding: overviewPadding(), pitch: 0, bearing: 0, duration, easing: easeCamera });
  }
  function theme() {
    if (!ready) return;
    map.setConfigProperty('basemap', 'lightPreset', dark ? 'night' : 'day');
    for (const key of ['colorLand', 'colorGreenspace', 'colorCommercial', 'colorEducation', 'colorMedical', 'colorIndustrial']) {
      map.setConfigProperty('basemap', key, dark ? '#18231b' : '#c4c1b0');
    }
    map.setConfigProperty('basemap', 'colorWater', overview ? '#c4dce8' : '#0a84ff');
    map.setPaintProperty('contours', 'line-color', dark ? '#bfffcc' : '#56655b');
  }
  function terrainHeight(lon, lat) { return map.queryTerrainElevation([lon, lat], { exaggerated: false }); }
  function altitude(m, s) {
    const location = m.getLngLat(), ground = terrainHeight(location.lng, location.lat);
    const value = profile.elevationAt(s) + 1 - ground;
    if (Number.isFinite(ground) && Math.abs(value - (heights.get(m) ?? Infinity)) > 0.001) {
      m.setAltitude(value); heights.set(m, value);
    }
  }
  function sizeOverview() {
    const width = parseFloat(getComputedStyle(mapElement).getPropertyValue('--overview-line-width'));
    for (const id of ['overview-route', 'overview-river']) {
      if (map.getPaintProperty(id, 'line-width') !== width) map.setPaintProperty(id, 'line-width', width);
    }
    for (const station of stationMarkers) {
      const element = station.marker.getElement();
      if (!element.hidden) station.marker.setOffset([-element.querySelector('.station-tick').offsetWidth / 2, 0]);
    }
  }
  function overviewLayers() {
    labelSizes.clear();
    mapElement.dataset.overview = String(overview);
    if (!ready) return;
    for (const id of ['route', 'travelled', 'river', 'bridges', 'tunnels', 'tunnel-halo']) map.setLayoutProperty(id, 'visibility', overview ? 'none' : 'visible');
    map.setLayoutProperty('overview-route', 'visibility', overview ? 'visible' : 'none');
    map.setLayoutProperty('overview-river', 'visibility', overview ? 'visible' : 'none');
    for (const station of stationMarkers) {
      station.marker.getElement().hidden = overview && station.order < firstOverviewStation;
      if (overview) { station.marker.setAltitude(0); heights.delete(station.marker); }
      else station.marker.setOffset([-14, 0]);
    }
    if (overview) sizeOverview();
    if (overview) for (const portal of tunnelMarkers) portal.marker.getElement().hidden = true;
    theme();
  }
  function animate(now) {
    requestAnimationFrame(animate);
    const elapsed = previousTime ? Math.min(80, now - previousTime) : 16; previousTime = now;
    if (retryMap && networkFailed && !fallback.hidden && !document.hidden && canRequestMap()) retryMissingMap?.(now);
    if (!ready || document.hidden) return;
    checkCoverage(now);
    if (overview || !latest) return;
    if (!fallback.hidden) {
      // Give the terrain map an occasional new viewport to fetch on a LAN
      // that stays connected while its internet uplink is down.
      if ((!coverage && !canRequestMap()) || now < nextTerrainCheck) return;
      nextTerrainCheck = now + 2000;
    }
    const p = latest.position;
    if (lastS !== undefined && Math.abs(p.s - lastS) > 200) camera.reset();
    const moved = p.s !== lastS;
    camera.zoomOffset = phoneLayout.matches ? PHONE_ZOOM_OFFSET : 0;
    const view = camera.at({ profile, s: p.s, direction: latest.direction, height: visibleHeight,
      sampleElevation: terrainHeight, now, elapsed });
    // A temporarily taller drawing buffer is clipped around the visible map.
    // Preserve its apparent zoom while the timeline changes the visible height.
    view.radius *= mapHeight / visibleHeight;
    const eye = cameraEye(view, view.radius);
    const free = map.getFreeCameraOptions();
    const target = mapboxgl.MercatorCoordinate.fromLngLat([eye.longitude, eye.latitude], eye.altitude);
    if (returning && now < returning.end) {
      const t = easeCamera(1 - (returning.end - now) / returning.duration);
      const focus = mapboxgl.MercatorCoordinate.fromLngLat(view.center, view.elevation + 1), from = returning.focus;
      const targetRadius = view.radius * focus.meterInMercatorCoordinateUnits() / mapHeight;
      const radiusPerPixel = Math.exp(Math.log(returning.radiusPerPixel) + (Math.log(targetRadius) - Math.log(returning.radiusPerPixel)) * t);
      const radius = radiusPerPixel * mapHeight;
      // Reduce the remaining offset with the viewing distance, keeping the
      // train in frame instead of sweeping sideways at the end of the zoom.
      const centerT = 1 - Math.min(1, radiusPerPixel / returning.radiusPerPixel) * (1 - t);
      const pitch = returning.pitch + (view.pitch - returning.pitch) * t, bearing = turnTowards(returning.bearing, view.bearing, t);
      const horizontal = radius * Math.sin(pitch * Math.PI / 180);
      const position = new mapboxgl.MercatorCoordinate(from.x + (focus.x - from.x) * centerT - Math.sin(bearing * Math.PI / 180) * horizontal,
        from.y + (focus.y - from.y) * centerT + Math.cos(bearing * Math.PI / 180) * horizontal,
        from.z + (focus.z - from.z) * centerT + radius * Math.cos(pitch * Math.PI / 180));
      const ll = position.toLngLat(), ground = terrainHeight(ll.lng, ll.lat);
      if (Number.isFinite(ground) && position.toAltitude() < ground + 20) position.z = mapboxgl.MercatorCoordinate.fromLngLat(ll, ground + 20).z;
      map.setPadding(Object.fromEntries(Object.entries(returning.padding).map(([key, value]) => [key, value * (1 - t)])));
      free.position = position; free.setPitchBearing(pitch, bearing);
    } else {
      if (returning) map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 });
      returning = null; free.position = target; free.setPitchBearing(view.pitch, view.bearing);
    }
    // Terrain tile loading can adjust Mapbox's camera even while paused.
    // Reapply the intended pose to keep the rail position at the centre.
    map.setFreeCameraOptions(free);
    marker.getElement().classList.toggle('tracking-center', !returning);
    // Both the camera and marker target the track altitude, not the mountain's
    // surface. This prevents the train drifting upward as ground height changes.
    if (moved) marker.setLngLat(view.center);
    altitude(marker, p.s);
    if (marker.getElement().hidden) marker.getElement().hidden = false;
    const mode = camera.targetBird ? 'bird' : 'normal';
    const zoom = ((camera.targetBird ? BIRD_ZOOM : FORWARD_ZOOM) + camera.zoomOffset).toString();
    if (mapElement.dataset.camera !== mode || mapElement.dataset.zoom !== zoom) { mapElement.dataset.camera = mode; mapElement.dataset.zoom = zoom; }
    if (lastDirection !== latest.direction) {
      for (const portal of tunnelMarkers) {
        const entrance = portal.start === (latest.direction === 'front'), element = portal.marker.getElement();
        element.classList.toggle('exit', !entrance); element.classList.toggle('entrance', entrance);
        element.dataset.target = entrance ? 'entrance' : 'exit';
        element.setAttribute('aria-label', `${portal.name} ${entrance ? '入口' : '出口'}`);
        element.querySelector('.tunnel-marker-label').hidden = !entrance;
      }
      lastDirection = latest.direction;
      paintedS = undefined;
    }
    if (now - lastStations >= 250) {
      for (const station of stationMarkers) {
        const element = station.marker.getElement(), hidden = Math.abs(station.s - p.s) > 2200;
        if (element.hidden !== hidden) element.hidden = hidden;
        element.classList.toggle('next-station', station.name === latest.next?.station?.name);
        if (!hidden) altitude(station.marker, station.s);
      }
      for (const portal of tunnelMarkers) {
        const element = portal.marker.getElement(), hidden = Math.abs(portal.s - p.s) > 1600;
        if (element.hidden !== hidden) element.hidden = hidden;
      }
      lastStations = now;
    }
    if (p.s !== paintedS && (paintedS === undefined || now - lastPaintAt >= 64)) {
      const progress = progressAt(p.s);
      // Trim the untravelled portion of the shared, immutable line source.
      // https://docs.mapbox.com/style-spec/reference/layers/#line-trim-offset
      map.setPaintProperty('travelled', 'line-trim-offset', latest.direction === 'front' ? [progress, 1] : [0, progress]);
      paintedS = p.s;
      lastPaintAt = now;
    }
    lastS = p.s;
  }
  function showFleet() {
    if (!ready) return;
    for (const [run, item] of trainMarkers) if (!overview || !fleet.some(item => item.run === run)) { item.remove(); trainMarkers.delete(run); }
    if (!overview) return;
    const trainScreens = [];
    for (const { run, longitude, latitude } of fleet) {
      const s = profile.project(longitude, latitude).s;
      if (s < first.s - 1 || s > last.s + 1) { trainMarkers.get(run)?.remove(); trainMarkers.delete(run); continue; }
      let item = trainMarkers.get(run);
      if (!item) {
        const button = trainMarkerButton(run, onSelect); button.className = `overview-train ${run.train.direction}`;
        item = new mapboxgl.Marker({ element: button, anchor: 'center' })
          .setLngLat([longitude, latitude]).addTo(map); trainMarkers.set(run, item);
      } else item.setLngLat([longitude, latitude]);
      const point = map.project([longitude, latitude]);
      const button = item.getElement();
      trainScreens.push({ x: point.x - button.offsetWidth / 2, y: point.y - button.offsetHeight / 2, width: button.offsetWidth, height: button.offsetHeight });
    }
    const rightEdge = overviewRightEdge(mapElement.clientWidth);
    const labels = placeOverviewLabels(stationMarkers.filter(station => station.order >= firstOverviewStation).map(station => {
      const element = station.marker.getElement(), point = map.project(profile.coordinateAt(station.s));
      if (!labelSizes.has(station)) {
        const name = element.querySelector('.station-marker-name');
        labelSizes.set(station, { width: name.offsetWidth, height: name.offsetHeight });
      }
      const gap = element.querySelector('.station-tick').offsetWidth / 2 + 6;
      return { element, ...point, ...labelSizes.get(station), leftGap: gap, rightGap: gap };
    }), trainScreens, rightEdge);
    for (const label of labels) label.element.classList.toggle('overview-label-left', label.left);
  }
  try {
    const accessToken = import.meta.env.VITE_MAPBOX_ACCESS_TOKEN;
    if (!accessToken) throw new Error('地図のアクセストークンが未設定です');
    const style = 'mapbox://styles/mapbox/standard';
    const config = { basemap: { theme: 'monochrome', show3dObjects: false, showPlaceLabels: false, showPointOfInterestLabels: false, showTransitLabels: false, showRoadLabels: false } };
    let probeUrl, checking = false, retryAt = 0, retryDelay = 2500;
    map = new mapboxgl.Map({ container: 'map', accessToken, center: [136.64, 35.5], zoom: 10, projection: 'mercator', interactive: false, maxPitch: 80,
      ...(coverage ? { minTileCacheSize: 48 } : {}),
      ...(retryMap ? { transformRequest(url, type) {
        const target = relayMapboxUrl ? relayMapboxUrl(url) : url;
        if (url.startsWith('https://') && (type === 'Tile' || (!probeUrl && (type === 'Style' || type === 'Source')))) probeUrl = target;
        return { url: target };
      } } : {}),
      style, config, attributionControl: { compact: true, customAttribution: '路線・駅・河川 © OpenStreetMap contributors · 駅周辺標高: 国土地理院の標高データを加工' } });
    function installLayers() {
      marker?.remove();
      for (const item of stationMarkers.splice(0)) item.marker.remove();
      for (const item of tunnelMarkers.splice(0)) item.marker.remove();
      for (const item of trainMarkers.values()) item.remove();
      trainMarkers.clear();
      lastS = paintedS = lastDirection = undefined;
      ready = true; fallback.hidden = canRequestMap() && !networkFailed; mapHeight = map.getCanvas().clientHeight;
      map.addSource('dem', { type: 'raster-dem', url: 'mapbox://mapbox.mapbox-terrain-dem-v1', tileSize: 512, maxzoom: 14 });
      // Use metres consistently for terrain, rail/bridge lines and the camera.
      map.setTerrain({ source: 'dem', exaggeration: 1 });
      map.addSource('topography', { type: 'vector', url: 'mapbox://mapbox.mapbox-terrain-v2' });
      map.addLayer({ id: 'contours', type: 'line', slot: 'middle', source: 'topography', 'source-layer': 'contour', paint: { 'line-color': '#56655b', 'line-opacity': 0.45, 'line-width': 0.6, 'line-emissive-strength': 1 } });
      map.addSource('river', { type: 'geojson', data: collection([{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: river } }]) });
      map.addLayer({ id: 'river', type: 'line', slot: 'top', source: 'river', paint: { 'line-color': '#0a84ff', 'line-width': 6, 'line-emissive-strength': 1 } });
      map.addLayer({ id: 'overview-river', type: 'line', slot: 'top', source: 'river',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#75bee5', 'line-opacity': 0.55, 'line-width': 6, 'line-emissive-strength': 1 } });
      const geometry = {
        route: collection([elevatedLineFeature(profile, profile.railway.coordinates)]), travelled: null,
        bridges: collection(profile.railway.bridges.map(item => elevatedLineFeature(profile, profile.section(item.start, item.end)))),
        tunnels: collection(profile.railway.tunnels.map(item => elevatedLineFeature(profile, profile.section(item.start, item.end)))),
      };
      for (const [id, data] of Object.entries(geometry)) {
        if (data) map.addSource(id, { type: 'geojson', data, lineMetrics: true });
        if (id === 'tunnels') map.addLayer({ id: 'tunnel-halo', type: 'line', slot: 'top', source: 'tunnels',
          layout: { 'line-cap': 'round', 'line-join': 'round', 'line-elevation-reference': 'sea', 'line-z-offset': railLineZOffsetWithClearance(1), 'line-elevation-ground-scale': 1 },
          paint: { 'line-color': '#331e19', 'line-width': 18, 'line-emissive-strength': 1, 'line-occlusion-opacity': 0.1 } });
        map.addLayer({ id, type: 'line', slot: 'top', source: id === 'travelled' ? 'route' : id, layout: { 'line-elevation-reference': 'sea',
          'line-z-offset': railLineZOffsetWithClearance(id === 'bridges' ? 1.5 : 1), 'line-elevation-ground-scale': 1 },
        paint: { 'line-color': id === 'bridges' ? '#6e3f22' : id === 'travelled' ? '#bfffcc' : '#00ff5b',
          'line-width': id === 'bridges' ? 8 : id === 'tunnels' ? 13 : 5, 'line-emissive-strength': 1, 'line-occlusion-opacity': 0.25,
          ...(id === 'travelled' ? { 'line-trim-offset': [0, 1] } : {}),
          ...(id === 'tunnels' ? { 'line-dasharray': [0.7, 0.7] } : {}) } });
      }
      map.addSource('overview-route', { type: 'geojson', data: collection([{type:'Feature',properties:{},geometry:{type:'LineString',coordinates:section}}]) });
      map.addLayer({ id:'overview-route',type:'line',slot:'top',source:'overview-route',paint:{'line-color':'#00ff5b','line-width':6,'line-emissive-strength':1} });
      const element = document.createElement('div'); element.className = 'current-marker'; element.innerHTML = '<span></span>';
      element.setAttribute('aria-label', '列車の現在地'); element.hidden = true;
      marker = new mapboxgl.Marker({ element, occludedOpacity: 0.25 }).setLngLat(profile.coordinateAt(0)).addTo(map);
      for (const station of stations) {
        const element = document.createElement('div'); element.className = 'station-marker';
        element.dataset.station = station.order;
        element.classList.toggle('section-endpoint', station.order === firstOverviewStation || station.order === 19);
        const tick = document.createElement('span'); tick.className = 'station-tick'; tick.setAttribute('aria-hidden', 'true');
        const label = document.createElement('span'); label.className = 'station-marker-name'; label.textContent = station.name;
        const roman = document.createElement('small'); roman.className = 'station-romaji'; roman.textContent = station.romaji;
        label.append(roman);
        element.append(tick, label);
        stationMarkers.push({ ...station, marker: new mapboxgl.Marker({ element, anchor: 'left', offset: [-14, 0], occludedOpacity: 0.2 })
          .setLngLat(profile.coordinateAt(station.s)).addTo(map) });
      }
      for (const tunnel of profile.railway.tunnels) for (const start of [true, false]) {
        const s = start ? tunnel.start : tunnel.end, element = document.createElement('div');
        const location = profile.coordinateAt(s);
        const world = mapboxgl.MercatorCoordinate.fromLngLat(location, profile.elevationAt(s) + 1);
        element.className = 'tunnel-marker'; element.hidden = true; element.dataset.tunnel = tunnel.id;
        element.innerHTML = '<span class="tunnel-portal">∩</span><span class="tunnel-marker-label"></span>';
        element.querySelector('.tunnel-marker-label').textContent = tunnel.name;
        tunnelMarkers.push({ s, start, world, name: tunnel.name, marker: new mapboxgl.Marker({ element, anchor: 'bottom', occludedOpacity: 0.2 })
          .setLngLat(location).addTo(map) });
      }
      // Standard draws low pitches with an orthographic camera. DOM Marker
      // uses perspective even there. Use the drawn frame for portal positions
      // and keep Marker for its terrain occlusion and opacity.
      map.addLayer({ id: 'tunnel-label-anchors', type: 'custom', renderingMode: '3d', slot: 'top',
        render(_gl, matrix) {
          if (overview || !fallback.hidden) return;
          const width = mapElement.clientWidth, height = mapElement.clientHeight;
          for (const { marker, world: { x, y, z } } of tunnelMarkers) {
            const element = marker.getElement();
            if (element.hidden) continue;
            const w = matrix[3] * x + matrix[7] * y + matrix[11] * z + matrix[15];
            if (w <= 0) { element.style.removeProperty('--portal-screen'); continue; }
            const clipX = matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12];
            const clipY = matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13];
            const left = (1 + clipX / w) * width / 2, top = (1 - clipY / w) * height / 2;
            element.style.setProperty('--portal-screen', `translate(${left}px,${top}px)`);
          }
        } });
      overviewLayers(); if (overview) fit(); showFleet();
    }
    map.once('load', installLayers);
    // A parked camera need not request another tile after a failed request.
    // Keep its cache intact during an outage. Retry the style only once the
    // actual Mapbox endpoint answers and the current view still needs data.
    retryMissingMap = async now => {
      if (!retryAt) retryAt = now + retryDelay;
      if (!probeUrl || checking || now < retryAt) return;
      checking = true;
      retryAt = now + retryDelay;
      retryDelay = Math.min(15000, retryDelay * 2);
      try {
        const response = await fetch(probeUrl, { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(3000) });
        if (!response.ok || fallback.hidden || !canRequestMap()) return;
        if (ready) {
          ready = false;
          map.once('style.load', installLayers);
        }
        map.setStyle(style, { config, diff: false });
      } catch { /* Keep rendering the local line map and retry with backoff. */ }
      finally { checking = false; }
    };
    // DEM detail changes during rendering, independently of the train clock.
    // Keep each visible portal at the same sea-level height as its tunnel line.
    map.on('render', () => {
      if (!ready || overview || !fallback.hidden) return;
      for (const portal of tunnelMarkers) if (!portal.marker.getElement().hidden) altitude(portal.marker, portal.s);
    });
    map.on('error', ({ error, tile }) => {
      if (!ready || !canRequestMap() || tile || error?.status === 0 || error?.status >= 500 ||
          /network|fetch|load failed|connection|internet/i.test(error?.message)) {
        networkProblem();
        onError();
      }
    });
    window.addEventListener('offline', networkProblem);
    window.addEventListener('online', () => {
      if (retryMap) {
        retryDelay = 2500;
        retryAt = performance.now() + 500;
        map.triggerRepaint();
      } else if (!ready) map.setStyle(style, { config, diff: false });
      else map.triggerRepaint();
    });
    map.on('sourcedata', event => {
      coverage?.observe(event);
      const { source, sourceDataType, tile } = event;
      if (networkFailed && canRequestMap() && source && source.type !== 'geojson' && sourceDataType !== 'error' && tile?.state === 'loaded') receivedTile = true;
    });
    map.on('idle', () => {
      if (!ready || !networkFailed || !receivedTile || !canRequestMap() || !map.areTilesLoaded()) return;
      if (coverage) {
        // An errored tile also counts as "loaded" for areTilesLoaded().
        // Let the focal area's actual coverage decide when to leave the line map.
        if (!fallback.hidden || missingSince !== undefined) return;
        retryDelay = 2500;
        retryAt = 0;
      }
      networkFailed = false;
      fallback.hidden = true;
      camera.reset();
      lastS = paintedS = undefined;
      showFleet();
    });
    new ResizeObserver(([entry]) => {
      labelSizes.clear(); mapHeight = entry.contentRect.height; map.resize();
      if (ready && overview) { sizeOverview(); if (!map.isMoving()) fit(); }
    }).observe(mapElement);
    new ResizeObserver(([entry]) => { visibleHeight = Math.max(1, entry.contentRect.height); }).observe(mapElement.parentElement);
  } catch { fallback.hidden = false; onError(); }
  requestAnimationFrame(animate);
  return {
    get usingLineMap() { return !fallback.hidden; },
    setPrediction(prediction) { latest = prediction; },
    update(prediction, trains = []) {
      latest = prediction; fleet = trains;
      if (!fallback.hidden) drawLineMap();
      else showFleet();
    },
    setOverview(value, duration = 0) {
      if (!value && !overview) return;
      const nextLayout = JSON.stringify(overviewPadding());
      if (overview === value && (!value || layoutKey === nextLayout)) return;
      const changed = overview !== value; overview = value; layoutKey = nextLayout; lastS = undefined; lastStations = -Infinity;
      line.setOverview(value, duration); mapElement.dataset.overview = String(value);
      if (!fallback.hidden) drawLineMap();
      if (ready) {
        map.stop(); map.resize(); mapHeight = map.getCanvas().clientHeight;
        if (value) marker.getElement().hidden = true;
        if (value) { returning = null; fit(duration); paintedS = undefined; }
        else if (changed) {
          const free = map.getFreeCameraOptions(), pitch = map.getPitch(), bearing = map.getBearing();
          const elevation = terrainHeight(map.getCenter().lng, map.getCenter().lat) ?? 0;
          const z = mapboxgl.MercatorCoordinate.fromLngLat(map.getCenter(), elevation + 1).z;
          const radius = Math.max(1e-10, (free.position.z - z) / Math.cos(pitch * Math.PI / 180));
          const horizontal = radius * Math.sin(pitch * Math.PI / 180);
          const focus = { x: free.position.x + Math.sin(bearing * Math.PI / 180) * horizontal,
            y: free.position.y - Math.cos(bearing * Math.PI / 180) * horizontal, z };
          returning = duration ? { focus, radiusPerPixel: radius / mapHeight, padding: map.getPadding(), pitch, bearing, end: performance.now() + duration, duration } : null;
          if (!duration) map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 });
        }
        overviewLayers();
        showFleet();
      }
    },
    setMode(mode) { camera.setMode(mode); },
    reset() { camera.reset(); lastS = paintedS = undefined; lastStations = -Infinity; },
    setDark(value) { dark = value; if (lastTheme === value) return; lastTheme = value; if (ready) { if (overview || returning) theme(); else fadeMapTheme(map, theme, { stationaryOnly: true }); } },
  };
}
