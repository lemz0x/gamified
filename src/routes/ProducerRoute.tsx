import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { CARDS, type CardId } from "../cards";
import { useSearchParams } from "react-router-dom";
import {
  SEAT_ORDER,
  LAYOUT_SEATS,
  defaultTilesFor,
  loadCalibratedTiles,
  saveCalibratedTiles,
  resolveLayout,
  resolveTileSet,
  type GuestLayout,
  type SeatId,
  type Tile,
  type TileMap,
} from "../coords";
import { BuzzPanel, useBuzzState } from "../components/BuzzPanel";
import {
  buildOverlayDataOnlyUrl,
  useVdoNinja,
  SAM_VOTE_WINDOW_MS,
  samVoteThreshold,
  type EventPayload,
} from "../lib/vdoninja";
import {
  PRODUCER_PASSWORD,
  isProducerAuthenticated,
  persistProducerAuth,
} from "../lib/auth";
import { playCardSfx, preloadCardSfx } from "../lib/sfx";

// ── shared seat plumbing ────────────────────────────────────────────────


// Same key used by /play so both surfaces stay in sync via localStorage.
const ROSTER_STORAGE_KEY = "gamified.roster.v1";
const HOST_NAME_STORAGE_KEY = "gamified.hostName.v1";
/** Lemz's voter id in the STFU-on-Sam tally. */
const LEMZ_VOTER_ID = "lemz";
/** Producer-side persistence of the last committed tracker payload. */
const TRACKER_STORAGE_KEY = "gamified.tracker.v1";
/**
 * Producer-side persistence of the latest reset epoch. We re-announce
 * this on every wrapper getResetEpoch request so a wrapper that joined
 * after the most recent reset still picks it up and clears its counters.
 */
const RESET_EPOCH_STORAGE_KEY = "gamified.resetEpoch.v1";

function loadResetEpoch(): number {
  if (typeof window === "undefined") return 0;
  try {
    const raw = window.localStorage.getItem(RESET_EPOCH_STORAGE_KEY);
    const n = raw == null ? 0 : Number.parseInt(raw, 10);
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

function saveResetEpoch(epoch: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(RESET_EPOCH_STORAGE_KEY, String(epoch));
  } catch {
    // ignore
  }
}

function defaultRoster(): Record<SeatId, string> {
  return {
    L1: "Guest 1",
    L2: "Guest 2",
    L3: "Guest 3",
    R1: "Guest 4",
    R2: "Guest 5",
    R3: "Guest 6",
  };
}

function loadRoster(): Record<SeatId, string> {
  if (typeof window === "undefined") return defaultRoster();
  try {
    const raw = window.localStorage.getItem(ROSTER_STORAGE_KEY);
    if (!raw) return defaultRoster();
    const parsed = JSON.parse(raw) as Partial<Record<SeatId, string>> | null;
    if (!parsed || typeof parsed !== "object") return defaultRoster();
    const merged = defaultRoster();
    for (const seat of SEAT_ORDER) {
      const v = parsed[seat];
      if (typeof v === "string" && v.trim()) merged[seat] = v.trim();
    }
    return merged;
  } catch {
    return defaultRoster();
  }
}

function persistRoster(roster: Record<SeatId, string>): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(ROSTER_STORAGE_KEY, JSON.stringify(roster));
  } catch {
    // ignore quota / disabled storage
  }
}

function loadHostName(): string {
  if (typeof window === "undefined") return "HOST";
  try {
    return window.localStorage.getItem(HOST_NAME_STORAGE_KEY) ?? "HOST";
  } catch {
    return "HOST";
  }
}

function saveHostName(name: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(HOST_NAME_STORAGE_KEY, name);
  } catch {
    // ignore
  }
}

function emptyTrackerState(): { title: string; answers: Record<SeatId, string> } {
  return {
    title: "",
    answers: Object.fromEntries(SEAT_ORDER.map((s) => [s, ""])) as Record<SeatId, string>,
  };
}

/** Load the last committed tracker from localStorage. Falls back to empty. */
function loadCommittedTracker(): { title: string; answers: Record<SeatId, string> } {
  if (typeof window === "undefined") return emptyTrackerState();
  try {
    const raw = window.localStorage.getItem(TRACKER_STORAGE_KEY);
    if (!raw) return emptyTrackerState();
    const parsed = JSON.parse(raw) as Partial<{ title: unknown; answers: unknown }> | null;
    if (!parsed || typeof parsed !== "object") return emptyTrackerState();
    const title = typeof parsed.title === "string" ? parsed.title : "";
    const answers = emptyTrackerState().answers;
    if (parsed.answers && typeof parsed.answers === "object") {
      for (const seat of SEAT_ORDER) {
        const v = (parsed.answers as Record<string, unknown>)[seat];
        if (typeof v === "string") answers[seat] = v;
      }
    }
    return { title, answers };
  } catch {
    return emptyTrackerState();
  }
}

function saveCommittedTracker(tracker: { title: string; answers: Record<SeatId, string> }): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(TRACKER_STORAGE_KEY, JSON.stringify(tracker));
  } catch {
    // ignore
  }
}

// ── activity-feed plumbing ──────────────────────────────────────────────

const FEED_CAP = 20;

interface FeedEntry {
  id: string;
  ts: number;
  text: string;
}

function cardLabel(id: CardId): string {
  return CARDS.find((c) => c.id === id)?.name ?? id.toUpperCase();
}

function formatEvent(
  msg: EventPayload,
  roster: Record<SeatId, string>,
): string | null {
  const nameOf = (kind: "guest" | "host" | "lemz", seat?: SeatId, label?: string) => {
    if (kind === "lemz") return "LEMZ";
    return kind === "host" ? "HOST" : (seat && roster[seat]) || label || "?";
  }
  switch (msg.type) {
    case "emoji":
      return `${nameOf(
        msg.from.kind,
        msg.from.kind === "guest" ? msg.from.seat : undefined,
        msg.from.kind === "host" ? msg.from.label : undefined,
      )} fired ${msg.emoji}`;
    case "cardPlay":
      return `${nameOf(
        msg.from.kind,
        msg.from.kind === "guest" ? msg.from.seat : undefined,
        msg.from.kind === "host" ? msg.from.label : undefined,
      )} played ${cardLabel(msg.cardId)} on ${roster[msg.targetSeat] || msg.targetLabel}`;
    case "rosterUpdate":
      return "Roster updated";
    case "cardReset":
      return `Cards reset (epoch ${msg.resetEpoch})`;
    case "getResetEpoch":
      return "Wrapper requested resetEpoch";
    case "getRoster":
      return "Wrapper requested roster sync";
    case "calibration":
      return "Calibration updated";
    case "trackerUpdate":
      return `Tracker: ${msg.title}`;
    case "chatToScreen":
      return `Chat featured: ${msg.author}`;
    case "chatToScreenClear":
      return "Chat cleared from screen";
    case "samVote":
      return `${nameOf(msg.from.kind, msg.from.kind === "guest" ? msg.from.seat : undefined, msg.from.kind === "host" ? msg.from.label : undefined)} voted to STFU the host`;
    case "samStfu":
      return "STFU on host landed — Sam + non-voters silenced 10s";
    case "mvp":
      return msg.seat ? `MVP: ${roster[msg.seat] || msg.seat}` : "MVP crown cleared";
    default:
      return null;
  }
}

/** Two-step confirm button for OBS docks where window.confirm() is suppressed. */
function ConfirmButton({
  label,
  confirmLabel = "Click again to confirm",
  onConfirm,
  style,
  armedStyle,
}: {
  label: string;
  confirmLabel?: string;
  onConfirm: () => void;
  style?: CSSProperties;
  armedStyle?: CSSProperties;
}) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = window.setTimeout(() => setArmed(false), 3000);
    return () => window.clearTimeout(t);
  }, [armed]);
  return (
    <button
      type="button"
      onClick={(e) => {
        if (armed) {
          setArmed(false);
          onConfirm();
        } else {
          setArmed(true);
        }
        e.currentTarget.blur();
      }}
      style={{ ...style, ...(armed ? (armedStyle ?? { background: NEON.red, color: "#fff" }) : {}) }}
    >
      {armed ? confirmLabel : label}
    </button>
  );
}

// ── visual constants (gamified neon palette, dark theme) ─────────────────

const NEON = {
  bg: "#0a0a12",
  surface: "#11111c",
  surfaceAlt: "#161624",
  panelEdge: "#1f1f30",
  text: "#f0f0f8",
  textDim: "#8a8aa3",
  pink: "#ff2e9f",
  purple: "#a855ff",
  cyan: "#22e2ff",
  green: "#22ff8a",
  red: "#ff2e6b",
  amber: "#ffb000",
  gold: "#ffd700",
} as const;

// ── component ───────────────────────────────────────────────────────────

/**
 * Top-level route — gates the producer panel behind a password prompt.
 * `/play` and `/overlay` stay un-gated; only `/producer` flows through
 * here. Once the user enters the right password, the token persists in
 * `localStorage` so OBS Custom Browser Docks stay authenticated across
 * OBS restarts (per `src/lib/auth.ts`).
 */
export function ProducerRoute() {
  const [authed, setAuthed] = useState<boolean>(isProducerAuthenticated);
  if (!authed) {
    return <ProducerAuthGate onAuth={() => setAuthed(true)} />;
  }
  return <ProducerPanel />;
}

function ProducerPanel() {
  const [search] = useSearchParams();
  // Layout: `?layout=4|6` — the producer URL is baked into each OBS scene
  // collection, so the panel automatically matches the loaded show format.
  const layout: GuestLayout = resolveLayout(search.get("layout"));
  const seats: readonly SeatId[] = LAYOUT_SEATS[layout];
  // Set: `?set=r5` when this panel calibrates the round 5 scene collection.
  const tileSet = resolveTileSet(search.get("set"));
  const defaultTiles = defaultTilesFor(layout, tileSet);
  const [roster, setRoster] = useState<Record<SeatId, string>>(loadRoster);
  // Form state — separate from `roster` so the user can edit then Save.
  const [draftRoster, setDraftRoster] = useState<Record<SeatId, string>>(roster);
  const [hostName, setHostName] = useState<string>(loadHostName);
  const [draftHostName, setDraftHostName] = useState<string>(hostName);
  const [calibrate, setCalibrate] = useState(false);
  const [tiles, setTiles] = useState<TileMap>(() => loadCalibratedTiles(layout, tileSet));
  const [feed, setFeed] = useState<readonly FeedEntry[]>([]);
  const [trackerTitle, setTrackerTitle] = useState<string>(() => loadCommittedTracker().title);
  const [trackerDraft, setTrackerDraft] = useState<Record<SeatId, string>>(
    () => loadCommittedTracker().answers,
  );
  const feedIdRef = useRef(0);
  // Latest reset epoch we've fired (persisted) — re-announced on demand so
  // wrappers that join after a reset still catch up.
  const resetEpochRef = useRef<number>(loadResetEpoch());
  // Last tracker payload sent — re-announced when a wrapper requests roster sync.
  // Initialized from localStorage so a producer refresh restores the committed
  // tracker, and a subsequent guest refresh receives it instead of an empty one.
  const lastTrackerRef = useRef<{ title: string; answers: Record<SeatId, string> }>(
    loadCommittedTracker(),
  );
  const { buzzingSeats, buzzOn, buzzOff } = useBuzzState();
  const [mutedSeats, setMutedSeats] = useState<Set<SeatId>>(new Set());
  // Guests who muted themselves via their own VDO.Ninja mic button.
  // Display-only mirror of micState broadcasts — host-mute wins at render.
  const [selfMutedSeats, setSelfMutedSeats] = useState<Set<SeatId>>(new Set());
  // STFU-on-Sam vote tally (producer view + Lemz's own vote).
  // Mirror of the guest-side window: windowId anchors the 60s countdown.
  const [samVotes, setSamVotes] = useState<string[]>([]);
  const [samWindowId, setSamWindowId] = useState<number | null>(null);
  const [samSecondsLeft, setSamSecondsLeft] = useState<number | null>(null);
  const samWindowTimerRef = useRef<number | null>(null);
  // MVP crown: who wears it now. Memory only (never persisted), so a crown can't
  // come back from last week; re-sent on getRoster while one is up.
  const [mvpSeat, setMvpSeat] = useState<SeatId | null>(null);
  const mvpRef = useRef<SeatId | null>(null);
  const rosterDirty =
    seats.some((s) => draftRoster[s] !== roster[s]) ||
    draftHostName !== hostName;

  // Forward-declared sender so the message handler can re-broadcast on
  // demand without depending on `send` (which would create a cycle).
  const sendRef = useRef<((p: EventPayload) => void) | null>(null);

  const onMessage = useCallback(
    (msg: EventPayload) => {
      const text = formatEvent(msg, roster);
      if (text) {
        setFeed((prev) =>
          [
            { id: `f${feedIdRef.current++}`, ts: msg.ts, text },
            ...prev,
          ].slice(0, FEED_CAP),
        );
      }
      // Mirror inbound state changes locally too — another producer tab
      // editing the roster shouldn't leave this tab stale.
      if (msg.type === "rosterUpdate") {
        setRoster(msg.names);
        setDraftRoster(msg.names);
        if (msg.hostName !== undefined) {
          setHostName(msg.hostName);
          setDraftHostName(msg.hostName);
        }
      }
      // Only adopt calibration for this panel's own set (absent = classic).
      if (msg.type === "calibration" && (msg.set ?? "classic") === tileSet) {
        setTiles(msg.tiles);
      }
      if (msg.type === "buzzIn") {
        buzzOn(msg.seat);
      }
      if (msg.type === "buzzOff") {
        buzzOff(msg.seat);
      }
      if (msg.type === "cardPlay") {
        playCardSfx(msg.cardId);
      }
      // STFU-on-Sam vote tracking — producer sees the live tally and can
      // vote as Lemz (docs/stfu-on-sam.md §Visibility).
      if (msg.type === "samVote") {
        const voterId =
          msg.from.kind === "guest"
            ? msg.from.seat
            : msg.from.kind === "lemz"
              ? LEMZ_VOTER_ID
              : null;
        if (voterId !== null) {
          // Window-scoped tally (audit #11): a vote for a DIFFERENT window
          // than the one we're displaying never pollutes the count.
          setSamWindowId((prev) => {
            if (prev !== null && prev !== msg.windowId) return prev; // stale window
            setSamVotes((votes) => {
              const scoped = prev === null ? [] : votes;
              if (scoped.includes(voterId)) return votes;
              return [...scoped, voterId];
            });
            return msg.windowId;
          });
        }
      }
      if (msg.type === "samStfu") {
        setSamVotes([]);
        setSamWindowId(null);
        setSamSecondsLeft(null);
        // Success cooldown (audit #11): sync to the host's clock; the
        // button re-arms when it expires.
        if (msg.cooldownEndsAt !== undefined) {
          setSamCooldownEndsAt(Math.min(msg.cooldownEndsAt, Date.now() + SAM_VOTE_WINDOW_MS));
        }
        playCardSfx("stfu");
      }
      if (msg.type === "samCooldown") {
        // Host's window timeout (audit #11): clear the window, sync the
        // cooldown so Lemz's button doesn't re-arm early.
        setSamVotes([]);
        setSamWindowId(null);
        setSamSecondsLeft(null);
        setSamCooldownEndsAt(Math.min(msg.cooldownEndsAt, Date.now() + SAM_VOTE_WINDOW_MS));
      }
      // Sync mute state from host: when host mutes/unmutes, update
      // producer panel indicators so both panels stay in sync.
      if (msg.type === "muteGuest") {
        setMutedSeats((prev) => {
          const next = new Set(prev);
          if (msg.target === "all") {
            seats.forEach((s) => next.add(s));
          } else {
            next.add(msg.target as SeatId);
          }
          return next;
        });
      }
      if (msg.type === "unmuteGuest") {
        setMutedSeats((prev) => {
          const next = new Set(prev);
          if (msg.target === "all") {
            next.clear();
          } else {
            next.delete(msg.target as SeatId);
          }
          return next;
        });
      }
      // Guest self-unmuted: remove from muted set so the UI updates.
      if (msg.type === "guestSelfUnmuted") {
        setMutedSeats((prev) => {
          if (!prev.has(msg.seat)) return prev;
          const next = new Set(prev);
          next.delete(msg.seat);
          return next;
        });
      }
      // Guest self-toggled their mic: track the true state for display.
      // Host-mute display wins when both apply (handled at render).
      if (msg.type === "micState") {
        setSelfMutedSeats((prev) => {
          const next = new Set(prev);
          if (msg.selfMuted) next.add(msg.seat);
          else next.delete(msg.seat);
          return next;
        });
      }
      // A wrapper just mounted; re-announce the latest reset epoch so it
      // can catch up on any reset that fired before it was open.
      if (msg.type === "getResetEpoch" && resetEpochRef.current > 0) {
        if (import.meta.env.DEV) {
          console.log(
            "[producer] wrapper requested resetEpoch; re-broadcasting",
            resetEpochRef.current,
          );
        }
        sendRef.current?.({
          type: "cardReset",
          resetEpoch: resetEpochRef.current,
          ts: Date.now(),
        });
      }
      // Another producer dock changed the crown: mirror it, so this dock can't
      // re-send a crown that was cleared elsewhere (or miss one set elsewhere).
      if (msg.type === "mvp") {
        mvpRef.current = msg.seat;
        setMvpSeat(msg.seat);
      }
      // A wrapper just mounted (or refreshed mid-show); re-announce the
      // current roster and tracker so it doesn't show defaults until the
      // producer manually re-saves.
      if (msg.type === "getRoster") {
        sendRef.current?.({
          type: "rosterUpdate",
          names: roster,
          hostName,
          ts: Date.now(),
        });
        // Always re-broadcast the last tracker state so late joiners
        // see the tracker section immediately (even if it's empty/"Waiting...").
        sendRef.current?.({
          type: "trackerUpdate",
          title: lastTrackerRef.current.title,
          answers: lastTrackerRef.current.answers,
          ts: Date.now(),
        });
        // A refreshed overlay gets the crown back. Only while one is up: a
        // producer that just reloaded (null) must not clear a crown on screen.
        if (mvpRef.current) {
          sendRef.current?.({ type: "mvp", seat: mvpRef.current, layout, ts: Date.now() });
        }
      }
    },
    [roster, hostName, seats, tileSet, buzzOn, buzzOff, layout],
  );

  const { iframeRef, send } = useVdoNinja({ onMessage });
  // Preload card SFX so first play is instant (no network delay).
  useEffect(() => { preloadCardSfx(); }, []);

  // Keep the ref in sync so the listener (which captures `send` via the ref
  // to avoid a re-subscribe loop) always calls the live sender.
  useEffect(() => {
    sendRef.current = send;
  }, [send]);
  const overlayUrl = useMemo(() => buildOverlayDataOnlyUrl(), []);

  const saveRoster = useCallback(() => {
    setRoster(draftRoster);
    setHostName(draftHostName);
    persistRoster(draftRoster);
    saveHostName(draftHostName);
    send({ type: "rosterUpdate", names: draftRoster, hostName: draftHostName, ts: Date.now() });
  }, [draftRoster, draftHostName, send]);

  const setMvp = useCallback(
    (seat: SeatId | null) => {
      mvpRef.current = seat;
      setMvpSeat(seat);
      send({ type: "mvp", seat, layout, ts: Date.now() });
    },
    [send, layout],
  );

  const resetRoster = useCallback(() => {
    const fresh = defaultRoster();
    setDraftRoster(fresh);
    setDraftHostName("HOST");
  }, []);

  const fireResetCards = useCallback(() => {
    const epoch = Date.now();
    resetEpochRef.current = epoch;
    saveResetEpoch(epoch);
    send({ type: "cardReset", resetEpoch: epoch, ts: epoch });
    setFeed((prev) =>
      [
        { id: `f${feedIdRef.current++}`, ts: epoch, text: "Cards reset for all guests" },
        ...prev,
      ].slice(0, FEED_CAP),
    );
  }, [send]);

  // ── mute controls ────────────────────────────────────────────────────
  // Producer can mute/unmute individual guests or all at once.
  // These send the same muteGuest/unmuteGuest events the host uses.
  // No SILENCED overlay is triggered for individual mutes (only mute-all
  // shows the visual on the underlay). Producer mutes are mic control only.
  const toggleMute = useCallback((seat: SeatId) => {
    const isMuted = mutedSeats.has(seat);
    if (isMuted) {
      send({ type: "unmuteGuest", target: seat, ts: Date.now() });
      setMutedSeats((prev) => {
        const next = new Set(prev);
        next.delete(seat);
        return next;
      });
    } else {
      send({ type: "muteGuest", target: seat, ts: Date.now() });
      setMutedSeats((prev) => new Set(prev).add(seat));
    }
  }, [mutedSeats, send]);

  const muteAll = useCallback(() => {
    send({ type: "muteGuest", target: "all", ts: Date.now() });
    setMutedSeats(new Set(seats));
  }, [send, seats]);

  const unmuteAll = useCallback(() => {
    send({ type: "unmuteGuest", target: "all", ts: Date.now() });
    setMutedSeats(new Set());
  }, [send]);

  // ── STFU-on-Sam: Lemz's vote + live tally ────────────────────────────
  // Producer votes with the same samVote event guests use; "lemz" counts
  // toward the threshold. Producer never area-mutes (he's the camera, not
  // a mic in the show audio), so the result event is display-only here.
  // Audit #11: the mirror now enforces the same rules as the wrappers —
  // votes are window-scoped, the threshold derives from the layout, and
  // the cooldown (success OR timeout) gates Lemz's button.
  const [samCooldownEndsAt, setSamCooldownEndsAt] = useState<number | null>(null);
  const samThreshold = samVoteThreshold(layout);
  const lemzVote = useCallback(() => {
    if (samCooldownEndsAt !== null) return; // cooldown active — no voting
    const windowId = samWindowId ?? Date.now();
    send({
      type: "samVote",
      from: { kind: "lemz" },
      windowId,
      ts: Date.now(),
    });
    // VDO.Ninja doesn't echo back — count locally.
    setSamVotes((prev) => (prev.includes("lemz") ? prev : [...prev, "lemz"]));
    setSamWindowId((prev) => prev ?? windowId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [samWindowId, send, samCooldownEndsAt]);

  // Window countdown mirrors the guest side: windowId + SAM_VOTE_WINDOW_MS.
  useEffect(() => {
    if (samWindowId === null) {
      if (samWindowTimerRef.current !== null) {
        window.clearInterval(samWindowTimerRef.current);
        samWindowTimerRef.current = null;
      }
      setSamSecondsLeft(null);
      return;
    }
    const endsAt = samWindowId + SAM_VOTE_WINDOW_MS;
    const tick = () => {
      const remaining = Math.ceil((endsAt - Date.now()) / 1000);
      if (remaining <= 0) {
        setSamVotes([]);
        setSamWindowId(null);
        setSamSecondsLeft(null);
      } else {
        setSamSecondsLeft(remaining);
      }
    };
    tick();
    samWindowTimerRef.current = window.setInterval(tick, 1000);
    return () => {
      if (samWindowTimerRef.current !== null) {
        window.clearInterval(samWindowTimerRef.current);
        samWindowTimerRef.current = null;
      }
    };
  }, [samWindowId]);

  // Cooldown expiry (audit #11): clear the gate when it passes. Host's
  // clock is clamped to a sane bound on receipt; local clock clears it.
  useEffect(() => {
    if (samCooldownEndsAt === null) return;
    const remaining = samCooldownEndsAt - Date.now();
    if (remaining <= 0) {
      setSamCooldownEndsAt(null);
      return;
    }
    const t = window.setTimeout(() => setSamCooldownEndsAt(null), remaining);
    return () => window.clearTimeout(t);
  }, [samCooldownEndsAt]);

  const sendTracker = useCallback(() => {
    const title = (trackerTitle || "Tracker").toUpperCase();
    const payload = { title, answers: trackerDraft };
    lastTrackerRef.current = payload;
    saveCommittedTracker(payload);
    send({
      type: "trackerUpdate",
      title,
      answers: trackerDraft,
      ts: Date.now(),
    });
    setFeed((prev) =>
      [
        { id: `f${feedIdRef.current++}`, ts: Date.now(), text: `Answers sent: ${title}` },
        ...prev,
      ].slice(0, FEED_CAP),
    );
  }, [trackerTitle, trackerDraft, send]);

  const clearTracker = useCallback(() => {
    const empty = Object.fromEntries(SEAT_ORDER.map((s) => [s, ""])) as Record<SeatId, string>;
    const payload = { title: "", answers: empty };
    setTrackerDraft(empty);
    setTrackerTitle("");
    // Store the cleared state so late joiners get the empty tracker
    // (which shows "Waiting..." on guest side) rather than no tracker at all.
    lastTrackerRef.current = payload;
    saveCommittedTracker(payload);
    send({ type: "trackerUpdate", title: "", answers: empty, ts: Date.now() });
    setFeed((prev) =>
      [
        { id: `f${feedIdRef.current++}`, ts: Date.now(), text: "Answers cleared" },
        ...prev,
      ].slice(0, FEED_CAP),
    );
  }, [send]);

  const updateTile = useCallback(
    (seat: SeatId, axis: keyof Tile, delta: number) => {
      setTiles((prev) => {
        const next: TileMap = {
          ...prev,
          [seat]: { ...prev[seat], [axis]: Math.max(0, prev[seat][axis] + delta) },
        };
        saveCalibratedTiles(next, layout, tileSet);
        send({ type: "calibration", tiles: next, ts: Date.now(), set: tileSet });
        return next;
      });
    },
    [send, layout, tileSet],
  );

  const setTileValue = useCallback(
    (seat: SeatId, axis: keyof Tile, raw: string) => {
      const value = Number.parseInt(raw, 10);
      if (Number.isNaN(value) || value < 0) return;
      setTiles((prev) => {
        if (prev[seat][axis] === value) return prev;
        const next: TileMap = {
          ...prev,
          [seat]: { ...prev[seat], [axis]: value },
        };
        saveCalibratedTiles(next, layout, tileSet);
        send({ type: "calibration", tiles: next, ts: Date.now(), set: tileSet });
        return next;
      });
    },
    [send, layout, tileSet],
  );

  const resetTiles = useCallback(() => {
    const fresh: TileMap = defaultTilesFor(layout, tileSet);
    setTiles(fresh);
    saveCalibratedTiles(fresh, layout, tileSet);
    send({ type: "calibration", tiles: fresh, ts: Date.now(), set: tileSet });
  }, [send, layout, tileSet]);

  return (
    <div style={styles.shell}>
      <header style={styles.headerBar}>
        <span style={styles.brand}>GAMIFIED</span>
        <span style={styles.subBrand}>Producer panel</span>
      </header>

      <Section title="Roster names">
        <div style={styles.rosterGrid}>
          {seats.map((seat, i) => (
            <label key={seat} style={styles.rosterField}>
              <span style={styles.rosterFieldLabel}>{`Guest ${i + 1} · ${seat}`}</span>
              <input
                type="text"
                value={draftRoster[seat]}
                onChange={(e) =>
                  setDraftRoster((prev) => ({ ...prev, [seat]: e.target.value }))
                }
                style={styles.input}
                spellCheck={false}
              />
            </label>
          ))}
        </div>
        <label style={styles.rosterField}>
          <span style={styles.rosterFieldLabel}>Host name</span>
          <input
            type="text"
            value={draftHostName}
            onChange={(e) => setDraftHostName(e.target.value)}
            style={styles.input}
            spellCheck={false}
            placeholder="HOST"
          />
        </label>
        <div style={styles.row}>
          <button
            type="button"
            onClick={saveRoster}
            disabled={!rosterDirty}
            style={{
              ...styles.primaryButton,
              opacity: rosterDirty ? 1 : 0.5,
              cursor: rosterDirty ? "pointer" : "default",
            }}
          >
            Save & broadcast
          </button>
          <button
            type="button"
            onClick={resetRoster}
            style={styles.secondaryButton}
          >
            Reset to defaults
          </button>
          {!rosterDirty && (
            <span style={styles.hint}>No unsaved changes.</span>
          )}
        </div>
      </Section>

      <Section title="Mute controls">
        <div style={styles.row}>
          <button
            type="button"
            onClick={(e) => { muteAll(); e.currentTarget.blur(); }}
            style={{ ...styles.primaryButton, background: NEON.red, color: "#fff" }}
          >
            Mute all
          </button>
          <button
            type="button"
            onClick={(e) => { unmuteAll(); e.currentTarget.blur(); }}
            style={styles.secondaryButton}
          >
            Unmute all
          </button>
        </div>
        <div style={styles.rosterGrid}>
          {seats.map((seat) => {
            const isMuted = mutedSeats.has(seat);
            // Host-mute wins the display when both apply — the seat is
            // actually muted either way, but who silenced them matters.
            const isSelfMuted = !isMuted && selfMutedSeats.has(seat);
            return (
              <button
                key={seat}
                type="button"
                onClick={(e) => { toggleMute(seat); e.currentTarget.blur(); }}
                style={{
                  ...styles.muteSeatBtn,
                  ...(isMuted ? styles.muteSeatActive : {}),
                  ...(isSelfMuted ? styles.muteSeatSelf : {}),
                }}
              >
                <span style={styles.muteSeatName}>{roster[seat] || seat}</span>
                <span style={styles.muteSeatStatus}>
                  {isMuted ? "MUTED" : isSelfMuted ? "SELF-MUTED" : "LIVE"}
                </span>
              </button>
            );
          })}
        </div>
      </Section>

      <Section title="Buzz board">
        <BuzzPanel
          roster={roster}
          buzzingSeats={buzzingSeats}
          variant="producer"
          seats={seats}
          onSeatClear={(seat) => {
            buzzOff(seat);
            send({ type: "buzzOff", seat, ts: Date.now() });
          }}
        />
      </Section>

      <Section title="Reset cards">
        <div style={styles.row}>
          <ConfirmButton
            label="Reset all cards"
            confirmLabel="Click again to confirm"
            onConfirm={fireResetCards}
            style={{ ...styles.primaryButton, background: NEON.red, color: "#fff" }}
          />
          <span style={styles.hint}>
            Zeroes per-guest counters and re-enables both card buttons in every wrapper.
          </span>
        </div>
      </Section>

      <Section title="STFU on Sam">
        <div style={{ ...styles.row, flexWrap: "wrap", gap: 8 }}>
          <button
            type="button"
            onClick={lemzVote}
            disabled={samVotes.includes("lemz")}
            style={{
              ...styles.primaryButton,
              background: NEON.red,
              color: "#fff",
              opacity: samVotes.includes("lemz") ? 0.5 : 1,
              cursor: samVotes.includes("lemz") ? "not-allowed" : "pointer",
            }}
          >
            {samVotes.includes("lemz") ? "LEMZ VOTED" : "LEMZ: VOTE TO STFU SAM"}
          </button>
          <span style={styles.hint}>
            {samWindowId !== null
              ? `${samVotes.length}/${samThreshold} votes · ${samSecondsLeft ?? "?"}s left`
              : "No vote window open. Guests (or Lemz) start one by voting."}
          </span>
          {samCooldownEndsAt !== null && (
            <span style={{ ...styles.hint, color: NEON.amber }}>
              COOLDOWN {Math.max(0, Math.ceil((samCooldownEndsAt - Date.now()) / 1000))}s
            </span>
          )}
        </div>
      </Section>

      <Section title="MVP">
        <div style={styles.rosterGrid}>
          {seats.map((seat) => {
            const on = mvpSeat === seat;
            return (
              <button
                key={seat}
                type="button"
                onClick={(e) => { setMvp(on ? null : seat); e.currentTarget.blur(); }}
                style={{ ...styles.muteSeatBtn, ...(on ? styles.mvpSeatActive : {}) }}
              >
                <span style={styles.muteSeatName}>{roster[seat] || seat}</span>
                <span style={{ ...styles.muteSeatStatus, ...(on ? { color: NEON.gold } : {}) }}>
                  {on ? "MVP" : "Crown"}
                </span>
              </button>
            );
          })}
        </div>
        <div style={styles.row}>
          <button
            type="button"
            onClick={(e) => { setMvp(null); e.currentTarget.blur(); }}
            style={styles.secondaryButton}
          >
            Clear MVP
          </button>
          <span style={styles.hint}>
            Puts a crown on that guest's camera until you clear it. One MVP at a time.
          </span>
        </div>
      </Section>

      <Section title="Host tracker">
        <input
          type="text"
          value={trackerTitle}
          onChange={(e) => setTrackerTitle(e.target.value)}
          style={styles.input}
          spellCheck={false}
          placeholder="Tracker title..."
        />
        <div style={styles.trackerList}>
          {seats.map((seat) => (
            <label key={seat} style={styles.rosterField}>
              <span style={styles.rosterFieldLabel}>{`${seat} · ${roster[seat]}`}</span>
              <input
                type="text"
                value={trackerDraft[seat]}
                onChange={(e) =>
                  setTrackerDraft((prev) => ({ ...prev, [seat]: e.target.value }))
                }
                style={styles.input}
                spellCheck={false}
              />
            </label>
          ))}
        </div>
        <div style={styles.row}>
          <button
            type="button"
            onClick={sendTracker}
            style={{ ...styles.primaryButton, background: "#ffd700", color: "#0a0610" }}
          >
            Send to host
          </button>
          <button
            type="button"
            onClick={clearTracker}
            style={styles.secondaryButton}
          >
            Clear
          </button>
        </div>
      </Section>

      <Section title="Activity feed">
        {feed.length === 0 ? (
          <div style={styles.emptyFeed}>
            Listening for events… nothing yet.
          </div>
        ) : (
          <ul style={styles.feedList}>
            {feed.map((entry) => (
              <li key={entry.id} style={styles.feedRow}>
                <time style={styles.feedTime}>
                  {new Date(entry.ts).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                    second: "2-digit",
                  })}
                </time>
                <span style={styles.feedText}>{entry.text}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Calibration">
        <label style={styles.toggle}>
          <input
            type="checkbox"
            checked={calibrate}
            onChange={(e) => setCalibrate(e.target.checked)}
          />
          <span>Show coordinate editors</span>
          <span style={styles.hint}>
            Open the overlay with <code>?calibrate=1</code> to see the grid.
          </span>
        </label>
        {calibrate && (
          <div style={styles.calibGrid}>
            {seats.map((seat) => (
              <CalibCard
                key={seat}
                seat={seat}
                tile={tiles[seat]}
                defaults={defaultTiles}
                onNudge={(axis, delta) => updateTile(seat, axis, delta)}
                onSet={(axis, raw) => setTileValue(seat, axis, raw)}
              />
            ))}
          </div>
        )}
        {calibrate && (
          <div style={styles.row}>
            <ConfirmButton
              label="Reset to defaults"
              confirmLabel="Click again to confirm"
              onConfirm={resetTiles}
              style={styles.secondaryButton}
            />
          </div>
        )}
      </Section>

      {/* Hidden data-channel iframe — same pattern as /overlay. */}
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

// ── auth gate ───────────────────────────────────────────────────────────

interface ProducerAuthGateProps {
  onAuth: () => void;
}

/**
 * Centered password prompt shown when the local browser hasn't yet
 * persisted the producer auth token. On submit: compare against
 * PRODUCER_PASSWORD (constant-time-ish; the password lives in the
 * client bundle anyway so timing leaks aren't meaningful here),
 * persist on success, surface a brief error on failure.
 */
function ProducerAuthGate({ onAuth }: ProducerAuthGateProps) {
  const [draft, setDraft] = useState("");
  const [error, setError] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (draft === PRODUCER_PASSWORD) {
      persistProducerAuth();
      onAuth();
    } else {
      setError(true);
      setDraft("");
      // Tiny delay then focus again so the user can retry immediately.
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  };

  return (
    <div style={styles.gateShell}>
      <form onSubmit={submit} style={styles.gateCard}>
        <span style={styles.brand}>GAMIFIED</span>
        <span style={styles.gateTitle}>Producer panel</span>
        <span style={styles.gateHint}>Enter password to continue.</span>
        <input
          ref={inputRef}
          type="password"
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            if (error) setError(false);
          }}
          placeholder="Password"
          autoComplete="current-password"
          spellCheck={false}
          style={{
            ...styles.gateInput,
            borderColor: error ? NEON.red : NEON.panelEdge,
          }}
        />
        <button
          type="submit"
          disabled={!draft}
          style={{
            ...styles.primaryButton,
            opacity: draft ? 1 : 0.5,
            cursor: draft ? "pointer" : "default",
          }}
        >
          Unlock
        </button>
        <span
          style={{
            ...styles.gateError,
            visibility: error ? "visible" : "hidden",
          }}
        >
          Wrong password — try again.
        </span>
      </form>
    </div>
  );
}

// ── pieces ──────────────────────────────────────────────────────────────

interface SectionProps {
  title: string;
  children: React.ReactNode;
}

function Section({ title, children }: SectionProps) {
  return (
    <section style={styles.section}>
      <h2 style={styles.sectionTitle}>{title}</h2>
      <div style={styles.sectionBody}>{children}</div>
    </section>
  );
}

interface CalibCardProps {
  seat: SeatId;
  tile: Tile;
  /** Layout's factory defaults — used for the "edited" dirty flag. */
  defaults: TileMap;
  onNudge: (axis: keyof Tile, delta: number) => void;
  onSet: (axis: keyof Tile, raw: string) => void;
}

function CalibCard({ seat, tile, defaults, onNudge, onSet }: CalibCardProps) {
  const dirty =
    tile.x !== defaults[seat].x ||
    tile.y !== defaults[seat].y ||
    tile.w !== defaults[seat].w ||
    tile.h !== defaults[seat].h;
  return (
    <div style={{ ...styles.calibCard, borderColor: dirty ? NEON.amber : NEON.panelEdge }}>
      <div style={styles.calibHeader}>
        <span style={styles.calibSeat}>{seat}</span>
        {dirty && <span style={styles.calibDirty}>edited</span>}
      </div>
      {(["x", "y", "w", "h"] as const).map((axis) => (
        <CalibAxisRow
          key={axis}
          label={axis.toUpperCase()}
          value={tile[axis]}
          onNudge={(delta) => onNudge(axis, delta)}
          onSet={(raw) => onSet(axis, raw)}
        />
      ))}
    </div>
  );
}

interface CalibAxisRowProps {
  label: string;
  value: number;
  onNudge: (delta: number) => void;
  onSet: (raw: string) => void;
}

function CalibAxisRow({ label, value, onNudge, onSet }: CalibAxisRowProps) {
  // Local input state so typing isn't fought by parent re-renders mid-edit.
  const [draft, setDraft] = useState(String(value));
  // Sync down whenever the parent value changes (e.g., nudge button click).
  useEffect(() => {
    setDraft(String(value));
  }, [value]);
  return (
    <div style={styles.calibAxis}>
      <span style={styles.calibAxisLabel}>{label}</span>
      <NudgeButton onClick={() => onNudge(-10)} label="−10" />
      <NudgeButton onClick={() => onNudge(-1)} label="−1" />
      <input
        type="number"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => onSet(draft)}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        }}
        style={styles.calibInput}
      />
      <NudgeButton onClick={() => onNudge(1)} label="+1" />
      <NudgeButton onClick={() => onNudge(10)} label="+10" />
    </div>
  );
}

function NudgeButton({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <button type="button" onClick={onClick} style={styles.nudgeBtn}>
      {label}
    </button>
  );
}

// ── styles ──────────────────────────────────────────────────────────────

const styles: Record<string, CSSProperties> = {
  shell: {
    minHeight: "100vh",
    background: NEON.bg,
    color: NEON.text,
    fontFamily:
      '"Inter", system-ui, -apple-system, "Segoe UI", sans-serif',
    padding: "14px 16px 32px",
    display: "flex",
    flexDirection: "column",
    gap: 14,
  },
  headerBar: {
    display: "flex",
    alignItems: "baseline",
    gap: 10,
    paddingBottom: 4,
    borderBottom: `1px solid ${NEON.panelEdge}`,
  },
  brand: {
    fontSize: 14,
    letterSpacing: 4,
    fontWeight: 800,
    background: `linear-gradient(90deg, ${NEON.pink}, ${NEON.purple} 50%, ${NEON.cyan})`,
    WebkitBackgroundClip: "text",
    backgroundClip: "text",
    color: "transparent",
  },
  subBrand: {
    fontSize: 11,
    letterSpacing: 2,
    color: NEON.textDim,
    textTransform: "uppercase",
  },
  section: {
    background: NEON.surface,
    border: `1px solid ${NEON.panelEdge}`,
    borderRadius: 10,
    padding: "10px 12px 14px",
    display: "flex",
    flexDirection: "column",
    gap: 8,
  },
  sectionTitle: {
    margin: 0,
    fontSize: 11,
    fontWeight: 800,
    letterSpacing: 2,
    color: NEON.cyan,
    textTransform: "uppercase",
  },
  sectionBody: {
    display: "flex",
    flexDirection: "column",
    gap: 10,
  },
  rosterGrid: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
    gap: 8,
  },
  rosterField: {
    display: "flex",
    flexDirection: "column",
    gap: 3,
  },
  rosterFieldLabel: {
    fontSize: 10,
    letterSpacing: 1,
    color: NEON.textDim,
    textTransform: "uppercase",
  },
  trackerList: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
    gap: 8,
    marginTop: 8,
  },
  input: {
    appearance: "none",
    background: NEON.surfaceAlt,
    border: `1px solid ${NEON.panelEdge}`,
    borderRadius: 6,
    padding: "7px 9px",
    color: NEON.text,
    fontFamily: "inherit",
    fontSize: 14,
    fontWeight: 700,
    outline: "none",
  },
  row: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 10,
  },
  primaryButton: {
    appearance: "none",
    background: NEON.cyan,
    color: NEON.bg,
    border: 0,
    borderRadius: 6,
    padding: "8px 14px",
    fontSize: 12,
    fontWeight: 800,
    letterSpacing: 1.2,
    cursor: "pointer",
    fontFamily: "inherit",
    textTransform: "uppercase",
  },
  secondaryButton: {
    appearance: "none",
    background: "transparent",
    color: NEON.textDim,
    border: `1px solid ${NEON.panelEdge}`,
    borderRadius: 6,
    padding: "8px 12px",
    fontSize: 11,
    fontWeight: 700,
    letterSpacing: 1.2,
    cursor: "pointer",
    fontFamily: "inherit",
    textTransform: "uppercase",
  },
  hint: {
    fontSize: 11,
    color: NEON.textDim,
  },
  muteSeatBtn: {
    appearance: "none",
    background: NEON.surfaceAlt,
    color: NEON.text,
    border: `1px solid ${NEON.panelEdge}`,
    borderRadius: 6,
    padding: "8px 10px",
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    gap: 2,
    cursor: "pointer",
    fontFamily: "inherit",
  },
  // Host/producer mute: a darker red than the STFU accent so it reads apart from
  // the amber SELF-MUTED state at a glance (Sam's request; Lemz pick R1, 2026-11-18).
  muteSeatActive: {
    borderColor: "#d81e3c",
    background: `rgba(216, 30, 60, 0.14)`,
  },
  // Self-muted (guest clicked their own VDO.Ninja mic): amber, distinct
  // from the red host-mute so the producer can tell who silenced whom.
  // MVP: gold = highlight (design system).
  mvpSeatActive: {
    borderColor: NEON.gold,
    background: "rgba(255, 215, 0, 0.12)",
  },
  muteSeatSelf: {
    borderColor: NEON.amber,
    background: `rgba(255, 176, 0, 0.08)`,
  },
  muteSeatName: {
    fontSize: 13,
    fontWeight: 800,
    letterSpacing: 0.5,
  },
  muteSeatStatus: {
    fontSize: 10,
    fontWeight: 700,
    letterSpacing: 1.5,
    color: NEON.textDim,
    textTransform: "uppercase",
  },
  toggle: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    fontSize: 12,
    color: NEON.text,
    cursor: "pointer",
  },
  calibGrid: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))",
    gap: 8,
  },
  calibCard: {
    background: NEON.surfaceAlt,
    border: "1px solid",
    borderRadius: 8,
    padding: "8px 10px",
    display: "flex",
    flexDirection: "column",
    gap: 4,
  },
  calibHeader: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    paddingBottom: 4,
    borderBottom: `1px solid ${NEON.panelEdge}`,
    marginBottom: 4,
  },
  calibSeat: {
    fontSize: 13,
    fontWeight: 800,
    color: NEON.purple,
    letterSpacing: 1.5,
  },
  calibDirty: {
    fontSize: 9,
    fontWeight: 700,
    letterSpacing: 1.5,
    color: NEON.amber,
    textTransform: "uppercase",
  },
  calibAxis: {
    display: "grid",
    gridTemplateColumns: "20px 36px 32px 1fr 32px 36px",
    gap: 4,
    alignItems: "center",
  },
  calibAxisLabel: {
    fontSize: 11,
    color: NEON.textDim,
    fontWeight: 800,
  },
  calibInput: {
    appearance: "none",
    background: NEON.bg,
    border: `1px solid ${NEON.panelEdge}`,
    borderRadius: 4,
    padding: "4px 6px",
    color: NEON.text,
    fontFamily: "inherit",
    fontSize: 12,
    fontWeight: 700,
    textAlign: "center",
    outline: "none",
    minWidth: 0,
  },
  nudgeBtn: {
    appearance: "none",
    background: NEON.surface,
    color: NEON.text,
    border: `1px solid ${NEON.panelEdge}`,
    borderRadius: 4,
    padding: "3px 0",
    fontSize: 10,
    fontWeight: 700,
    cursor: "pointer",
    fontFamily: "inherit",
  },
  feedList: {
    listStyle: "none",
    padding: 0,
    margin: 0,
    maxHeight: 260,
    overflowY: "auto",
    display: "flex",
    flexDirection: "column",
    gap: 4,
  },
  feedRow: {
    display: "flex",
    gap: 10,
    alignItems: "baseline",
    padding: "5px 8px",
    background: NEON.surfaceAlt,
    border: `1px solid ${NEON.panelEdge}`,
    borderRadius: 5,
    fontSize: 12,
  },
  feedTime: {
    color: NEON.textDim,
    fontSize: 10,
    letterSpacing: 0.5,
    fontVariantNumeric: "tabular-nums",
    flex: "0 0 64px",
  },
  feedText: {
    color: NEON.text,
  },
  emptyFeed: {
    fontSize: 12,
    color: NEON.textDim,
    fontStyle: "italic",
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
  gateShell: {
    minHeight: "100vh",
    background: NEON.bg,
    color: NEON.text,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
    fontFamily:
      '"Inter", system-ui, -apple-system, "Segoe UI", sans-serif',
  },
  gateCard: {
    width: "min(360px, 100%)",
    background: NEON.surface,
    border: `1px solid ${NEON.panelEdge}`,
    borderRadius: 14,
    padding: "26px 24px",
    display: "flex",
    flexDirection: "column",
    gap: 12,
    alignItems: "stretch",
    boxShadow: `0 0 32px ${NEON.purple}33, 0 0 18px ${NEON.cyan}22`,
  },
  gateTitle: {
    fontSize: 13,
    letterSpacing: 2,
    color: NEON.textDim,
    textTransform: "uppercase",
    fontWeight: 800,
    textAlign: "center",
  },
  gateHint: {
    fontSize: 12,
    color: NEON.textDim,
    textAlign: "center",
  },
  gateInput: {
    appearance: "none",
    background: NEON.surfaceAlt,
    border: "1px solid",
    borderRadius: 8,
    padding: "10px 12px",
    color: NEON.text,
    fontFamily: "inherit",
    fontSize: 14,
    fontWeight: 700,
    outline: "none",
    letterSpacing: 1,
  },
  gateError: {
    fontSize: 11,
    color: NEON.red,
    textAlign: "center",
    minHeight: 14,
    letterSpacing: 0.5,
  },
};
