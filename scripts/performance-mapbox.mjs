import { request as httpsRequest } from 'node:https';
import { isMapboxResource, mapboxRelayPrefix, relayMapboxUrl } from '../dev/ommf/mapbox-relay.js';

const requestHeaders = ['accept', 'accept-encoding', 'content-type', 'content-length', 'if-modified-since', 'if-none-match', 'range', 'origin', 'referer'];
const responseHeaders = ['content-type', 'content-length', 'content-encoding', 'cache-control', 'expires', 'etag', 'last-modified', 'vary', 'date', 'accept-ranges', 'content-range', 'retry-after'];
const selectHeaders = (headers, names) => Object.fromEntries(names.filter(name => headers[name] !== undefined).map(name => [name, headers[name]]));

export function performanceMapbox(network) {
  return (request, response, next) => {
    if (!request.url.startsWith(mapboxRelayPrefix)) return next();
    if (!network.acceptsViewer(request)) { response.writeHead(403).end(); return; }
    const upstreamUrl = URL.parse('https://' + request.url.slice(mapboxRelayPrefix.length));
    if (!upstreamUrl || !isMapboxResource(upstreamUrl)) { response.writeHead(404).end(); return; }
    const methods = upstreamUrl.hostname === 'events.mapbox.com' ? ['POST'] : ['GET', 'HEAD'];
    if (!methods.includes(request.method)) { response.writeHead(405, { Allow: methods.join(', ') }).end(); return; }

    function unavailable() {
      if (response.destroyed) return;
      if (response.headersSent) { response.destroy(); return; }
      response.writeHead(502, { 'Cache-Control': 'no-store' }).end();
    }
    const upstream = httpsRequest(upstreamUrl, {
      method: request.method, headers: selectHeaders(request.headers, requestHeaders), signal: AbortSignal.timeout(15000),
    }, incoming => {
      const headers = selectHeaders(incoming.headers, responseHeaders);
      if (incoming.headers.location) {
        const redirect = URL.parse(incoming.headers.location, upstreamUrl);
        if (!redirect || !isMapboxResource(redirect)) { incoming.destroy(); unavailable(); return; }
        headers.location = relayMapboxUrl(redirect.href, '');
      }
      response.writeHead(incoming.statusCode, headers);
      incoming.on('error', unavailable).pipe(response);
    });
    upstream.on('error', unavailable);
    response.once('close', () => upstream.destroy());
    request.pipe(upstream);
  };
}
