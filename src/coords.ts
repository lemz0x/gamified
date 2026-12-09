/**
 * Tile coordinates on the 1920×1080 OBS canvas.
 *
 * These map each guest "seat" to the on-screen rectangle their VDO.Ninja
 * Browser Source occupies inside the producer's existing OBS scenes. The
 * overlay route uses them as the spawn box for emoji floats and as the
 * target for STFU / MIC DROP card animations.
 *
 * Defaults below were measured directly from the producer's scene file
 * (see AGENTS.md). Calibration mode in the
 * producer panel can override any of them at runtime; overrides are
 * persisted per-machine in localStorage on the overlay browser source's
 * computer (see {@link loadCalibratedTiles}).
 */

export type SeatId = "L1" | "L2" | "L3" | "R1" | "R2" | "R3";

/** Canonical seat order (matches the 6-guest grid: L1..L3 left, R1..R3 right). */
export const SEAT_ORDER: readonly SeatId[] = ["L1", "L2", "L3", "R1", "R2", "R3"];

/**
 * Seats that exist per layout. The 4-guest OBS scene collection is a 2×2
 * arrangement: 2 cams stacked left (L1 top, L2 bottom), 2 stacked right
 * (R1 top, R2 bottom). Seat numbering (`?seat=1..N`) maps onto these in
 * order, identical to the OBS source names Guest1..Guest4 Cam.
 */
export const LAYOUT_SEATS: Record<GuestLayout, readonly SeatId[]> = {
  "6": SEAT_ORDER,
  "4": ["L1", "L2", "R1", "R2"],
};

export type GuestLayout = "4" | "6";

/** Resolves the `?layout=` URL param. Absent/invalid → default six-guest layout. */
export function resolveLayout(raw: string | null): GuestLayout {
  return raw === "4" ? "4" : "6";
}

export interface Tile {
  /** Left edge in pixels on the 1920-wide canvas. */
  x: number;
  /** Top edge in pixels on the 1080-tall canvas. */
  y: number;
  /** Tile width in pixels. */
  w: number;
  /** Tile height in pixels. */
  h: number;
}

export type TileMap = Record<SeatId, Tile>;

/**
 * Default tile coordinates for the six guest seats (1920×1080 canvas).
 * Authoritative defaults — change here only if the producer's OBS scene
 * geometry actually changes. Per-machine tweaks belong in localStorage
 * via the producer panel's calibration mode.
 */
export const TILES: TileMap = {
  L1: { x: 94, y: 53, w: 280, h: 280 }, // top-left      — Guest 1 (Tony)
  L2: { x: 94, y: 382, w: 280, h: 280 }, // middle-left   — Guest 2 (Gnoc)
  L3: { x: 94, y: 717, w: 280, h: 280 }, // bottom-left   — Guest 3 (Matthew)
  R1: { x: 1544, y: 53, w: 280, h: 280 }, // top-right     — Guest 4 (Chris)
  R2: { x: 1545, y: 385, w: 280, h: 280 }, // middle-right  — Guest 5 (Kohji)
  R3: { x: 1544, y: 719, w: 280, h: 280 }, // bottom-right  — Guest 6 (Wills)
};

/**
 * Default 4-guest tile coordinates (1920×1080 canvas).
 *
 * Measured from the producer's "Gamified (4 guests)" OBS scene collection
 * export (all 8 scenes verified identical): Guest1..Guest4 Cam browser
 * sources, 1080×1080 published square, scale 0.3241, align top-left, no
 * crop → 350×350 on canvas, 2×2 arrangement. Same authoring rules as the
 * 6-guest map above — only re-measure if the 4-guest OBS scene geometry
 * actually changes. Measured 2026-09-16.
 */
export const TILES_4: TileMap = {
  L1: { x: 62, y: 139, w: 350, h: 350 }, // top-left      — Guest1 Cam
  L2: { x: 62, y: 586, w: 350, h: 350 }, // bottom-left   — Guest2 Cam
  R1: { x: 1509, y: 140, w: 350, h: 350 }, // top-right     — Guest3 Cam
  R2: { x: 1508, y: 587, w: 350, h: 350 }, // bottom-right  — Guest4 Cam
  // L3/R3 do not exist in the 4-guest layout (no cam source there). The
  // map stays full-universe for type safety, but LAYOUT_SEATS["4"] never
  // includes them, so nothing paints or targets these entries.
  L3: TILES.L3,
  R3: TILES.R3,
};

/** Tile defaults per layout. */
export const LAYOUT_TILES: Record<GuestLayout, TileMap> = {
  "6": TILES,
  "4": TILES_4,
};

/**
 * Which set's OBS geometry the underlay paints against, from `?set=`.
 * "classic" is the set above (default, so existing scene collections are
 * untouched). "r5" is the Nov 2026 set refresh, which lives in its own OBS
 * scene collection whose Underlay URLs carry `&set=r5`; both collections can
 * be kept side by side and switched between on the same machine.
 */
export type TileSet = "classic" | "r5";

/** Resolves the `?set=` URL param. Absent/unknown → "classic". */
export function resolveTileSet(raw: string | null): TileSet {
  return raw === "r5" ? "r5" : "classic";
}

/**
 * Six-guest tiles for the round 5 set (Nov 2026): 1080×1080 cam sources at
 * scale 0.2778 → 300×300, columns x 84 / 1536, rows y 26 / 366 / 706, read
 * from the round 5 OBS plates. The four-guest geometry did not change.
 */
export const TILES_R5: TileMap = {
  L1: { x: 84, y: 26, w: 300, h: 300 }, // top-left
  L2: { x: 84, y: 366, w: 300, h: 300 }, // middle-left
  L3: { x: 84, y: 706, w: 300, h: 300 }, // bottom-left
  R1: { x: 1536, y: 26, w: 300, h: 300 }, // top-right
  R2: { x: 1536, y: 366, w: 300, h: 300 }, // middle-right
  R3: { x: 1536, y: 706, w: 300, h: 300 }, // bottom-right
};

/** Tile defaults per set and layout. */
export const SET_TILES: Record<TileSet, Record<GuestLayout, TileMap>> = {
  classic: LAYOUT_TILES,
  r5: { "6": TILES_R5, "4": TILES_4 },
};

/** localStorage key used by the overlay route + calibration mode. */
export const TILES_STORAGE_KEY = "gamified.tiles.calibrated.v1";

/**
 * Sam's host-cam tile (1920×1080 canvas). His source is a 1920x1080
 * chroma-keyed VDO.Ninja browser source scaled 0.4688 into a 16:9 box at
 * bottom-center. Measured from the producer's Gamified_master scene JSON
 * (Sep 30 2026); same localStorage calibration override story as guest
 * tiles — see {@link loadCalibratedHostTile}. Used by the underlay to
 * paint the SILENCED wash when the STFU-on-Sam vote lands.
 */
export const HOST_TILE: Tile = { x: 521, y: 498, w: 902, h: 507 };

/**
 * Sam's host-cam tile in the round 5 scene collection (`?set=r5`). Sam Cam was
 * moved and enlarged there after the r5 release: pos 493,445.5, scale 0.4854
 * -> 932x524, read from the live collection on 2026-12-03.
 */
export const HOST_TILE_R5: Tile = { x: 493, y: 446, w: 932, h: 524 };

/** Sam's default tile for a set (before any calibration override). */
export function hostTileFor(set: TileSet = "classic"): Tile {
  return { ...(set === "r5" ? HOST_TILE_R5 : HOST_TILE) };
}

/** localStorage key for the host-tile calibration override (classic set). */
export const HOST_TILE_STORAGE_KEY = "gamified.tiles.host.v1";

/** Host-tile override key per set: r5 gets its own slot so a classic override can't move Sam's r5 effects (and vice versa). */
export function hostTileStorageKey(set: TileSet = "classic"): string {
  return set === "r5" ? "gamified.tiles.host.r5.v1" : HOST_TILE_STORAGE_KEY;
}

/** Sam's tile for a set, with any per-machine calibration override applied. */
export function loadCalibratedHostTile(set: TileSet = "classic"): Tile {
  if (typeof window === "undefined") return hostTileFor(set);
  try {
    const raw = window.localStorage.getItem(hostTileStorageKey(set));
    if (!raw) return hostTileFor(set);
    const parsed = JSON.parse(raw) as Partial<Tile> | null;
    if (parsed && isTile(parsed)) return parsed as Tile;
    return hostTileFor(set);
  } catch {
    return hostTileFor(set);
  }
}

/** Persists a calibration override for the host tile. */
export function saveCalibratedHostTile(tile: Tile, set: TileSet = "classic"): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(hostTileStorageKey(set), JSON.stringify(tile));
  } catch {
    // Quota exceeded or storage disabled — defaults still work.
  }
}

/**
 * localStorage calibration key per layout. Separate key per layout so
 * nudges saved for the 6-guest scene never leak into the 4-guest scene
 * calibration (and vice versa). The 6-guest key is preserved byte-for-byte
 * so existing saved calibrations keep working. The r5 set's six-guest
 * geometry differs, so its nudges get their own slot; the four-guest
 * geometry is shared by both sets, and so is its slot.
 */
export function tilesStorageKey(layout: GuestLayout, set: TileSet = "classic"): string {
  if (set === "r5" && layout === "6") return "gamified.tiles.calibrated.r5.v1";
  return layout === "6"
    ? TILES_STORAGE_KEY
    : `gamified.tiles.calibrated.${layout}.v1`;
}

/** Set- and layout-specific default tile map (before calibration overrides). */
export function defaultTilesFor(layout: GuestLayout, set: TileSet = "classic"): TileMap {
  return { ...SET_TILES[set][layout] };
}

/**
 * Returns the tile map to render against, applying any per-tile overrides
 * persisted in localStorage on this machine for the given layout. Falls
 * back to the layout's defaults if nothing is stored or the stored value
 * is unreadable. Safe to call during SSR — returns defaults if `window`
 * is not available.
 */
export function loadCalibratedTiles(layout: GuestLayout = "6", set: TileSet = "classic"): TileMap {
  if (typeof window === "undefined") return defaultTilesFor(layout, set);
  const merged: TileMap = defaultTilesFor(layout, set);
  try {
    const raw = window.localStorage.getItem(tilesStorageKey(layout, set));
    if (!raw) return merged;
    const parsed = JSON.parse(raw) as Partial<TileMap> | null;
    if (!parsed || typeof parsed !== "object") return merged;
    for (const seat of LAYOUT_SEATS[layout]) {
      const override = parsed[seat];
      if (isTile(override)) merged[seat] = override;
    }
    return merged;
  } catch {
    return merged;
  }
}

/**
 * Persists the given tile map as the per-machine calibration override for
 * the given layout. Pass the full map; partial saves are not supported —
 * the overlay always reads the whole set.
 */
export function saveCalibratedTiles(tiles: TileMap, layout: GuestLayout = "6", set: TileSet = "classic"): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(tilesStorageKey(layout, set), JSON.stringify(tiles));
  } catch {
    // Quota exceeded or storage disabled — silently ignore; defaults still work.
  }
}

/** Removes any stored calibration overrides on this machine for the given layout. */
export function clearCalibratedTiles(layout: GuestLayout = "6", set: TileSet = "classic"): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(tilesStorageKey(layout, set));
  } catch {
    // ignore
  }
}

function isTile(value: unknown): value is Tile {
  if (!value || typeof value !== "object") return false;
  const t = value as Record<string, unknown>;
  return (
    typeof t.x === "number" &&
    typeof t.y === "number" &&
    typeof t.w === "number" &&
    typeof t.h === "number"
  );
}
