# AGENTS.md

Working reference for any agent or contributor touching this repo. Current state only. For how we got here, see [`ARCHITECTURE.md`](./ARCHITECTURE.md). For version history, see [`CHANGELOG.md`](./CHANGELOG.md). Feature specs live in `docs/` (STFU-on-Sam: [`docs/stfu-on-sam.md`](./docs/stfu-on-sam.md); URL parameters: [`docs/url-params.md`](./docs/url-params.md); forking: [`docs/forking.md`](./docs/forking.md); OBS scenes: [`docs/obs-scene-setup.md`](./docs/obs-scene-setup.md)).

## What this project is

Gamified is a real-time gamification overlay for a weekly video gameshow. Six guests, one host (Sam), one producer (Lemz) running OBS. The project adds a thin static layer on top of the existing VDO.Ninja + OBS setup — it does not replace it.

No backend server. Real-time events ride VDO.Ninja's P2P data channels. Hosted on Cloudflare Pages.

## Repositories

| Repo | Purpose | Branch |
|------|---------|--------|
| `lemz0x/gamified` | Production and all current development | feature branches off `main`, merged into `main` |
| `thaneclaw/gamified-hermes-staging` | Earlier development repo, unused since Aug 27 2026 | `staging` |

Production deploys from `lemz0x/gamified` `main` to `gamified-2e9.pages.dev`, and every other branch in that repo gets a preview URL (`<branch>.gamified-2e9.pages.dev`). As of December 2026 Lemz develops directly in `lemz0x/gamified`: feature branches are cut from `main` there, tested on the branch preview, then merged to `main` by Lemz. Work no longer passes through the staging repo, on purpose: its `staging` branch last received a commit on Aug 27 2026 and has nothing that `main` lacks.

## Tech stack

- React 18 + Vite 6 + TypeScript
- React Router 6, code-split via `React.lazy`
- Tailwind 4 + inline styles
- Self-hosted fonts: Orbitron 900 (display), Inter (body) at `/public/fonts/`
- VDO.Ninja IFRAME API for P2P data channels
- No backend, no server, no database

## Source files

```
src/
  App.tsx                    # Route definitions, React.lazy code-split
  main.tsx                   # Entry point
  index.css                  # Global styles + all CSS keyframes
  vite-env.d.ts
  cards.ts                   # Card definitions (STFU, WRAP IT UP, MIC DROP)
  emojis.ts                  # Reaction emojis (12), chat emojis (24), EMOJI_COLOURS
  coords.ts                  # Tile coordinates (1920x1080), SEAT_ORDER, guest layouts (4/6)
  components/
    BuzzPanel.tsx            # Buzz-in button component
    MutedTileOverlay.tsx     # Classic SILENCED treatment (guest tile variant + elliptical host variant)
    R5CardFx.tsx             # Round 5 card styles (?set=r5): camera effects, SILENCED, played card
    MvpCrown.tsx             # MVP crown on a guest's camera (overlay) + useMvpCrowns state
    MvpPanel.tsx             # MVP controls on the producer panel (one button per guest, Clear MVP)
  lib/
    vdoninja.ts              # VDO.Ninja iframe wrapper, event types, payload validation
    vdoninjaChat.ts           # VDO.Ninja chat plumbing (websocket, DOMParser sanitization)
    sfx.ts                   # SFX system (preloaded, cached, cloned per playback)
    pixelFont.ts             # Bold 5x7 pixel font as SVG paths (r5 lettering)
    auth.ts                  # Producer panel password gate (localStorage)
    sanitize.ts              # Shared sanitizeForOverlay (extracted from PlayRoute + ChatRoute)
    emojiAliases.ts          # Colon-autocomplete emoji aliases
    linkify.tsx              # URL detection + clickable link rendering in chat
  routes/
    PlayRoute.tsx            # Guest/host/editor wrapper
    UnderlayRoute.tsx        # OBS browser source, beneath camera layers
    OverlayRoute.tsx         # OBS browser source, top layer (featured chat, Sam's SILENCED wash, MVP crown)
    ProducerRoute.tsx        # Dockable producer panel
    ChatRoute.tsx            # Standalone chat UI (/chat + /editorchat)
    PreviewRoute.tsx         # Dev-only design preview at /preview; left out of production builds
```

## Routes

| Route | Purpose |
|-------|---------|
| `/play` | Guest/host/editor wrapper: VDO.Ninja iframe + cards + emoji + chat + buzz + mute |
| `/underlay` | OBS browser source beneath camera layers: emoji floats, card animations, STFU overlays, mute indicators, calibration |
| `/overlay` | OBS browser source above all sources: chat-to-screen, Sam's SILENCED wash, and (with `?set=r5`) the played card beside the player |
| `/producer` | Dockable producer panel: roster, mute controls, buzz board, Lemz cards (incl. the STFU-on-Sam vote), reset cards, panelist answers, MVP, activity feed, calibration |
| `/chat` | Standalone chat UI |
| `/editorchat` | Chat-only route for editor |
| `/preview` | Dev-only (`npm run dev`) design preview: r5 room with the real overlay components and the MVP panel |

## Architecture constraints (don't second-guess)

- **No backend server.** Real-time events ride VDO.Ninja's `sendData` API (P2P data channels). Adding a server requires explicit discussion.
- **Wrapper iframes VDO.Ninja, doesn't replace it.** No new peer connections, no video capture, no WebRTC. Guest upload bandwidth is the highest priority constraint.
- **Two-layer OBS architecture.** `/underlay` sits beneath OBS camera layers (emoji floats, card animations, STFU overlays). `/overlay` sits above all OBS sources (chat-to-screen). Both connect to VDO.Ninja independently as data-only codirectors.
- **One underlay browser source, nested as a scene.** Lives in a dedicated `_Overlay` scene added as a nested scene source on top of every other scene. One peer connection, no scene-switch reconnects.
- **Overlay cannot apply CSS filters to camera video.** The overlay/underlay is a separate OBS browser source. `filter: grayscale()` and `mix-blend-mode: saturation` do NOT work across OBS browser sources. All camera effects are painted as overlay divs.
- **Producer's Virtual Camera is what guests see.** Guests view the composited stream, not each other's raw feeds (`roombitrate=0`).

## Hard rules

1. Never add VDO.Ninja peer connections beyond what already exists.
2. Never write text inside the center 44% of the 1920x1080 underlay canvas unless asked.
3. Never use `localStorage` for shared state — per-browser only.
4. Never write to or assume access to a server.
5. Never break the VDO.Ninja chat path.
6. No emoji in code comments or UI text — use the configured set in `src/emojis.ts`.
7. Preserve the user's existing OBS scene structure.
8. No credentials in plain text in docs or source code — **accepted exception:** this is a no-backend static site, so room credentials necessarily ship in the client bundle: `room`/`hash`/`password` in `src/lib/vdoninja.ts`, `PRODUCER_PASSWORD` in `src/lib/auth.ts`, and guest push IDs in show links. The rule applies to *new* secrets: don't add credentials anywhere else (docs, comments, example URLs). **Anyone forking or sharing this repo MUST rotate all of these** — checklist in `docs/forking.md`.
9. The audience only ever sees `/underlay` and `/overlay`. A bug on those two routes outranks any producer-panel or guest-wrapper bug.

**Accepted risks (Lemz, Oct 21 2026).** These were reviewed with Lemz and left unfixed on purpose. Do not fix them or report them again as findings without his sign-off:

- Anyone in the VDO.Ninja room can send any event. There is no sign-in for commands.
- One host tab at a time. Two open host tabs are unsupported.
- Two first votes landing in the same instant can race each other.
- A guest who refreshes mid-show does not get their mute state back. The host re-mutes from the panel if needed.

**What a mute shows on camera (Lemz's decision).** The SILENCED treatment paints for a successful STFU-on-Sam and for a mute-all only. An individual mute by the host or the producer is audio-only: no wash and no badge on the camera. Do not add one.

## Build workflow

1. Feature branch off `main` in `lemz0x/gamified`
2. `npm run build` must pass (tsc + vite)
3. Commit with imperative subject + body explaining the why
4. Push the branch; Cloudflare Pages builds a preview URL for it
5. Lemz tests on the branch preview and merges the branch to `main` himself
6. After a merge, every open surface has to move to the new build before the next show. See "After every release" in [`docs/obs-scene-setup.md`](./docs/obs-scene-setup.md)

## Cards

Three cards, reset by producer between rounds. STFU (1 use), WRAP IT UP (3 uses), MIC DROP (3 uses) per topic per guest. WRAP IT UP and MIC DROP can also be played on Sam; STFU on Sam is the vote. Lemz's cards from the producer panel have no limits. Playing STFU locks both the STFU and WRAP IT UP buttons for 10s. Playing WRAP IT UP does not start any cooldown. MIC DROP is never affected:

| Card | ID | Color | Effect |
|------|----|-------|--------|
| SHUT THE !@#$ UP | `stfu` | Red #ff2e6b | Mutes all guests except player for 10s. Locks STFU + WRAP IT UP buttons for 10s. SILENCED overlay. |
| WRAP IT UP! | `wrapitup` | Orange #ff7700 | Time's up nudge. Locked when STFU is played, but playing it does not start a cooldown. |
| MIC DROP | `micdrop` | Green #00d96b | Crown the speaker |

## Key systems

**STFU mute:** Dual-flag system (`hostMutedRef` + `stfuMutedRef`) with single circuit-breaker (150ms interval re-asserting `mic: false`). Per-seat mute reasons prevent stacking orphans. SILENCED overlay uses Aria's layered approach (base wash, vignette, pink border ring, label animation). No `mix-blend-mode`.

**STFU-on-Sam (v1.7):** Guest vote mechanic landing a 10s hard-mute on the host. Host wrapper is the sole committer: it evaluates the threshold (2-of-4 / 3-of-6 via `samVoteThreshold(layout)` in `vdoninja.ts`, derived from its own URL layout) and emits the one `samStfu`; guest wrappers display tallies but only act on the result event, so a host reload can only orphan a window (timeout = refund, never a phantom result). 60s vote window, flat 10s cooldown synced via `cooldownEndsAt` (clamped against clock skew). Voting reserves the voter's STFU card (refund on timeout); success burns it. Non-voters get the area-mute. Full spec: `docs/stfu-on-sam.md`.

**Self-mute visibility (`micState`):** Guest wrappers broadcast their true mic state on every self-toggle; suppressed while a force mute is active and republished when it clears. Producer seat buttons + host mute panel show three states: LIVE (neutral), SELF-MUTED (amber), MUTED (red); host-mute wins display when both apply. Display-only; no mute machinery reacts to it.

**Individual unmute releases mute-all force (Oct 21):** An individual `unmuteGuest` for a seat now clears that seat's `muteAllRef` (the panel and underlay already cleared their state); the circuit breaker self-stops for the seat. Guests still cannot self-unmute out of a mute-all. Full reasoning: `docs/vdo-ninja-integration.md`.

**Per-seat STFU wash expiry (underlay):** Timed "stfu" washes (ordinary card + Sam-vote area mute) record per-seat deadlines swept once per second; one effect's expiry can no longer clear another's still-active wash. Legacy single-timeout path removed.

**Card reservation:** A Sam vote reserves the STFU card immediately (locked for the ordinary card path); success converts the reservation to a burn, timeout refunds it. One per-topic card cannot pay for two actions.

**Route error boundary:** `RouteErrorBoundary` in `App.tsx` wraps all routes. Overlay surfaces paint transparent (safe air) on render errors; panel surfaces show a refresh note. Errors log to the browser console. Secondary containment behind payload validation.

**Sprite concurrency caps:** Emoji per-seat 30, card sprites 4, source auras 8. Burst events drop-oldest rather than exhausting the recording browser.

**STFU sender cooldown:** VDO.Ninja does not echo P2P events back to the sender. Without a local cooldown, the guest who plays STFU could immediately play WRAP IT UP while all other guests were locked. Fix: `startStfuCooldown()` helper is called from both the inbound `onMessage` handler and the local `playCard` function. Cooldown uses absolute expiry time (`cooldownEndsAtRef`) instead of decrementing state, so delayed interval callbacks in OBS CEF can't extend it past 10 real seconds.

**Self-mute tracking:** `selfMutedRef` tracks manual mic mutes via VDO.Ninja's `mic-mute-state` event (both directions). When STFU or host-mute clears, `reconcileMic` checks this ref and does NOT force-unmute a guest who muted themselves.

**Late joiner sync:** Wrappers, the underlay and the overlay send `getRoster` on mount (1.5s delay for channel setup). Producer re-broadcasts current roster, host name, last tracker payload, and the MVP crown while one is up. Mirrors the `getResetEpoch` handshake pattern.

**Layout on events:** the r5 collection has one Overlay source for both the 4- and 6-guest scenes, so its URL can't say which show is on. `cardPlay`, `chatToScreen` and `mvp` carry the sender's layout (optional; guests, the host, the chat dock and the producer all have `?layout=` in their own URL). The overlay uses it and falls back to its own `?layout=` for older senders. Seats L3/R3 are always six-guest.

**MVP crown:** producer panel MVP section, one guest at a time, sends `mvp` (`seat` or `null` to clear). The overlay draws the pixel crown + MVP tag perched on the inner top corner of that guest's camera frame (`MvpCrown`, style `pixel-tag`). Clearing, or crowning a different guest, lets the old crown lift off rather than cutting it (`useMvpCrowns`, shared with `/preview`). Memory only on the producer (not persisted). No gold glow round the camera: gold glow means "just played a card".

**Host tracker ("Panelist answers" on the producer panel since 2026-12-16):** Producer types per-seat answers, sends via `trackerUpdate` P2P event. Host display shows 2x3 grid below buzzers. Dark cards (#0e0e16), Orbitron font, gold accent. Committed tracker persists to `localStorage` (`gamified.tracker.v1`) via `saveCommittedTracker()`. On producer mount, state initializes from `loadCommittedTracker()`. `sendTracker` and `clearTracker` both persist. `lastTrackerRef` initializes from localStorage (not null), so a producer refresh still serves the correct tracker to late joiners.

**Effective label sync:** `PlayRoute` maintains `effectiveLabel` state + `effectiveLabelRef`, updated on `rosterUpdate`. Local chat messages, card sender identity, emoji sender identity, header display, and featured chat attribution all use `effectiveLabel` instead of the stale URL parameter `identity.label`. This ensures display names update live when the producer changes roster names mid-show.

**SFX:** Card sounds preloaded, cached, cloned per playback. Source files pre-attenuated at 50%. HTML5 volume 0.4. Cache-busting via `SFX_VERSION` (currently `v7`). Plays on underlay, wrapper, and producer. Clone cleanup on both `ended` and `error` events. DEV-only console logging.

**Square camera publish:** Guest iframes publish with `aspectratio=square` (1:1, 1080x1080), `contenthint=detail` (prioritize resolution), and 30fps cap. Saves upload bandwidth since OBS uses square cutouts. Only affects guest iframes — host and overlay are unaffected.

**Buzzer:** Buzz-in panel with 300s auto-off. Producer can clear individual stuck buzzers by clicking the buzzing seat in the buzz board. Crash leaves buzz "on" until manual toggle (producer clear or guest re-toggle).

**Producer panel:** ConfirmButton component replaces `window.confirm()` (which is suppressed in OBS CEF docks). Two-step click with 3s auto-disarm.

**Chat:** Capped at 300 messages per panel (PlayRoute + ChatRoute). Prevents unbounded memory growth during multi-hour shows.

**Emoji floats:** Randomized font size (44-64px), duration (±200ms), and rotation (±10deg) per sprite for visual variety. Sender-side throttle (150ms) prevents data channel flooding from rapid clicking.

**postMessage security:** Origin allow-list for VDO.Ninja domains. Closes the unmounted-iframe gap where any origin could reach callbacks.

**Underlay sweep:** Prunes expired sprites every 250ms. Returns the same array reference when nothing changed to avoid unnecessary React re-renders.

**Producer panel order:** Roster names > Mute controls (individual + mute-all, three-state LIVE/SELF-MUTED/MUTED display) > Buzz board > Lemz cards (MIC DROP and WRAP IT UP on any guest or Sam, no limits; Lemz's STFU-on-Sam vote + live tally) > Reset cards > Panelist answers (the host tracker) > MVP > Activity feed > Calibration.

**Cards on Sam and Lemz's cards (2026-12-16):** guests can play WRAP IT UP and MIC DROP on Sam (`cardPlay.targetSeat: "host"`, normal limits; never STFU, which stays the vote). Its effect paints on `/overlay` over Sam (`R5SamCardFx`), never on the underlay (beneath his camera). Lemz plays from the producer panel with no limits; on r5 his lizard pfp pops up at the desk front with the card (`LemzPlay.tsx`; he wears a Santa hat 1 December to 1 January). The STFU-on-Sam result on r5 has no centre text: Sam gets the STFU slam (`R5SamStfuFx`, on `/overlay`), each guest voter's STFU card appears beside their camera, plus the lizard if Lemz voted (`samStfu.layout` places them).

**Design preview (dev only):** `npm run dev`, then `/preview`. Paints the r5 room (art from the local design repo over http, default `http://127.0.0.1:8781/`) with the real overlay components, with controls for played cards, the MVP crown, featured-chat width and Sam. Only routed when `import.meta.env.DEV`, so it never ships.

**Performance:** `React.memo` on all sprites, `React.lazy` per route, single sweep sprite removal (no re-render when idle), self-hosted fonts, static inline styles.

**Payload validation:** Runtime guard on data-channel events. Validates event types, seat IDs, strings, numbers.

**Debug HUD:** `?calibrate=1` shows calibration grid, `?debug=1` shows connection status chip (with the active set and layout). Both on `/underlay` only.

**Round 5 set (`?set=r5`, v1.8):** one URL param switches the round 5 OBS collection to `TILES_R5` and the round 5 card styles (`src/components/R5CardFx.tsx`, pixel font `src/lib/pixelFont.ts`). Underlay: pixel lettering with a stepped 3D edge, STFU glitch slam with bars, neon stopwatch, chrome mic PNG, glows clipped to the picture above the name plate (the plate covers the bottom 14 px of every camera), SILENCED pixel tag in STFU red. Overlay: the played card beside the player's camera (`placeCard`), Sam's beside his shoulder (`placeHostCard`), Lemz's lizard at the desk front (`LemzPlay`), WRAP IT UP / MIC DROP on Sam over his camera (`R5SamCardFx`); no centre announcement under r5, including the STFU-on-Sam result. **Both the Underlay and the Overlay in the r5 collection must carry `set=r5`**, or card plays go silent on stream (underlay suppresses the announcement, a classic overlay ignores `cardPlay`). Absent `set` = classic, unchanged. Overlay takes the layout from each event (see Layout on events), its own `?layout=` only as a fallback.

**Cache headers:** `/*` serves `no-cache` so SPA routes always pick up fresh deploys. `/assets/*` and `/fonts/*` are immutable (content-hashed). `/sfx/*` has 7-day TTL with `SFX_VERSION` query param as cache-buster.

## Design system

| Token | Value |
|-------|-------|
| Background | #0a0a0a |
| Panel BG | #0e0e16 |
| Panel edge | #1f1f30 |
| Text | #f0f0f8 |
| Text dim | #8a8aa3 |
| STFU red | #ff2e6b |
| MIC DROP green | #00d96b |
| Source aura gold | #ffd700 |
| WRAP IT UP orange | #ff7700 |
| Cyan | #22e2ff |
| Purple | #a855ff |
| Pink | #ff2e9f |

Color semantics: cyan = audience/chat, pink = decorative/producer buttons, gold = highlight, red = disruption, green = success, orange = warning. Fonts: Orbitron 900 display, Inter body. Both self-hosted.

**Deliberate picks (Lemz, 2026-11-18; do not "correct" these):** r5 player glow uses design-system gold `#FFD700` (`255,215,0`). r5 SILENCED uses the STFU red family: tag `#ff4466` to `#d0103a`, pixel drop `#7e0a24`, wash and ring `rgba(255,46,90,...)`. MIC DROP stays `#00d96b`. Host mute on the producer and host panels is a darker red (`#d81e3c` producer border; host rows `#b0182f` border, `#ff3a4f` name), separate from the `#ff2e6b` STFU accent, so it reads apart from SELF-MUTED amber `#ffb000`.

## Tile coordinates (1920x1080)

Defaults in `src/coords.ts` — the software's source of truth. Tile sizes and positions are **design-dependent** (they mirror the producer's OBS scene collection; ~290px 6-guest, 350px 4-guest as of Oct 2026). Do not hardcode doc numbers; recalibrate via `?calibrate=1` whenever the scene geometry changes. Overrides persist per-machine in `localStorage`, per layout.

**6-guest layout (`TILES`):**

```ts
L1: { x: 94,   y: 53,  w: 280, h: 280 }  // top-left
L2: { x: 94,   y: 382, w: 280, h: 280 }  // middle-left
L3: { x: 94,   y: 717, w: 280, h: 280 }  // bottom-left
R1: { x: 1544, y: 53,  w: 280, h: 280 }  // top-right
R2: { x: 1545, y: 385, w: 280, h: 280 }  // middle-right
R3: { x: 1544, y: 719, w: 280, h: 280 }  // bottom-right
```

**4-guest layout (`TILES_4`, measured from the "Gamified (4 guests)" scene collection Sep 16):**

```ts
L1: { x: 62,   y: 139, w: 350, h: 350 }  // top-left
L2: { x: 62,   y: 586, w: 350, h: 350 }  // bottom-left
R1: { x: 1509, y: 140, w: 350, h: 350 }  // top-right
R2: { x: 1508, y: 587, w: 350, h: 350 }  // bottom-right
// L3/R3 do not exist in this layout; LAYOUT_SEATS["4"] never includes them.
```

**Round 5 set (`TILES_R5`, `?set=r5`, Nov 2026):** the set refresh lives in its own OBS scene collection. Its Underlay AND Overlay sources add `&set=r5` (and the producer panel URL too, when calibrating it), which picks these six-guest defaults and a separate calibration slot (`gamified.tiles.calibrated.r5.v1`). Without the param everything uses the classic maps above, so the old collection keeps working unchanged. Four-guest geometry is the same in both sets (verified against the r5 scene JSON 2026-11-18).

```ts
L1: { x: 84,   y: 26,  w: 300, h: 300 }  // top-left
L2: { x: 84,   y: 366, w: 300, h: 300 }  // middle-left
L3: { x: 84,   y: 706, w: 300, h: 300 }  // bottom-left
R1: { x: 1536, y: 26,  w: 300, h: 300 }  // top-right
R2: { x: 1536, y: 366, w: 300, h: 300 }  // middle-right
R3: { x: 1536, y: 706, w: 300, h: 300 }  // bottom-right
```

**Host tile (`HOST_TILE`, Sam Cam):** `{ x: 521, y: 498, w: 902, h: 507 }` — Sam Cam is a chroma-keyed VDO.Ninja browser source (`?view=Host1`) scaled 0.4688 into this box. Position confirmed constant across 4- and 6-guest layouts. OBS layering rules: `docs/obs-scene-setup.md`. **r5 (`HOST_TILE_R5`):** `{ x: 493, y: 446, w: 932, h: 524 }`: Sam Cam was moved and enlarged in the r5 collection (scale 0.4854, read 2026-12-03); override slot `gamified.tiles.host.r5.v1`.

Center area (~x:540 to x:1380, y:150 to y:640) reserved for producer's topic graphics. Do not render there.

## Communication style

The user (Lemz) is technical but not a software engineer. One-sentence rationales when helpful, no lecturing. Show diffs for meaningful changes. Ask before guessing.
