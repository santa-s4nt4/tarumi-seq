// The Standard basemap and the locally drawn railway have independent sources.
// Remember which basemap tiles GL still has without retaining their GPU buffers.
export function createMapTileCoverage() {
  const tiles = new Map();
  return {
    observe({ source, sourceId, sourceCacheId, tile }) {
      if (source?.type !== 'vector' || sourceId === 'topography' || tile?.state !== 'loaded' ||
          sourceCacheId?.startsWith('symbol:') || sourceCacheId?.startsWith('fill-extrusion:')) return;
      const key = tile.tileID.key;
      tiles.delete(key);
      tiles.set(key, new WeakRef(tile));
      if (tiles.size > 256) tiles.delete(tiles.keys().next().value);
    },
    covers(point, zoom) {
      for (const [key, ref] of tiles) {
        const tile = ref.deref();
        if (!tile || tile.state === 'unloaded') { tiles.delete(key); continue; }
        if (tile.uses === 0 || !['loaded', 'reloading', 'expired'].includes(tile.state)) continue;
        const { canonical: { z, x, y }, overscaledZ } = tile.tileID;
        // GL can draw a lower-resolution parent while the detailed tile loads.
        // A distant overview tile is insufficient at driving zoom.
        if (overscaledZ >= Math.floor(zoom) - 2 && x === Math.floor(point.x * 2 ** z) &&
            y === Math.floor(point.y * 2 ** z)) return true;
      }
      return false;
    },
  };
}
