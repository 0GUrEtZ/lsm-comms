export const DEFAULT_TILE_ASPECT_RATIO = 16 / 9;

export interface VideoGridLayout {
  cols: number;
  rows: number;
  tileWidth: number;
  tileHeight: number;
}

/**
 * Computes an optimal grid (cols x rows) and 16:9 tile dimensions that maximize
 * tile area inside `containerWidth x containerHeight` without stretching tiles
 * into narrow vertical strips or overflowing the viewport.
 */
export function computeVideoGridLayout(
  containerWidth: number,
  containerHeight: number,
  count: number,
  gap = 12,
  targetAspectRatio = DEFAULT_TILE_ASPECT_RATIO,
): VideoGridLayout | null {
  if (count <= 0 || containerWidth <= 0 || containerHeight <= 0) {
    return null;
  }

  let best: VideoGridLayout | null = null;
  let bestArea = -1;

  for (let cols = 1; cols <= count; cols++) {
    const rows = Math.ceil(count / cols);
    const availW = (containerWidth - gap * (cols - 1)) / cols;
    const availH = (containerHeight - gap * (rows - 1)) / rows;
    if (availW <= 0 || availH <= 0) continue;

    let tileW: number;
    let tileH: number;
    if (availW / availH > targetAspectRatio) {
      tileH = availH;
      tileW = availH * targetAspectRatio;
    } else {
      tileW = availW;
      tileH = availW / targetAspectRatio;
    }

    const area = tileW * tileH;
    if (area > bestArea) {
      bestArea = area;
      best = {
        cols,
        rows,
        tileWidth: Math.max(1, Math.floor(tileW)),
        tileHeight: Math.max(1, Math.floor(tileH)),
      };
    }
  }

  return best;
}
