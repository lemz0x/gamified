import { useEffect, useMemo } from "react";
import { useSearchParams } from "react-router-dom";
import {
  HOST_TILE,
  HOST_TILE_R5,
  LAYOUT_SEATS,
  TILES_4,
  TILES_R5,
  type GuestLayout,
  type SeatId,
  type Tile,
} from "../coords";
import type { CardId } from "../cards";
import { R5PlayedCard, R5SamSilenced, R5SourceAura, placeCard, placeHostCard } from "../components/R5CardFx";
import { CROWN_STYLES, MvpCrown, type CrownStyle } from "../components/MvpCrown";
import { ChatScreenCard, FEATURED_CHAT_MAX_W } from "./OverlayRoute";

/**
 * DEV-ONLY design preview (not in production builds; App.tsx only routes it when import.meta.env.DEV).
 * Paints the round 5 room in OBS layer order with the real overlay components on top, so card placement,
 * the MVP crown and the featured-chat width can be judged without a live show.
 *
 * Room art comes from the local design repo, served over http (python -m http.server 8781 in
 * D:\GitHub\gamified-design); override with ?assets=<base url>.
 *
 *   ?view=cards  &fix=0|1 &seats=L2,R2 &card=stfu|wrapitup|micdrop   played card (fix=0: the old 6-guest guess)
 *   ?view=crown  &crown=pixel|pixel-tag|neon|badge &seat=L2
 *   ?view=chat   &chatw=<px>                                          featured chat at a given width cap
 *   ?view=sam    &samtile=old|new                                     Sam's SILENCED wash and his played card
 *   &layout=4|6 (default 4)  &tod=day|dusk|night (default day)
 */

/** Live OBS camera rects (Gamified_new.json, 2026-12-03). Some cams are enlarged behind the plate's fixed holes. */
const CAM_RECTS: Record<GuestLayout, Partial<Record<SeatId, Tile>>> = {
  "4": {
    L1: { x: 6, y: 76, w: 416, h: 416 },
    L2: { x: 62, y: 586, w: 350, h: 350 },
    R1: { x: 1509, y: 140, w: 350, h: 350 },
    R2: { x: 1485, y: 558, w: 397, h: 397 },
  },
  "6": TILES_R5,
};
const PHOTOS = ["tony", "gnoc", "chris", "kohji", "robin", "colan"];
const NAMES: Record<GuestLayout, string> = { "4": "Tony, Gnoc, Wills, Kohji", "6": "Tony, Gnoc, Chris, Kohji, Robin, Colan" };
const JUMBO = { x: 498, y: 132, w: 924, h: 513 };
const LONG_CHAT =
  "this is the longest take of the night and i stand by every word of it, the switch 2 is going to outsell everything in its first year and nobody here is ready";

export function PreviewRoute() {
  const [q] = useSearchParams();
  const layout: GuestLayout = q.get("layout") === "6" ? "6" : "4";
  const tod = (["day", "dusk", "night"] as const).find((t) => t === q.get("tod")) ?? "day";
  const view = q.get("view") ?? "cards";
  const A = (q.get("assets") ?? "http://127.0.0.1:8781/").replace(/\/?$/, "/");
  const pack = `${A}round5/obs-pack/`;
  const tiles = layout === "4" ? TILES_4 : TILES_R5;
  const seats = LAYOUT_SEATS[layout];

  useEffect(() => {
    document.body.style.margin = "0";
    document.body.style.background = "#000";
  }, []);

  const card = ((["stfu", "wrapitup", "micdrop"] as const).find((c) => c === q.get("card")) ?? "stfu") as CardId;
  const playSeats = (q.get("seats") ?? "L2,R2").split(",").filter((s): s is SeatId => (seats as readonly string[]).includes(s));
  const fix = q.get("fix") !== "0";
  const crown = (CROWN_STYLES.find((c) => c === q.get("crown")) ?? "pixel") as CrownStyle;
  const crownSeat = (seats.find((s) => s === q.get("seat")) ?? "L2") as SeatId;
  const chatW = Number(q.get("chatw")) || FEATURED_CHAT_MAX_W[layout];
  // samtile=old: where the app put Sam's effects before this branch (the classic HOST_TILE)
  const samTile = q.get("samtile") === "old" ? HOST_TILE : HOST_TILE_R5;

  const scale = useMemo(() => Math.min(1, window.innerWidth / 1920), []);

  return (
    <div style={{ width: 1920 * scale, height: 1080 * scale, overflow: "hidden", background: "#000" }}>
      <div style={{ position: "relative", width: 1920, height: 1080, transform: `scale(${scale})`, transformOrigin: "0 0", overflow: "hidden" }}>
        {/* topic media on the jumbotron */}
        <img src={`${A}_kit/media/topic3.jpg`} alt="" style={{ position: "absolute", ...box(JUMBO), objectFit: "cover" }} />
        {/* guest cameras */}
        {seats.map((s, i) => {
          const r = CAM_RECTS[layout][s]!;
          return <img key={s} src={`${A}_kit/guests/${PHOTOS[i]}.jpg`} alt="" style={{ position: "absolute", ...box(r), objectFit: "cover" }} />;
        })}
        {/* underlay: gold aura on the players' cameras (cards view) */}
        {view === "cards" && playSeats.map((s) => <R5SourceAura key={s} tile={tiles[s]} />)}
        {/* room plate with the camera holes */}
        <img src={`${pack}plate_${layout === "4" ? "four" : "six"}_${tod}.png`} alt="" style={{ position: "absolute", left: 0, top: 0, width: 1920, height: 1080 }} />
        {/* Sam (live position) and the desk */}
        <img src={`${A}round5/room/layers/sam_feed_${tod}.png`} alt="" style={{ position: "absolute", ...box(HOST_TILE_R5) }} />
        <img src={`${pack}desk_walnut_ring_${tod}.png`} alt="" style={{ position: "absolute", left: 0, top: 0, width: 1920, height: 1080 }} />
        {/* name plates */}
        <iframe
          title="names"
          src={`${pack}names.html?${NAMES[layout]}&style=glass-top&tod=${tod}&fade=0`}
          style={{ position: "absolute", left: 0, top: 0, width: 1920, height: 1080, border: 0, background: "transparent", colorScheme: "normal" }}
        />
        {/* overlay layer */}
        {view === "cards" &&
          playSeats.map((s) => (
            <R5PlayedCard key={s} card={card} at={placeCard(fix ? tiles[s] : TILES_R5[s])} holdMs={600_000} />
          ))}
        {view === "crown" && <MvpCrown tile={tiles[crownSeat]} style={crown} />}
        {view === "chat" && (
          <div style={{ position: "absolute", inset: 0, zIndex: 54 }}>
            <ChatScreenCardAt width={chatW} />
          </div>
        )}
        {view === "sam" && (
          <>
            <R5SamSilenced tile={samTile} />
            <R5PlayedCard card="micdrop" at={placeHostCard(samTile)} holdMs={600_000} />
          </>
        )}
      </div>
    </div>
  );
}

/** The real featured-chat card with a width cap from the URL. */
function ChatScreenCardAt({ width }: { width: number }) {
  return <ChatScreenCard sprite={{ id: "p", author: "ChatterName", message: LONG_CHAT, layout: "4", expiresAt: Infinity }} maxWidth={width} />;
}

function box(t: Tile) {
  return { left: t.x, top: t.y, width: t.w, height: t.h };
}
