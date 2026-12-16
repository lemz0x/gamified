import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { useSearchParams } from "react-router-dom";
import {
  LAYOUT_SEATS,
  hostTileStorageKey,
  loadCalibratedTiles,
  loadCalibratedHostTile,
  saveCalibratedTiles,
  resolveLayout,
  resolveTileSet,
  tilesStorageKey,
  SEAT_ORDER,
  type GuestLayout,
  type TileSet,
  type SeatId,
  type Tile,
  type TileMap,
} from "../coords";
import {
  buildOverlayDataOnlyUrl,
  useVdoNinja,
  type CardPlayEvent,
  type EmojiEvent,
  type EventPayload,
} from "../lib/vdoninja";
import { CARDS, type CardId } from "../cards";
import { MutedTileOverlay } from "../components/MutedTileOverlay";
import { R5MicFx, R5Silenced, R5SourceAura, R5StfuFx, R5WrapFx } from "../components/R5CardFx";

import { playCardSfx, preloadCardSfx } from "../lib/sfx";

// ── canvas + perf constants ─────────────────────────────────────────────

/** Fixed render target — matches the producer's OBS canvas exactly. */
const CANVAS_W = 1920;
const CANVAS_H = 1080;

/**
 * Soft cap on simultaneous in-flight emoji floats per sender. Spec §3.2:
 * realistic spam tops out at 10–15; 30 is comfortable headroom without
 * letting a runaway sender queue 1k DOM nodes.
 */
const EMOJI_PER_SEAT_CAP = 30;
/** Live card-sprite concurrency cap (audit #14). Cards are the heaviest
 *  sprite (full-screen multi-layer treatment + SFX); a spam burst must
 *  never allocate hundreds of them in the recording browser. 4 is well
 *  above anything a real show produces, well below what strains a tab. */
const CARD_SPRITE_CAP = 4;
/** Same for source auras — lightweight, but still DOM nodes with glow
 *  filters; 8 concurrent auras is generous. */
const AURA_SPRITE_CAP = 8;

/** Emoji float animation length (matches `floatUpOverlay` keyframe). */
const EMOJI_FLOAT_MS = 1500;

/** Card animation total length (matches the per-card keyframes in index.css). */
const CARD_ANIM_MS = 2500;

/** How long the center-screen card announcement text stays visible. */
const CARD_ANNOUNCE_MS = 6000;

/**
 * Calibration palette — stable per-seat colors so each rect is easy to
 * distinguish on a busy scene during setup.
 */
const CALIBRATION_COLORS: Record<SeatId, string> = {
  L1: "#22e2ff",
  L2: "#a855ff",
  L3: "#ff2e9f",
  R1: "#ffb000",
  R2: "#22ff8a",
  R3: "#ff5454",
};

import { EMOJI_COLOURS } from "../emojis";

// ── per-event render state ──────────────────────────────────────────────

interface EmojiSprite {
  id: string;
  seat: SeatId;
  emoji: string;
  /** X offset within the tile (0..tile.w). */
  xWithinTile: number;
  /** Sway direction (+1 / -1) for the slight horizontal drift. */
  swaySign: 1 | -1;
  /** Font size in px (randomized for variety). */
  fontSize: number;
  /** Animation duration in ms (randomized for variety). */
  durationMs: number;
  /** Rotation in degrees (randomized for variety). */
  rotation: number;
  /** Timestamp (ms) after which this sprite should be removed. */
  expiresAt: number;
}

type MuteReason = "host" | "stfu" | "muteall";

interface CardSprite {
  id: string;
  cardId: CardPlayEvent["cardId"];
  targetSeat: SeatId;
  /** Timestamp (ms) after which this sprite should be removed. */
  expiresAt: number;
}

/** Source aura sprite — gold glow on the tile of whoever played the card. */
interface SourceAuraSprite {
  id: string;
  sourceSeat: SeatId;
  /** Timestamp (ms) after which this sprite should be removed. */
  expiresAt: number;
}

interface CardAnnounce {
  /** Unique id for React key. */
  id: string;
  /** Card id for icon/font rendering. */
  cardId: CardId;
  /** Who played it. */
  fromName: string;
  /** True when fromName is a voter list (STFU-on-Sam) — render smaller
   *  so multiple names fit on one line. */
  fromNameIsList?: boolean;
  /** Card display slug (STFU / MIC DROP). */
  cardSlug: string;
  /** Second line: "on Y". */
  text2: string;
  /** Card theme color for the glow. */
  color: string;
}

// ── component ───────────────────────────────────────────────────────────

export function UnderlayRoute() {
  const [search] = useSearchParams();
  const calibrateMode = search.get("calibrate") === "1";
  const debugMode = search.get("debug") === "1";

  // Layout: `?layout=4|6` selects the OBS scene geometry this underlay
  // paints against (seat list + tile defaults + calibration storage slot).
  // Both live inside OBS scene collections, so the scene collection the
  // producer loads IS the layout choice. Absent/invalid → 6-guest default.
  const layout: GuestLayout = resolveLayout(search.get("layout"));
  /** Seats that exist in this layout (authoritative seat universe here). */
  const seats: readonly SeatId[] = LAYOUT_SEATS[layout];
  // Set: `?set=r5` picks the round 5 set's tile defaults and calibration
  // slot (its own OBS scene collection). Absent → the classic set.
  const tileSet: TileSet = resolveTileSet(search.get("set"));
  // The round 5 set also gets the round 5 card styles (R5CardFx.tsx); classic keeps today's.
  const r5 = tileSet === "r5";

  // Per-machine tile overrides (from prior CalibrationEvents). Live in
  // localStorage on this overlay browser source's machine.
  const [tiles, setTiles] = useState<TileMap>(() => loadCalibratedTiles(layout, tileSet));

  // Sam's host tile — separate override key so per-machine calibration of
  // guest tiles can't clobber the host geometry (and vice versa).
  const [hostTile, setHostTile] = useState<Tile>(() => loadCalibratedHostTile(tileSet));

  // STFU-on-Sam: SILENCED wash is active on the host tile. The MutedTileOverlay
  // treatment below renders over Sam's 16:9 box for 10s when the vote lands.
  const [samSilenced, setSamSilenced] = useState(false);
  const samSilenceTimeoutRef = useRef<number | null>(null);

  // Roster names synced from producer — used for card announcements.
  // Load from localStorage for instant display before getRoster reply arrives.
  function loadCachedRoster(): Record<SeatId, string> {
    const defaults: Record<SeatId, string> = { L1: "", L2: "", L3: "", R1: "", R2: "", R3: "" };
    try {
      const raw = typeof window !== "undefined"
        ? window.localStorage.getItem("gamified.roster.v1")
        : null;
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        // Merge: only keep string values for known seats
        for (const seat of SEAT_ORDER) {
          if (typeof parsed[seat] === "string") {
            defaults[seat] = parsed[seat] as string;
          }
        }
      }
    } catch {}
    return defaults;
  }
  const rosterRef = useRef<Record<SeatId, string>>(loadCachedRoster());
  const hostNameRef = useRef<string>(
    typeof window !== "undefined"
      ? (window.localStorage.getItem("gamified.hostName.v1") ?? "HOST")
      : "HOST",
  );

  // Emoji + card animations + source auras currently on screen. Trimmed by timers.
  const [emojiSprites, setEmojiSprites] = useState<readonly EmojiSprite[]>([]);
  const [cardSprites, setCardSprites] = useState<readonly CardSprite[]>([]);
  const [sourceAuraSprites, setSourceAuraSprites] = useState<readonly SourceAuraSprite[]>([]);
  const [cardAnnounce, setCardAnnounce] = useState<CardAnnounce | null>(null);

  // Debug HUD: track message counts + last-seen timestamp per type.
  const debugCountsRef = useRef<Record<string, number>>({});
  const debugLastSeenRef = useRef<Record<string, number>>({});
  const [debugSnapshot, setDebugSnapshot] = useState<Record<string, { count: number; lastMs: number }>>({});

  // Muted-seats state: per-seat set of mute reasons. A seat renders
  // SILENCED while any reason remains. "host" is removed by unmuteGuest;
  // "stfu" is removed by the STFU visual timeout (10s). "muteall" is added
  // when host uses mute-all (removed on unmute-all). This prevents:
  //  - STFU stacking orphaning a seat (each timeout only removes its own reason)
  //  - STFU expiry visually unmuting a seat the host independently muted
  //  - Individual host mutes showing the SILENCED overlay (only mute-all + STFU do)
  const [muteReasons, setMuteReasons] = useState<Map<SeatId, Set<MuteReason>>>(new Map());
  // ── Timed "stfu" reason expiry (audit #9) ────────────────────────────
  // The shared "stfu" reason is contributed by two independent sources:
  // ordinary card STFU (10s) and the STFU-on-Sam area mute (10s). A single
  // timeout removing "stfu" from every seat wipes the OTHER source's still-
  // active wash early — the audience sees live-looking tiles while the
  // guests are actually still force-muted. Fix: each contribution records
  // its own deadline; a single 1s sweeper clears "stfu" from a seat only
  // when every contribution affecting that seat has expired.
  // seats → expiry epoch ms of each active stfu contribution.
  const stfuExpiryRef = useRef<Map<SeatId, number>>(new Map());
  const stfuSweeperRef = useRef<number | null>(null);
  // Ref indirection so the sweeper can call the (stable) remover without a
  // circular dep. Assigned after removeMuteReasons is declared below.
  const removeMuteReasonsRef = useRef<(seats: SeatId[], reason: MuteReason) => void>(() => {});

  /** Arm a 10s "stfu" wash for the given seats with per-seat expiry. A
   *  later contribution on the same seat extends its deadline (stacking
   *  keeps the wash on for the longest active effect, matching the
   *  wrapper's actual mute behaviour). */
  const armStfuWash = useCallback((seats: SeatId[], durationMs: number) => {
    const expiresAt = Date.now() + durationMs;
    for (const s of seats) {
      const prev = stfuExpiryRef.current.get(s) ?? 0;
      stfuExpiryRef.current.set(s, Math.max(prev, expiresAt));
    }
    if (stfuSweeperRef.current === null) {
      const sweep = () => {
        const now = Date.now();
        const expired: SeatId[] = [];
        for (const [s, exp] of stfuExpiryRef.current) {
          if (exp <= now) expired.push(s);
        }
        if (expired.length > 0) {
          for (const s of expired) stfuExpiryRef.current.delete(s);
          removeMuteReasonsRef.current(expired, "stfu");
        }
        if (stfuExpiryRef.current.size === 0 && stfuSweeperRef.current !== null) {
          window.clearInterval(stfuSweeperRef.current);
          stfuSweeperRef.current = null;
        }
      };
      stfuSweeperRef.current = window.setInterval(sweep, 1000);
    }
  }, []);

  /** Add a mute reason for one or more seats. */
  const addMuteReasons = useCallback((seats: SeatId[], reason: MuteReason) => {
    setMuteReasons((prev) => {
      const next = new Map(prev);
      for (const s of seats) {
        const reasons = new Set(next.get(s));
        reasons.add(reason);
        next.set(s, reasons);
      }
      return next;
    });
  }, []);

  /** Remove a mute reason for one or more seats. Seat unmutes when all reasons are gone. */
  const removeMuteReasons = useCallback((seats: SeatId[], reason: MuteReason) => {
    setMuteReasons((prev) => {
      const next = new Map(prev);
      for (const s of seats) {
        const reasons = next.get(s);
        if (!reasons) continue;
        const updated = new Set(reasons);
        updated.delete(reason);
        if (updated.size === 0) {
          next.delete(s);
        } else {
          next.set(s, updated);
        }
      }
      return next;
    });
  }, []);
  removeMuteReasonsRef.current = removeMuteReasons;

  // Ref to latest muteReasons so the STFU timeout closure reads
  // the current state 10s later (not a stale closure capture).
  const muteReasonsRef = useRef(muteReasons);
  muteReasonsRef.current = muteReasons;

  const idCounter = useRef(0);
  const nextId = () => `${Date.now().toString(36)}-${(idCounter.current++).toString(36)}`;

  // Make the body fully transparent so OBS only composites our sprites.
  // Cross-tab calibration: also pick up direct localStorage writes (e.g.
  // calibration done in a sibling tab) on top of the broadcast events.
  // Preload card SFX so first play is instant (no network delay).
  useEffect(() => { preloadCardSfx(); }, []);

  // Cleanup: clear pending visual timers on unmount.
  useEffect(() => {
    return () => {
      if (stfuSweeperRef.current !== null) {
        window.clearInterval(stfuSweeperRef.current);
      }
      if (samSilenceTimeoutRef.current !== null) {
        window.clearTimeout(samSilenceTimeoutRef.current);
      }
    };
  }, []);

  useEffect(() => {
    document.body.classList.add("overlay-route");
    // Cross-tab calibration: pick up direct localStorage writes for THIS
    // layout's calibration slot (e.g. calibration nudged in a sibling tab).
    const onStorage = (e: StorageEvent) => {
      if (e.key === tilesStorageKey(layout, tileSet)) setTiles(loadCalibratedTiles(layout, tileSet));
      if (e.key === hostTileStorageKey(tileSet)) setHostTile(loadCalibratedHostTile(tileSet));
    };
    window.addEventListener("storage", onStorage);
    return () => {
      document.body.classList.remove("overlay-route");
      window.removeEventListener("storage", onStorage);
    };
  }, [layout, tileSet]);

  // Single sweep interval: instead of per-sprite setTimeout removals
  // (which create N individual state updates during a spam burst), we
  // stamp each sprite with an expiresAt and run one interval that
  // prunes all expired sprites across all three arrays in one render.
  // Grace margin (80ms) ensures CSS animations finish before removal.
  const SWEEP_INTERVAL_MS = 250;

  useEffect(() => {
    const id = window.setInterval(() => {
      const now = Date.now();
      const prune = <T extends { expiresAt: number }>(prev: readonly T[]): readonly T[] => {
        const next = prev.filter((s) => s.expiresAt > now);
        return next.length === prev.length ? prev : next;
      };
      setEmojiSprites(prune);
      setCardSprites(prune);
      setSourceAuraSprites(prune);
      // Debug HUD: snapshot counters every sweep
      if (debugMode) {
        const snap: Record<string, { count: number; lastMs: number }> = {};
        for (const [k, v] of Object.entries(debugCountsRef.current)) {
          snap[k] = { count: v, lastMs: debugLastSeenRef.current[k] ?? 0 };
        }
        setDebugSnapshot(snap);
      }
    }, SWEEP_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [debugMode]);

  const enqueueEmoji = useCallback((sprite: EmojiSprite) => {
    setEmojiSprites((prev) => {
      // Per-seat soft cap: drop the oldest sprite for this seat first.
      const sameSeat = prev.filter((s) => s.seat === sprite.seat);
      let next = prev;
      if (sameSeat.length >= EMOJI_PER_SEAT_CAP) {
        next = prev.filter((s) => s.id !== sameSeat[0]!.id);
      }
      return [...next, sprite];
    });
  }, []);

  const enqueueCard = useCallback((sprite: CardSprite) => {
    setCardSprites((prev) => {
      // Burst cap (audit #14): a hostile/buggy peer can spam valid card
      // events; without a cap 500 copies allocate 500 full-screen card
      // layers + 500 audio requests and can exhaust the recording
      // browser. Keep the newest CARD_SPRITE_CAP, drop the oldest.
      if (prev.length >= CARD_SPRITE_CAP) {
        return [...prev.slice(prev.length - CARD_SPRITE_CAP + 1), sprite];
      }
      return [...prev, sprite];
    });
  }, []);

  /** Source aura duration: 300ms fade in + 2.4s hold + 300ms fade out. */
  const SOURCE_AURA_MS = 3000;

  const enqueueSourceAura = useCallback((sprite: SourceAuraSprite) => {
    setSourceAuraSprites((prev) => {
      // Burst cap (audit #14) — same rationale as CARD_SPRITE_CAP.
      if (prev.length >= AURA_SPRITE_CAP) {
        return [...prev.slice(prev.length - AURA_SPRITE_CAP + 1), sprite];
      }
      return [...prev, sprite];
    });
  }, []);

  const onMessage = useCallback(
    (msg: EventPayload) => {
      // Debug HUD: increment counters per event type
      if (debugMode) {
        const t = msg.type as string;
        debugCountsRef.current[t] = (debugCountsRef.current[t] ?? 0) + 1;
        debugLastSeenRef.current[t] = Date.now();
      }
      switch (msg.type) {
        case "emoji":
          handleEmoji(msg, tiles, enqueueEmoji, nextId);
          break;
        case "cardPlay":
          // r5: the mic falls and its text slams in 300 ms late, so keep the sprite a little longer.
          // A card on Sam paints on /overlay (this layer is beneath his camera), not here.
          if (msg.targetSeat !== "host") {
            enqueueCard({ id: nextId(), cardId: msg.cardId, targetSeat: msg.targetSeat, expiresAt: Date.now() + CARD_ANIM_MS + (r5 ? 400 : 80) });
          }
          // Source aura: show gold glow on the card-player's tile (guests only; host has no tile)
          if (msg.from.kind === "guest") {
            enqueueSourceAura({ id: nextId(), sourceSeat: msg.from.seat, expiresAt: Date.now() + SOURCE_AURA_MS + 80 });
          }
          // STFU area mute visual: when STFU is played, all guest tiles except
          // the source get the "stfu" mute reason for 10s. The actual mic
          // muting happens locally in each guest's PlayRoute, but that
          // doesn't broadcast muteGuest events — so the overlay must handle
          // the visual treatment itself from the cardPlay event.
          // Per-seat mute reasons prevent stacking bugs (each timeout only
          // removes its own "stfu" reason) and host-mute interaction bugs
          // (STFU expiry won't visually clear a host-muted seat).
          if (msg.cardId === "stfu") {
            const sourceSeat = msg.from.kind === "guest" ? msg.from.seat : null;
            // Only seats that exist in this layout. In the 4-guest layout
            // there IS no L3/R3 — an STFU must never paint (or "mute") the
            // empty set space where a 6-guest cam used to be.
            const mutedSeatsArr = sourceSeat
              ? seats.filter((s) => s !== sourceSeat)
              : [...seats];
            addMuteReasons(mutedSeatsArr, "stfu");
            // Per-seat expiry via the sweeper (audit #9): a second STFU
            // extends each seat's deadline; one effect's expiry can no
            // longer clear another's still-active wash. The legacy
            // single-timeout path is gone.
            armStfuWash(mutedSeatsArr, 10_000);
          }
          // r5: no centre message box; the played card beside the player's camera (/overlay) says who played it.
          if (!r5) fireCardAnnounce(msg, rosterRef.current, hostNameRef.current, setCardAnnounce, nextId);
          playCardSfx(msg.cardId);
          break;
        case "calibration":
          // A producer calibrating the other set (`?set=`) must not move this one.
          if ((msg.set ?? "classic") !== tileSet) break;
          setTiles(msg.tiles);
          saveCalibratedTiles(msg.tiles, layout, tileSet);
          break;
        case "rosterUpdate":
          rosterRef.current = { ...msg.names };
          try { window.localStorage.setItem("gamified.roster.v1", JSON.stringify(msg.names)); } catch {}
          if (msg.hostName !== undefined) {
            hostNameRef.current = msg.hostName;
            try { window.localStorage.setItem("gamified.hostName.v1", msg.hostName); } catch {}
          }
          break;
        case "muteGuest": {
          // Add mute reason for target seats.
          // "muteall" is used for SILENCED overlay (shown for mute-all + STFU only).
          // Individual host mutes use "host" reason (no SILENCED overlay).
          const targets: SeatId[] = msg.target === "all"
            ? [...seats]
            : [msg.target as SeatId];
          addMuteReasons(targets, msg.target === "all" ? "muteall" : "host");
          break;
        }
        case "unmuteGuest": {
          // Remove mute reason for target seats.
          // Individual unmute after mute-all must clear "muteall" too,
          // otherwise the SILENCED overlay stays on after the guest's
          // mic is actually live.
          const targets: SeatId[] = msg.target === "all"
            ? [...seats]
            : [msg.target as SeatId];
          if (msg.target === "all") {
            removeMuteReasons(targets, "muteall");
          } else {
            // Individual unmute: clear both "host" and "muteall" so
            // a mute-all + selective-unmute flow doesn't leave stale SILENCED.
            removeMuteReasons(targets, "host");
            removeMuteReasons(targets, "muteall");
          }
          break;
        }
        // cardReset, getResetEpoch → not needed by overlay.
        case "guestSelfUnmuted": {
          // A guest self-unmuted by clicking their mic in VDO.Ninja.
          // Only clear the individual "host" reason — NOT "muteall".
          // This prevents a spurious mic-mute-state event from clearing
          // the SILENCED overlay during a mute-all. If a guest unmutes
          // themselves during mute-all, their mic goes live but the
          // SILENCED overlay stays on (signals to producer that someone
          // went around the mute). Only an explicit unmute-all or
          // individual unmute from the host/producer clears "muteall".
          // Never clear "stfu" — the force-mute window must keep its
          // visual until the 10s timer expires.
          removeMuteReasons([msg.seat], "host");
          break;
        }
        case "samStfu": {
          // The STFU-on-Sam vote landed (docs/stfu-on-sam.md):
          // SILENCED wash on Sam's host tile + every non-voter guest tile
          // for 10s. Voters are spared — they're the rebellion.
          setSamSilenced(true);
          const nonVoterSeats = (Object.keys(tiles) as SeatId[]).filter(
            (s) => !msg.voters.includes(s),
          );
          addMuteReasons(nonVoterSeats, "stfu");
          // Per-seat expiry (audit #9): the sweeper clears "stfu" from each
          // seat only when ITS deadline passes — an ordinary guest STFU
          // landing mid-window can no longer have its wash wiped early by
          // this timer, and vice versa.
          armStfuWash(nonVoterSeats, 10_000);
          // Classic set: the centre announce, "NAMES played STFU on Sam". r5 has no centre text (Lemz,
          // 2026-12-16): /overlay shows each voter's STFU card beside their camera instead.
          if (!r5) {
            // Same announce treatment as a normal card play: "NAMES played
            // STFU on Sam". Voters listed left-to-right, LEMZ name-dropped
            // when he's part of the mutiny.
            const nameOf = (v: string) =>
              v === "lemz" ? "LEMZ" : rosterRef.current[v as SeatId] || v;
            const names = msg.voters.map(nameOf);
            // "A, B & C" — comma-join all but the last, ampersand on the last.
            const voterNames =
              names.length <= 1
                ? names.join("")
                : `${names.slice(0, -1).join(", ")} & ${names[names.length - 1]}`;
            const announceId = nextId();
            setCardAnnounce({
              id: announceId,
              cardId: "stfu",
              fromName: voterNames,
              fromNameIsList: true,
              cardSlug: "STFU",
              text2: `on ${hostNameRef.current}`,
              color: CARD_COLORS.stfu,
            });
            window.setTimeout(() => {
              setCardAnnounce((prev: CardAnnounce | null) =>
                prev?.id === announceId ? null : prev,
              );
            }, CARD_ANNOUNCE_MS);
          }
          if (samSilenceTimeoutRef.current !== null) {
            window.clearTimeout(samSilenceTimeoutRef.current);
          }
          // Host tile wash: own timer, only touches samSilenced (the
          // guest seats are handled by the per-seat sweeper above).
          samSilenceTimeoutRef.current = window.setTimeout(() => {
            setSamSilenced(false);
            samSilenceTimeoutRef.current = null;
          }, 10_000);
          break;
        }
        default:
          break;
      }
    },
    // tiles is intentionally read fresh inside handleEmoji via closure;
    // re-binding the listener every tile change is fine and rare. `seats` is
    // derived from the layout URL param (stable for the page's lifetime).
    [tiles, seats, layout, tileSet, r5, enqueueEmoji, enqueueCard, enqueueSourceAura, addMuteReasons, removeMuteReasons],
  );

  const { iframeRef, send } = useVdoNinja({ onMessage });
  const overlayUrl = useMemo(() => buildOverlayDataOnlyUrl(), []);

  // On mount, ask the producer for the current roster + tracker state so
  // a refreshed underlay doesn't show empty names in card announcements.
  // Same pattern PlayRoute uses on mount.
  useEffect(() => {
    const id = window.setTimeout(() => {
      send({ type: "getRoster", ts: Date.now() });
    }, 1500);
    return () => window.clearTimeout(id);
  }, [send]);

  // Seats showing SILENCED: STFU and mute-all only (individual host mutes are audio-only).
  const silencedSeats = muteReasons.size > 0
    ? seats.filter((seat) => {
        const reasons = muteReasons.get(seat);
        return reasons?.has("stfu") || reasons?.has("muteall");
      })
    : [];

  return (
    <div style={styles.root}>
      <div style={styles.canvas}>
        {emojiSprites.map((sprite) => (
          <EmojiFloat key={sprite.id} sprite={sprite} tile={tiles[sprite.seat]} />
        ))}

        {/* r5: SILENCED first so the STFU slam on the target reads above the wash. */}
        {r5 && silencedSeats.map((seat) => <R5Silenced key={seat} tile={tiles[seat]} />)}

        {cardSprites.map((sprite) => {
          const Comp = (r5 ? R5_CARD_SPRITES : CARD_SPRITES)[sprite.cardId];
          if (!Comp) return null;
          return <Comp key={sprite.id} tile={tiles[sprite.targetSeat]} />;
        })}

        {sourceAuraSprites.map((sprite) =>
          r5 ? (
            <R5SourceAura key={sprite.id} tile={tiles[sprite.sourceSeat]} />
          ) : (
            <SourceAura key={sprite.id} tile={tiles[sprite.sourceSeat]} />
          ),
        )}

        {/* SILENCED overlay — shown for STFU and mute-all only.
            Individual host mutes are audio-only (no visual overlay). */}
        {!r5 && silencedSeats.map((seat) => <MutedTileOverlay key={seat} tile={tiles[seat]} />)}

        {/* STFU-on-Sam: SILENCED wash on Sam's host tile while the
            vote's 10s hard-mute runs. Same visual language as guest
            STFU — the rebellion uses the show's own punishment style.
            Host variant: elliptical fade so the wash blends with the
            scene around his chroma-keyed body instead of a rigid box.
            (The overlay paints the visible copy above Sam Cam; this
            underlay copy sits below him and stays for symmetry.) */}
        {samSilenced && (
          <MutedTileOverlay key="__sam" tile={hostTile} variant="host" />
        )}

        {cardAnnounce && <CardAnnounceText key={cardAnnounce.id} announce={cardAnnounce} />}

        {calibrateMode && <CalibrationGrid tiles={tiles} seats={seats} />}
        {debugMode && <DebugHud snapshot={debugSnapshot} sprites={{ emoji: emojiSprites.length, card: cardSprites.length, aura: sourceAuraSprites.length, muted: muteReasons.size }} tileSet={tileSet} layout={layout} />}
      </div>

      {/*
        Hidden data-channel iframe. We position it off-screen (and 0 size +
        no pointer events) so it never paints over the scene, while
        keeping it mounted so the WebRTC data channel stays connected.
      */}
      <iframe
        ref={iframeRef}
        src={overlayUrl}
        title="VDO.Ninja data channel"
        style={styles.hiddenIframe}
        allow="microphone; camera"
        aria-hidden="true"
        tabIndex={-1}
      />
    </div>
  );
}

// ── helpers ─────────────────────────────────────────────────────────────

const CARD_COLORS: Record<CardId, string> = {
  stfu: "#ff2e6b",
  micdrop: "#00d96b",
  wrapitup: "#ff7700",
};

/** Card id → overlay sprite component. Declared below component definitions. */

function fireCardAnnounce(
  msg: CardPlayEvent,
  roster: Record<SeatId, string>,
  hostName: string,
  setAnnounce: React.Dispatch<React.SetStateAction<CardAnnounce | null>>,
  nextId: () => string,
) {
  const cardDef = CARDS.find((c) => c.id === msg.cardId);
  const cardName = cardDef?.shortName ?? cardDef?.name ?? msg.cardId.toUpperCase();
  const fromName =
    msg.from.kind === "host"
      ? hostName
      : msg.from.kind === "lemz"
        ? "LEMZ"
        : roster[msg.from.seat] || msg.from.label || "?";
  const targetName =
    msg.targetSeat === "host" ? hostName || msg.targetLabel : roster[msg.targetSeat] || msg.targetLabel || msg.targetSeat;
  const id = nextId();
  setAnnounce({
    id,
    cardId: msg.cardId,
    fromName,
    cardSlug: cardName,
    text2: `on ${targetName}`,
    color: CARD_COLORS[msg.cardId] ?? "#ffffff",
  });
  window.setTimeout(() => {
    setAnnounce((prev: CardAnnounce | null) => (prev?.id === id ? null : prev));
  }, CARD_ANNOUNCE_MS);
}

function handleEmoji(
  msg: EmojiEvent,
  tiles: TileMap,
  enqueue: (sprite: EmojiSprite) => void,
  nextId: () => string,
) {
  // Host has no tile (per build-spec §3.2 emojis come from the *sender's*
  // tile, and §5 only defines six guest tiles). Drop silently.
  if (msg.from.kind !== "guest") return;
  const tile = tiles[msg.from.seat];
  if (!tile) return;
  const durationMs = EMOJI_FLOAT_MS + Math.round((Math.random() - 0.5) * 400);
  enqueue({
    id: nextId(),
    seat: msg.from.seat,
    emoji: msg.emoji,
    xWithinTile: Math.random() * tile.w,
    swaySign: Math.random() < 0.5 ? -1 : 1,
    fontSize: 44 + Math.round(Math.random() * 20),
    durationMs,
    rotation: (Math.random() - 0.5) * 20,
    expiresAt: Date.now() + durationMs + 80,
  });
}

// ── sprites ─────────────────────────────────────────────────────────────

const CardAnnounceText = React.memo(function CardAnnounceText({ announce }: { announce: CardAnnounce }) {
  return (
    <div
      style={{
        position: "absolute",
        left: CANVAS_W / 2,
        top: CANVAS_H * 0.30,
        transform: "translate(-50%, -50%)",
        zIndex: 100,
        pointerEvents: "none",
        animation: `cardAnnounceIn ${CARD_ANNOUNCE_MS}ms cubic-bezier(0.2, 1.5, 0.4, 1) forwards`,
      }}
    >
      <div
        style={{
          padding: "18px 48px",
          borderRadius: 16,
          background: "rgba(10, 6, 16, 0.90)",
          border: `3px solid ${announce.color}`,
          boxShadow: `0 0 50px ${announce.color}88, 0 0 100px ${announce.color}44`,
          fontFamily: '"Orbitron", sans-serif',
          fontWeight: 900,
          textAlign: "center",
          position: "relative",
          minWidth: 480,
          color: "#ffffff",
          fontSize: announce.fromNameIsList ? "1.5rem" : "2rem",
          letterSpacing: "0.04em",
          textShadow:
            `0 0 12px rgba(0,0,0,0.5), 0 0 20px ${announce.color}aa, 0 0 45px ${announce.color}66`,
        }}
      >
        {announce.fromName} played {announce.cardSlug} {announce.text2}
      </div>
    </div>
  );
});

interface EmojiFloatProps {
  sprite: EmojiSprite;
  tile: Tile;
}

const EmojiFloat = React.memo(function EmojiFloat({ sprite, tile }: EmojiFloatProps) {
  // Spawn at the bottom edge of the tile, centered on the chosen X.
  // Keep the spawn position in static `top/left` (set once per element);
  // the float itself is a transform-only animation = compositor-friendly.
  const spawnLeft = tile.x + sprite.xWithinTile;
  const spawnTop = tile.y + tile.h - 36; // a touch above the bottom edge
  return (
    <div
      style={{
        position: "absolute",
        left: spawnLeft,
        top: spawnTop,
        width: 0,
        height: 0,
        // The keyframe animates --sway via translate; per-sprite var below.
        ["--sway" as string]: `${sprite.swaySign * 18}px`,
        animation: `floatUpOverlay ${sprite.durationMs}ms cubic-bezier(0.22, 1, 0.36, 1) forwards`,
        willChange: "transform, opacity",
        pointerEvents: "none",
      }}
    >
      <span
        style={{
          position: "absolute",
          transform: `translate(-50%, -50%) rotate(${sprite.rotation}deg)`,
          fontSize: sprite.fontSize,
          lineHeight: 1,
          filter: EMOJI_COLOURS[sprite.emoji]
            ? `drop-shadow(0 0 12px ${EMOJI_COLOURS[sprite.emoji].hex}aa) drop-shadow(0 0 24px ${EMOJI_COLOURS[sprite.emoji].hex}66) drop-shadow(0 0 4px rgba(0, 0, 0, 0.7))`
            : "drop-shadow(0 0 12px rgba(0, 0, 0, 0.55))",
          // Keep emoji glyphs from getting AA'd into mush.
          fontFamily:
            '"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif',
        }}
      >
        {sprite.emoji}
      </span>
    </div>
  );
});

/**
 * STFU card animation (target tile only, ~2.5s).
 *
 * v1.2 intensity boost: aggressive flash, deeper dim wash, red inset
 * glow ring, heavier text drop-shadow stack — so it feels like a
 * "moment", not a hiccup.
 *
 * Layers:
 *   1. Tile-shake wrapper (transform-only) — rocks for the first 100ms.
 *   2. Red inset glow ring around the tile edge — pulses 0 → 0.8 → 0
 *      across the full duration.
 *   3. Aggressive red radial flash, fast in, decays.
 *   4. Heavy dim wash holds dark for the bulk of the animation (the
 *      perceived "brightness(0.25) saturate(0.3)" effect — done with a
 *      near-opaque dark overlay because the underlying video lives in a
 *      different OBS source so a CSS filter can't reach it).
 *   5. Two-line "SHUT THE / !@#$ UP!!" slams in with a stacked-stamp
 *      drop-shadow (red + red + red + black + glow).
 */
const StfuCard = React.memo(function StfuCard({ tile }: { tile: Tile }) {
  // 32px at the spec'd 280px width; scales down on smaller tiles.
  const fontSize = Math.max(18, Math.round(tile.w * 0.115));
  return (
    <div
      style={{
        ...cardBoxStyle(tile),
        // Wrapper-level shake animation — a couple of fast oscillations.
        willChange: "transform",
        animation: "stfuTileShake 360ms ease-in-out",
      }}
    >
      {/* Dim wash — darkens the tile so the red layers read on any bg.
          Restored to dark (not Aria's neutral) so the red pop stays punchy. */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          background: "rgba(10, 4, 8, 0.65)",
          opacity: 0,
          willChange: "opacity",
          animation: "stfuDim 2500ms ease-out forwards",
        }}
      />
      {/* Red inset glow ring — strong halo at edges (restored to original intensity) */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          boxShadow:
            "inset 0 0 50px #ff2e6b, inset 0 0 100px rgba(255, 46, 107, 0.8)",
          opacity: 0,
          willChange: "opacity",
          animation: "stfuGlowRing 2500ms ease-in-out forwards",
        }}
      />
      {/* Red halo flash — screen blend like mic drop, transparent center */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          background:
            "radial-gradient(circle at 50% 50%, transparent 30%, rgba(255, 46, 107, 0.6) 65%, rgba(255, 20, 60, 0.35) 100%)",
          mixBlendMode: "screen",
          opacity: 0,
          willChange: "opacity",
          animation: "stfuFlash 2500ms ease-out forwards",
        }}
      />
      {/* The slam text — Orbitron with atmospheric glow. */}
      <div
        style={{
          position: "absolute",
          left: "50%",
          top: "50%",
          transform: "translate(-50%, -50%) scale(3) rotate(-2deg)",
          opacity: 0,
          willChange: "transform, opacity",
          animation:
            "stfuSlamText 2500ms cubic-bezier(0.2, 1.5, 0.4, 1) forwards",
          fontFamily:
            '"Orbitron", system-ui, sans-serif',
          fontWeight: 900,
          fontSize,
          lineHeight: 0.95,
          letterSpacing: 1,
          color: "#ffffff",
          textAlign: "center",
          whiteSpace: "pre",
          textShadow: [
            "0 0 8px rgba(0,0,0,0.55)",
            "0 0 22px rgba(255,46,107,0.7)",
            "0 0 55px rgba(255,46,107,0.44)",
            "0 0 90px rgba(255,46,107,0.22)",
          ].join(", "),
        }}
      >
        {"SHUT THE\n!@#$ UP!!"}
      </div>
    </div>
  );
});

/**
 * MIC DROP card animation (target tile only, ~2.5s).
 *
 * v1.2: green theme (positive crowning), dramatic mic that falls
 * THROUGH the entire tile vertically and exits the bottom edge.
 *
 * Layers:
 *   1. Brief green/amber flash (t=0–200ms) — quick celebratory pop.
 *   2. Green inset glow ring around tile edge — pulses 0 → 0.8 → 0
 *      across the full duration.
 *   3. Falling mic emoji (~100px+, depending on tile.h) — starts above
 *      the tile, falls smoothly through it on a weighty cubic-bezier,
 *      exits the bottom edge entirely. Clipped to tile bounds via the
 *      tile's `overflow: hidden`. Per-tile start/end offsets passed via
 *      CSS custom properties so the keyframe stays generic.
 *   4. "MIC DROP" slams in at the TOP of the tile around t=300ms,
 *      holds during the mic's fall, then fades.
 */
const MicDropCard = React.memo(function MicDropCard({ tile }: { tile: Tile }) {
  const fontSize = Math.max(20, Math.round(tile.w * 0.13));
  const micSize = Math.max(100, Math.round(tile.h * 0.45));
  // Start at the tile's top edge so it doesn't clip into the camera above.
  const startY = 0;
  // End at tile bottom so the mic exits cleanly.
  const endY = tile.h + 10;
  return (
    <div style={cardBoxStyle(tile)}>
      {/* Brief green flash — t=0–200ms, then fades. */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          background:
            "radial-gradient(circle at 50% 45%, rgba(0, 217, 107, 0.85), rgba(0, 180, 90, 0.45))",
          mixBlendMode: "screen",
          opacity: 0,
          willChange: "opacity",
          animation: "micFlash 2500ms ease-out forwards",
        }}
      />
      {/* Green inset glow ring — pulses 0 → 0.8 → 0 across the full duration. */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          boxShadow:
            "inset 0 0 30px #00d96b, inset 0 0 60px rgba(0, 217, 107, 0.55)",
          opacity: 0,
          willChange: "opacity",
          animation: "micGlowRing 2500ms ease-in-out forwards",
        }}
      />
      {/* Falling mic — starts above tile (translateY(--mic-start-y)),
          falls weighty through the tile, stops at the bottom edge.
          The mic is clipped to the target tile by the parent cardBoxStyle
          bleed bounds; it won't bleed into the next camera below. */}
      <div
        style={{
          position: "absolute",
          left: "50%",
          top: 0,
          transform: `translate(-50%, ${startY}px)`,
          ["--mic-start-y" as string]: `${startY}px`,
          // End at tile bottom MINUS mic height so the emoji's
          // bottom edge sits flush with the tile bottom — it stays
          // within the target tile and never bleeds into adjacent cameras.
          ["--mic-end-y" as string]: `${endY}px`,
          willChange: "transform, opacity",
          animation:
            "micEmojiFall 700ms cubic-bezier(0.55, 0, 1, 0.45) 100ms forwards",
          fontSize: micSize,
          lineHeight: 1,
          fontFamily:
            '"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif',
          filter:
            "drop-shadow(0 0 12px rgba(0, 217, 107, 0.85)) drop-shadow(0 4px 14px rgba(0, 0, 0, 0.7))",
        }}
      >
        {"\u{1F3A4}"}
      </div>
      {/* Slam text — Orbitron with atmospheric green glow */}
      <div
        style={{
          position: "absolute",
          left: "50%",
          top: "50%",
          transform: "translate(-50%, -50%) scale(3) rotate(-2deg)",
          opacity: 0,
          willChange: "transform, opacity",
          animation:
            "micSlamText 2500ms cubic-bezier(0.2, 1.5, 0.4, 1) 300ms forwards",
          fontFamily:
            '"Orbitron", system-ui, sans-serif',
          fontWeight: 900,
          fontSize,
          letterSpacing: 1.5,
          color: "#ffffff",
          textAlign: "center",
          whiteSpace: "nowrap",
          textShadow: [
            "0 0 8px rgba(0,0,0,0.55)",
            "0 0 22px rgba(0,217,107,0.7)",
            "0 0 55px rgba(0,217,107,0.44)",
            "0 0 90px rgba(0,217,107,0.22)",
          ].join(", "),
        }}
      >
        MIC DROP
      </div>
    </div>
  );
});

/**
 * WRAP IT UP card animation (target tile only, ~2.5s).
 *
 * Orange theme — a nudge, not an attack. No dim wash. Two visual systems:
 *   1. Tile-targeted: shake, orange flash, glow ring, ⏰ wobble, slam text
 *   2. Center-screen announcement (via CardAnnounceText, fires simultaneously)
 *
 * v1.4: colour changed from yellow (#ffcc00) to orange (#ff7700) to avoid
 * clashing with the gold source aura (#ffd700) — they sat ~15° apart on
 * the hue wheel and read as the same colour family under OBS compositing.
 *
 * Layers:
 *   1. Tile-shake wrapper — subtle wiggle for 360ms.
 *   2. Orange radial flash — screen blend, fast in, decays.
 *   3. Orange inset glow ring — pulses across the full duration.
 *   4. ⏰ emoji wobble — ticking-clock back-and-forth rotation.
 *   5. "WRAP IT UP!" Orbitron slam text with orange atmospheric glow.
 */
const WrapItUpCard = React.memo(function WrapItUpCard({ tile }: { tile: Tile }) {
  const fontSize = Math.max(18, Math.round(tile.w * 0.10));
  return (
    <div
      style={{
        ...cardBoxStyle(tile),
        willChange: "transform",
        animation: "wrapTileShake 360ms ease-in-out",
      }}
    >
      {/* Orange flash — no dim wash, keeping it bright (a nudge, not an attack). */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          background:
            "radial-gradient(circle at 50% 45%, rgba(255, 119, 0, 0.85), rgba(255, 100, 0, 0.45))",
          mixBlendMode: "screen",
          opacity: 0,
          willChange: "opacity",
          animation: "wrapFlash 2500ms ease-out forwards",
        }}
      />
      {/* Orange inset glow ring */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          boxShadow:
            "inset 0 0 30px #ff7700, inset 0 0 60px rgba(255, 119, 0, 0.55)",
          opacity: 0,
          willChange: "opacity",
          animation: "wrapGlowRing 2500ms ease-in-out forwards",
        }}
      />
      {/* ⏰ emoji wobble — ticking clock */}
      <div
        style={{
          position: "absolute",
          left: "50%",
          top: "40%",
          transform: "translate(-50%, -50%)",
          fontSize: 80,
          lineHeight: 1,
          fontFamily:
            '"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif',
          filter:
            "drop-shadow(0 0 16px rgba(255, 119, 0, 0.85)) drop-shadow(0 4px 14px rgba(0, 0, 0, 0.7))",
          opacity: 0,
          willChange: "transform, opacity",
          animation: "wrapEmojiPulse 2500ms cubic-bezier(0.2, 1.5, 0.4, 1) 100ms forwards",
        }}
      >
        {"\u{23F0}"}
      </div>
      {/* Slam text — Orbitron, orange atmospheric glow */}
      <div
        style={{
          position: "absolute",
          left: "50%",
          top: "65%",
          transform: "translate(-50%, -50%) scale(3) rotate(-2deg)",
          opacity: 0,
          willChange: "transform, opacity",
          animation:
            "wrapSlamText 2500ms cubic-bezier(0.2, 1.5, 0.4, 1) 200ms forwards",
          fontFamily:
            '"Orbitron", system-ui, sans-serif',
          fontWeight: 900,
          fontSize: Math.min(fontSize, 28),
          letterSpacing: 1.5,
          color: "#ffffff",
          textAlign: "center",
          whiteSpace: "nowrap",
          textShadow: [
            "0 0 8px rgba(0,0,0,0.55)",
            "0 0 22px rgba(255,119,0,0.7)",
            "0 0 55px rgba(255,119,0,0.44)",
            "0 0 90px rgba(255,119,0,0.22)",
          ].join(", "),
        }}
      >
        WRAP IT UP!
      </div>
    </div>
  );
});

/**
 * Source aura — gold inset glow ring on the card-player's tile.
 *
 * Renders as a sibling div (matching cardBoxStyle pattern) with a gold
 * inset box-shadow glow ring animated over ~3s (300ms fade in → 2.4s hold
 * → 300ms fade out). Uses the same opacity-keyframe approach as the card
 * animations (StfuCard's glow ring, MicDropCard's glow ring) to keep
 * the visual language consistent — this is a "warm glow" variant, not a
 * separate design system.
 *
 * The gold is universal regardless of which card was played: "gold = this
 * person is active" and the center announcement says "what they played."
 * This avoids colour confusion with the target's per-card animation.
 */
const SourceAura = React.memo(function SourceAura({ tile }: { tile: Tile }) {
  return (
    <div style={cardBoxStyle(tile)}>
      {/* Gold inset glow ring — strong, multi-layer, no border (per Aria spec).
          Opacity cascade: 0.95 → 0.70 → 0.45 → 0.25 from edge to center.
          The sourceAuraGlow keyframe is multiplicative with these values. */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          boxShadow: [
            "inset 0 0 25px 4px rgba(212,175,55,0.95)",
            "inset 0 0 55px 8px rgba(212,175,55,0.80)",
            "inset 0 0 100px 12px rgba(212,175,55,0.55)",
            "inset 0 0 150px 16px rgba(212,175,55,0.40)",
          ].join(", "),
          opacity: 0,
          willChange: "opacity",
          animation: "sourceAuraGlow 3000ms ease-in-out forwards",
        }}
      />
    </div>
  );
});

// ── CalibrationGrid ─────────────────────────────────────────────────────

function CalibrationGrid({ tiles, seats }: { tiles: TileMap; seats: readonly SeatId[] }) {
  return (
    <>
      {seats.map((seat) => {
        const tile = tiles[seat];
        const color = CALIBRATION_COLORS[seat];
        return (
          <div
            key={seat}
            style={{
              ...tileBoxStyle(tile),
              background: `${color}22`,
              outline: `2px dashed ${color}`,
              outlineOffset: -2,
              color,
              fontSize: 28,
              letterSpacing: 2,
              fontWeight: 800,
              padding: 10,
              boxSizing: "border-box",
              textShadow: "0 0 6px rgba(0, 0, 0, 0.85)",
            }}
          >
            <div>{seat}</div>
            <div style={{ fontSize: 14, opacity: 0.85 }}>
              {`${tile.x},${tile.y} · ${tile.w}×${tile.h}`}
            </div>
          </div>
        );
      })}
    </>
  );
}

/** ?debug=1 HUD: shows data-channel health (message counts, last-seen, sprite counts). */
function DebugHud({
  snapshot,
  sprites,
  tileSet,
  layout,
}: {
  snapshot: Record<string, { count: number; lastMs: number }>;
  sprites: { emoji: number; card: number; aura: number; muted: number };
  tileSet: TileSet;
  layout: GuestLayout;
}) {
  const now = Date.now();
  const entries = Object.entries(snapshot).sort(([a], [b]) => a.localeCompare(b));
  return (
    <div
      style={{
        position: "fixed",
        top: 8,
        right: 8,
        background: "rgba(0,0,0,0.85)",
        color: "#0f0",
        fontFamily: "monospace",
        fontSize: 11,
        padding: "6px 10px",
        borderRadius: 6,
        lineHeight: 1.6,
        zIndex: 9999,
        pointerEvents: "none",
        border: "1px solid rgba(0,255,0,0.25)",
      }}
    >
      <div style={{ fontWeight: 700, marginBottom: 2 }}>CHANNEL HEALTH</div>
      {/* The set must match the Overlay source's set (both carry set=r5 in the r5 collection),
          or card plays go silent on stream. Shown here so a pre-show ?debug=1 check catches it. */}
      <div>set: {tileSet} · layout: {layout}</div>
      {entries.length === 0 && <div style={{ opacity: 0.5 }}>no messages yet</div>}
      {entries.map(([type, { count, lastMs }]) => (
        <div key={type}>
          {type}: {count} · {lastMs ? `${((now - lastMs) / 1000).toFixed(1)}s ago` : "—"}
        </div>
      ))}
      <div style={{ borderTop: "1px solid rgba(0,255,0,0.2)", marginTop: 4, paddingTop: 4 }}>
        sprites: 🎭{sprites.emoji} 🃏{sprites.card} ✨{sprites.aura} 🔇{sprites.muted}
      </div>
    </div>
  );
}

/** Card id → overlay sprite component. */
const CARD_SPRITES: Record<string, React.FC<{ tile: Tile }>> = {
  stfu: StfuCard,
  micdrop: MicDropCard,
  wrapitup: WrapItUpCard,
};

/** Round 5 set (`?set=r5`): Lemz's v6 card styles. */
const R5_CARD_SPRITES: Record<string, React.FC<{ tile: Tile }>> = {
  stfu: R5StfuFx,
  micdrop: R5MicFx,
  wrapitup: R5WrapFx,
};

function tileBoxStyle(tile: Tile): CSSProperties {
  // OBS layering handles z-order: overlays cover cams, nameplates/top
  // graphics sit above. We fill the FULL tile area with rounded edges
  // matching VDO.Ninja's own tile chrome.
  const r = Math.round(Math.min(tile.w, tile.h) * 0.22);
  return {
    position: "absolute",
    left: tile.x,
    top: tile.y,
    width: tile.w,
    height: tile.h,
    overflow: "hidden",
    pointerEvents: "none",
    borderRadius: r,
  };
}

/**
 * Card animation box — expanded beyond the tile to prevent glow/shadow
 * clipping. No overflow:hidden or borderRadius so effects can bleed
 * freely; OBS's compositing layer + z-order handles the visual masking.
 */
function cardBoxStyle(tile: Tile): CSSProperties {
  const bleed = 10;
  const r = Math.round(Math.min(tile.w, tile.h) * 0.22);
  return {
    position: "absolute",
    left: tile.x - bleed,
    top: tile.y - bleed,
    width: tile.w + bleed * 2,
    height: tile.h + bleed * 2,
    pointerEvents: "none",
    // Clip to rounded rect so glow/shadow effects don't bleed past
    // the rounded camera tile edges. Inner effect layers use the
    // same radius to stay within bounds.
    overflow: "hidden",
    borderRadius: r + bleed,
  };
}

// ── styles ──────────────────────────────────────────────────────────────

const styles: Record<string, CSSProperties> = {
  root: {
    position: "fixed",
    inset: 0,
    background: "transparent",
    overflow: "hidden",
    pointerEvents: "none",
  },
  canvas: {
    position: "absolute",
    left: 0,
    top: 0,
    width: CANVAS_W,
    height: CANVAS_H,
    pointerEvents: "none",
  },
  hiddenIframe: {
    position: "absolute",
    left: -9999,
    top: -9999,
    width: 1,
    height: 1,
    border: 0,
    opacity: 0,
    pointerEvents: "none",
  },
};
