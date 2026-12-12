export const mapboxRelayPrefix = '/performance/mapbox/';

export function isMapboxResource(url) {
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  if (url.hostname === 'events.mapbox.com') return url.pathname === '/events/v2';
  if (/^[a-d]\.tiles\.mapbox\.com$/.test(url.hostname)) return url.pathname.startsWith('/v4/');
  return url.hostname === 'api.mapbox.com' &&
    /^\/(?:v4\/|(?:styles|fonts|models|raster|rasterarrays|3dtiles)\/v1\/|mapbox-gl-js\/|map-sessions\/v1\/?$)/.test(url.pathname);
}

export function relayMapboxUrl(url, origin) {
  if (!url.startsWith('https://')) return url;
  const upstream = new URL(url);
  return isMapboxResource(upstream) ? origin + mapboxRelayPrefix + upstream.host + upstream.pathname + upstream.search : url;
}

export function useViewerMapboxRelay() {
  const relay = url => relayMapboxUrl(url, location.origin);
  // GL's session and usage requests bypass its resource transform. Keep the
  // SDK's own requests, including the per-map SKU, on the same wired link.
  // This module is installed only in the read-only performance iframe.
  const pageFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const target = relay(url);
    if (url === target) return pageFetch(input, init);
    const request = new Request(input, init);
    return pageFetch(target, {
      method: request.method, headers: request.headers, signal: request.signal,
      cache: request.cache, credentials: 'omit', referrerPolicy: request.referrerPolicy,
      body: request.method === 'POST' ? await request.arrayBuffer() : undefined,
    });
  };
  return relay;
}
