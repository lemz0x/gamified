import React, { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import type { GuestLayout, SeatId, Tile } from "../coords";
import { layoutPixelText } from "../lib/pixelFont";

/**
 * MVP crown on a guest's camera (concept, 2026-12-03). Lemz's idea: the producer grants MVP to one guest and a
 * small crown sits on the corner of their camera. Drawn on /overlay (the top layer), because the underlay is
 * beneath the cameras and a crown on the corner has to sit over the picture.
 *
 * Styles for Lemz to pick from (preview: /preview?view=crown):
 *   pixel      8-bit gold crown, tilted on the inner top corner (matches the r5 pixel cards)
 *   pixel-tag  the same crown with a small gold pixel MVP tag
 *   neon       gold neon-tube crown (matches the room's neon signs)
 *   badge      stepped gold MVP badge with a little crown, tucked in the inner top corner
 *
 * No gold glow round the camera: gold glow already means "this guest just played a card" (source aura).
 * Sizes are authored for a 300 px camera and scale with the tile.
 */
export type CrownStyle = "pixel" | "pixel-tag" | "neon" | "badge";
export const CROWN_STYLES: readonly CrownStyle[] = ["pixel", "pixel-tag", "neon", "badge"];

const GOLD = "#ffd700";
const GOLD_LIGHT = "#fff3a0";
const GOLD_SHADE = "#c99a00";
const OUTLINE = "#3a2600";
/** CSS pixels per crown cell on a 300 px camera. */
const PIXEL_PX = 4.6;
/** Six guests: how much lower the pixel crowns sit than on four (px at a 300 px camera). */
const SIX_DROP = 16;
/** Length of the exit when the producer clears the crown (the overlay waits this long before removing it). */
export const MVP_LEAVE_MS = 420;

// ── pixel crown, built on a grid so it stays crisp ───────────────────────
const CW = 17, CH = 12;
type Cell = string | null;

/** Gold crown cells: a band (rows 7-11) and three stepped spikes; jewels on the band. */
function crownCells(): Cell[][] {
  const g: Cell[][] = Array.from({ length: CH }, () => Array<Cell>(CW).fill(null));
  for (let y = 7; y < CH; y++) for (let x = 1; x < CW - 1; x++) g[y]![x] = GOLD;
  const spikes: [number, number][] = [[2, 1], [8, 0], [14, 1]]; // [centre x, tip row]
  for (const [cx, tip] of spikes) {
    for (let y = tip; y < 7; y++) {
      const hw = Math.floor((y - tip) / 2);
      for (let x = cx - hw; x <= cx + hw; x++) if (x > 0 && x < CW - 1) g[y]![x] = GOLD;
    }
  }
  for (let x = 1; x < CW - 1; x++) { g[7]![x] = GOLD_LIGHT; g[CH - 1]![x] = GOLD_SHADE; }
  for (const [cx, tip] of spikes) for (let y = tip; y < 7; y++) if (g[y]![cx - 1] || y === tip) g[y]![cx - Math.floor((y - tip) / 2)] = GOLD_LIGHT;
  g[9]![4] = "#ff2e6b"; g[9]![8] = "#22e2ff"; g[9]![12] = "#ff2e6b";
  return g;
}
const CELLS = crownCells();

/** The pixel crown as an SVG with a one-cell dark outline. `px` = CSS pixels per cell. */
function PixelCrown({ px }: { px: number }) {
  const rects: React.ReactNode[] = [];
  const filled = (x: number, y: number) => x >= 0 && y >= 0 && x < CW && y < CH && !!CELLS[y]![x];
  for (let y = -1; y <= CH; y++) {
    for (let x = -1; x <= CW; x++) {
      if (filled(x, y)) continue;
      if (filled(x + 1, y) || filled(x - 1, y) || filled(x, y + 1) || filled(x, y - 1)) {
        rects.push(<rect key={`o${x},${y}`} x={x + 1} y={y + 1} width={1} height={1} fill={OUTLINE} />);
      }
    }
  }
  CELLS.forEach((row, y) => row.forEach((c, x) => {
    if (c) rects.push(<rect key={`${x},${y}`} x={x + 1} y={y + 1} width={1} height={1} fill={c} />);
  }));
  return (
    <svg width={(CW + 2) * px} height={(CH + 2) * px} viewBox={`0 0 ${CW + 2} ${CH + 2}`} shapeRendering="crispEdges" style={{ display: "block" }}>
      {rects}
    </svg>
  );
}

/** Gold pixel lettering (shared font with the r5 cards). */
function PixelWord({ text, px, fill, shadow }: { text: string; px: number; fill: string; shadow: string }) {
  const l = layoutPixelText({ text, fill, shadow, track: 2 });
  return (
    <svg width={l.w * px} height={l.h * px} viewBox={`0 0 ${l.w} ${l.h}`} shapeRendering="crispEdges" style={{ display: "block" }}>
      {l.layers.map((layer, i) => <path key={i} d={layer.d} style={{ fill: layer.fill }} />)}
    </svg>
  );
}

/** Gold neon-tube crown: tube drawn twice (gold, then a warm white core), glow by drop-shadow. */
function NeonCrown({ k }: { k: number }) {
  const d = "M14 70 L8 26 L32 46 L50 14 L68 46 L92 26 L86 70 Z";
  return (
    <svg width={100 * k} height={84 * k} viewBox="0 0 100 84" style={{ display: "block", overflow: "visible", filter: `drop-shadow(0 0 4px ${GOLD}) drop-shadow(0 0 12px rgba(255,200,0,.8))` }}>
      <g fill="none" strokeLinecap="round" strokeLinejoin="round">
        <g stroke={GOLD} strokeWidth={6}><path d={d} /><path d="M14 58 H86" /><circle cx="50" cy="8" r="4" /><circle cx="6" cy="21" r="3.5" /><circle cx="94" cy="21" r="3.5" /></g>
        <g stroke="#fff7d1" strokeWidth={2}><path d={d} /><path d="M14 58 H86" /><circle cx="50" cy="8" r="4" /><circle cx="6" cy="21" r="3.5" /><circle cx="94" cy="21" r="3.5" /></g>
      </g>
    </svg>
  );
}

const STEP_CLIP =
  "polygon(0 6px,3px 6px,3px 3px,6px 3px,6px 0,calc(100% - 6px) 0,calc(100% - 6px) 3px,calc(100% - 3px) 3px,calc(100% - 3px) 6px,100% 6px,100% calc(100% - 6px),calc(100% - 3px) calc(100% - 6px),calc(100% - 3px) calc(100% - 3px),calc(100% - 6px) calc(100% - 3px),calc(100% - 6px) 100%,6px 100%,6px calc(100% - 3px),3px calc(100% - 3px),3px calc(100% - 6px),0 calc(100% - 6px))";

/** Twinkles round the crown as it lands (once). */
function Twinkles({ w, h }: { w: number; h: number }) {
  const spots: [number, number, number][] = [[-0.1, 0.1, 0], [1.05, 0.05, 120], [0.95, 0.95, 240], [0.02, 0.85, 360]];
  return (
    <>
      {spots.map(([fx, fy, delay], i) => (
        <div
          key={i}
          style={{
            position: "absolute", left: fx * w - 6, top: fy * h - 6, width: 12, height: 12, opacity: 0,
            background: `linear-gradient(${GOLD_LIGHT},${GOLD_LIGHT}) center/12px 4px no-repeat, linear-gradient(${GOLD_LIGHT},${GOLD_LIGHT}) center/4px 12px no-repeat`,
            animation: `mvpTwinkle 700ms steps(4) ${420 + delay}ms 1 both`,
          }}
        />
      ))}
    </>
  );
}

/** The crown for one style, unpositioned. Returns its element and its box size. */
function crownArt(style: CrownStyle, k: number): { el: React.ReactNode; w: number; h: number } {
  if (style === "neon") return { el: <NeonCrown k={k * 0.86} />, w: 86 * k, h: 72 * k };
  if (style === "badge") {
    const cpx = 2.1 * k;
    const wpx = 2.6 * k;
    const word = layoutPixelText({ text: "MVP", track: 2 });
    const bw = word.w * wpx + 22 * k, bh = 7 * wpx + 16 * k + 4;
    return {
      w: bw, h: bh + (CH - 2) * cpx,
      el: (
        <div style={{ position: "relative", width: bw, display: "flex", flexDirection: "column", alignItems: "center" }}>
          <div style={{ marginBottom: -3 * cpx, position: "relative", zIndex: 1 }}><PixelCrown px={cpx} /></div>
          <div style={{ filter: "drop-shadow(3px 3px 0 rgba(0,0,0,.45))" }}>
            <div style={{ width: bw, height: bh, boxSizing: "border-box", display: "flex", alignItems: "center", justifyContent: "center", clipPath: STEP_CLIP, background: `linear-gradient(180deg, ${GOLD_LIGHT}, ${GOLD} 45%, ${GOLD_SHADE})`, paddingTop: 4 }}>
              <PixelWord text="MVP" px={wpx} fill="#2a1a00" shadow="rgba(255,255,255,.45)" />
            </div>
          </div>
        </div>
      ),
    };
  }
  const px = PIXEL_PX * k;
  const crown = <PixelCrown px={px} />;
  const cw = (CW + 2) * px, ch = (CH + 2) * px;
  if (style === "pixel") return { el: <div style={{ filter: "drop-shadow(0 5px 6px rgba(0,0,0,.55))" }}>{crown}</div>, w: cw, h: ch };
  const tpx = 2.1 * k;
  return {
    w: cw, h: ch + 20 * k,
    el: (
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", filter: "drop-shadow(0 5px 6px rgba(0,0,0,.55))" }}>
        {crown}
        <div style={{ marginTop: -2 * k, padding: `${5 * k}px ${9 * k}px ${4 * k}px`, clipPath: STEP_CLIP, background: `linear-gradient(180deg, ${GOLD}, ${GOLD_SHADE})` }}>
          <PixelWord text="MVP" px={tpx} fill="#2a1a00" shadow="rgba(255,255,255,.4)" />
        </div>
      </div>
    ),
  };
}

/**
 * The crown on `tile`'s inner top corner (the corner nearest the middle of the screen), tilted outward so it
 * looks set on the corner. The pixel crowns perch on the frame and stick up above it (over the corner of the
 * name plate above, where there is one; names are centred, so no name is covered). `entered` false skips the landing animation (late joiners, refreshes).
 */
export const MvpCrown = React.memo(function MvpCrown({
  tile,
  style,
  layout = "4",
  entered = true,
  leaving = false,
}: {
  tile: Tile;
  style: CrownStyle;
  /** Six guests: smaller cameras, the crown sits a little lower on each (Lemz, 2026-12-03). */
  layout?: GuestLayout;
  entered?: boolean;
  /** Cleared from the producer panel: lift off and fade, then the overlay removes it. */
  leaving?: boolean;
}) {
  const k = tile.w / 300;
  const left = tile.x + tile.w / 2 < 960;
  const { el, w, h } = crownArt(style, k);
  const pixelFamily = style === "pixel" || style === "pixel-tag";
  const tilt = style === "badge" ? 0 : pixelFamily ? (left ? 12 : -12) : left ? 16 : -16;
  let cx: number, cy: number;
  if (pixelFamily) {
    // Perched on the camera frame (Lemz, 2026-12-03): the crown's band rests on the room frame's top edge
    // (6 px above the picture) right at the inner corner, overhanging it a little; the MVP tag hangs over the
    // picture's corner below it.
    const crownH = (CH + 2) * PIXEL_PX * k;
    cx = left ? tile.x + tile.w - w * 0.16 : tile.x + w * 0.16;
    cy = tile.y - 6 - crownH + 3 * PIXEL_PX * k + h / 2;
    if (layout === "6") {
      // Six guests (Lemz, 2026-12-03): a little lower on every camera. The top row (y 26) has no room above,
      // so there it sits lower still, its top just above the picture's top edge.
      cy += SIX_DROP * k;
      if (tile.y < 100) cy = Math.max(cy, tile.y - 4 + h / 2);
    } else {
      // Keep the whole crown on screen whatever the camera's position.
      cy = Math.max(cy, 10 + h / 2);
    }
  } else {
    // Corner anchor: centre inside the picture, a quarter of its size in from the inner top corner.
    cx = left ? tile.x + tile.w - w * 0.38 : tile.x + w * 0.38;
    cy = tile.y + h * (style === "badge" ? 0.56 : 0.36);
  }
  const box: CSSProperties = {
    position: "absolute", left: Math.round(cx - w / 2), top: Math.round(cy - h / 2), width: w, height: h,
    pointerEvents: "none", zIndex: 45, display: "flex", alignItems: "center", justifyContent: "center",
    ["--tilt" as string]: `${tilt}deg`,
    transform: `rotate(${tilt}deg)`,
    animation: leaving
      ? `mvpLeave ${MVP_LEAVE_MS}ms ease-in 0ms 1 forwards`
      : entered
        ? "mvpDrop 620ms cubic-bezier(.2,1.5,.4,1) 0ms 1 both"
        : undefined,
  };
  return (
    <div style={box}>
      {el}
      {entered && !leaving && <Twinkles w={w} h={h} />}
    </div>
  );
});

/** One crown on screen. A crown being cleared or replaced stays mounted (leaving) until its exit has played. */
export type MvpCrownState = { id: number; seat: SeatId; layout: GuestLayout; leaving: boolean; leftAt: number };

/**
 * Crown state shared by the overlay and the /preview page (2026-12-09). `crown(seat, layout)` crowns a guest and
 * `crown(null)` clears. Clearing, or crowning someone else, lets the current crown lift off instead of cutting
 * it, so for a moment two crowns can be on screen: the old one leaving, the new one dropping. The same guest
 * again (a late-joiner re-send) keeps the crown as it is, without replaying its drop.
 */
export function useMvpCrowns() {
  const [crowns, setCrowns] = useState<readonly MvpCrownState[]>([]);
  const nextId = useRef(1);
  const timers = useRef(new Set<number>());
  useEffect(() => {
    const t = timers.current;
    return () => { t.forEach((id) => window.clearTimeout(id)); t.clear(); };
  }, []);

  const crown = useCallback((seat: SeatId | null, layout: GuestLayout = "6") => {
    const now = performance.now();
    const id = seat === null ? 0 : nextId.current++;
    setCrowns((prev) => {
      const current = prev.find((c) => !c.leaving);
      if (seat !== null && current && current.seat === seat && current.layout === layout) return prev;
      const next = prev.map((c) => (c.leaving ? c : { ...c, leaving: true, leftAt: now }));
      return seat === null ? next : [...next, { id, seat, layout, leaving: false, leftAt: 0 }];
    });
    // Drop crowns whose exit has finished. Scheduled outside the state update so it runs once per event; each
    // event's own sweep removes the crowns it sent off, with room for a late first frame. performance.now() is
    // monotonic, so a clock change can't strand a crown.
    const t = window.setTimeout(() => {
      timers.current.delete(t);
      setCrowns((prev) => {
        const keep = prev.filter((c) => !c.leaving || performance.now() - c.leftAt < MVP_LEAVE_MS + 60);
        return keep.length === prev.length ? prev : keep;
      });
    }, MVP_LEAVE_MS + 120);
    timers.current.add(t);
  }, []);

  return { crowns, crown };
}
