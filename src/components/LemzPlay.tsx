import React, { useEffect, useState } from "react";
import type { CardId } from "../cards";
import { CARD_H, CARD_W, R5PlayedCard } from "./R5CardFx";

/**
 * Lemz's card play (idea, 2026-12-16; mock on /preview?view=lemz). Lemz (the producer) has no camera, so when he
 * plays a card his lizard pfp (the whole picture) pops up from the bottom of the frame at the desk front, left of the score dial,
 * the card lands beside him, then the card goes and he slides back down. Flipped to face right, towards the
 * centre, so the card sits on his right; Sam's own cards land to the right of Sam, which keeps it balanced.
 *
 * Sequence: lizard up (LEMZ_UP_MS), card slaps down and holds (holdMs), card leaves (card away), lizard down
 * (LEMZ_DOWN_MS). The overlay keeps it mounted for lemzPlayTotalMs(holdMs).
 */
export const LEMZ_UP_MS = 520;
export const LEMZ_DOWN_MS = 460;
const CARD_AWAY_MS = 380; // r5CardAway in index.css
const GAP_MS = 120;

/** The pfp, background removed (public/lemz/lizard.png, 671x600, faces left as drawn). */
const LIZARD_SRC = "/lemz/lizard.png";
const LIZARD_ASPECT = 671 / 600;
/**
 * The same picture with a Santa hat (671x730: 130 px of hat room added on top, the lizard himself unchanged), worn
 * from 1 December to 1 January on this machine's clock, so it comes off by itself.
 */
const SANTA_SRC = "/lemz/lizard_santa.png";
const SANTA_HEIGHT = 730 / 600;
const isSantaSeason = () => {
  const d = new Date();
  return d.getMonth() === 11 || (d.getMonth() === 0 && d.getDate() === 1);
};

export interface LemzSpot {
  /** Canvas x of the lizard's left edge. */
  x: number;
  /** Height of the whole pfp in px; it stands on the frame's bottom edge, fully in view (Lemz: the full pfp, not just the head). */
  h: number;
  /** Card size (1 = a guest's played card). */
  card: number;
}
/** Lemz's circled spot (2026-12-16): the desk front, left of the score dial (x ~600-880, bottom of frame). */
export const LEMZ_SPOT: LemzSpot = { x: 590, h: 140, card: 0.7 };
/** lemzUp's ease, cubic-bezier(.2,1.35,.45,1), overshoots by 4.1% of the travel: the bounce. */
const UP_EASE = "cubic-bezier(.2,1.35,.45,1)";
const UP_OVERSHOOT = 0.041;

export function lemzPlayTotalMs(holdMs: number) {
  return LEMZ_UP_MS + holdMs + CARD_AWAY_MS + GAP_MS + LEMZ_DOWN_MS;
}

export const LemzCardPlay = React.memo(function LemzCardPlay({
  card,
  holdMs,
  spot = LEMZ_SPOT,
}: {
  card: CardId;
  holdMs: number;
  spot?: LemzSpot;
}) {
  const [cardOn, setCardOn] = useState(false);
  useEffect(() => {
    const a = window.setTimeout(() => setCardOn(true), LEMZ_UP_MS - 80);
    const b = window.setTimeout(() => setCardOn(false), LEMZ_UP_MS - 80 + holdMs + CARD_AWAY_MS + 40);
    return () => { window.clearTimeout(a); window.clearTimeout(b); };
  }, [holdMs]);

  const [santa, setSanta] = useState(isSantaSeason);
  const w = spot.h * LIZARD_ASPECT;
  const left = spot.x;
  // Sit him a little below the frame's bottom edge so the bounce's overshoot never shows a gap under him
  // (Lemz, 2026-12-16): the sink covers the overshoot plus a few px.
  const drop = spot.h + 24;
  const sink = Math.ceil(drop * UP_OVERSHOOT) + 4;
  const top = 1080 - spot.h + sink;
  // Card on his right, level with his face (the face sits in the top 40% of the pfp), kept inside the frame.
  const cw = CARD_W * spot.card, ch = CARD_H * spot.card;
  const cardAt = {
    cx: left + w + 6 + cw / 2,
    cy: Math.min(1080 - ch / 2 - 6, top + spot.h * 0.36),
    scale: spot.card,
    rot: 4,
  };
  const downAt = LEMZ_UP_MS + holdMs + CARD_AWAY_MS + GAP_MS;

  return (
    // Full-canvas clip: he rises from below the frame's bottom edge.
    <div style={{ position: "absolute", left: 0, top: 0, width: 1920, height: 1080, overflow: "hidden", pointerEvents: "none", zIndex: 41 }}>
      <div
        style={{
          position: "absolute",
          left: Math.round(left),
          top: Math.round(top),
          width: Math.round(w),
          height: spot.h,
          ["--lemz-drop" as string]: `${drop}px`,
          animation: `lemzUp ${LEMZ_UP_MS}ms ${UP_EASE} 0ms 1 both, lemzDown ${LEMZ_DOWN_MS}ms cubic-bezier(.5,0,.75,.2) ${downAt}ms 1 forwards`,
        }}
      >
        <img
          src={santa ? SANTA_SRC : LIZARD_SRC}
          alt=""
          draggable={false}
          // No hat picture (e.g. after a rollback): the plain lizard, never a broken-image box on air.
          onError={() => setSanta(false)}
          // Bottom-anchored: the hat rises above the box, the lizard keeps his size and spot.
          style={{ position: "absolute", left: 0, bottom: 0, width: "100%", height: santa ? `${SANTA_HEIGHT * 100}%` : "100%", transform: "scaleX(-1)", filter: "drop-shadow(0 6px 10px rgba(0,0,0,.45))" }}
        />
      </div>
      {cardOn && <R5PlayedCard card={card} at={cardAt} holdMs={holdMs} />}
    </div>
  );
});
