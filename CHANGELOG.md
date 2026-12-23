# Changelog

All notable changes to Gamified are documented here. Versions follow the show's internal versioning, not semver.

---

## [Unreleased] — branch `feat/lizard-santa-hat`, 2026-12-23

### Added
- **Santa hat on Lemz's lizard:** worn from 1 December to 1 January (the browser's clock), then off by itself. Same size, spot and bounce. If the hat picture fails to load, the plain lizard shows (`LemzPlay.tsx`, `public/lemz/lizard_santa.png`).

---

## [v1.10] — 2026-12-16 (PR #74)

Follow-ups from the Dec 9 show (three guests, so Sam played along like a panelist).

### Added
- **Cards on Sam:** guests can play WRAP IT UP and MIC DROP on Sam, from the same target picker, using their normal limits. The effect paints over Sam on `/overlay` (`R5SamCardFx`: an elliptical flash with no ring, since he's keyed onto the set). STFU on Sam stays the 2-of-4 / 3-of-6 vote. `cardPlay.targetSeat` can now be `"host"` (never for STFU).
- **Lemz cards:** a producer panel section with MIC DROP and WRAP IT UP for any guest or Sam, no limits, plus the STFU-on-Sam vote button. On stream (r5) Lemz's lizard pfp pops up at the desk front, left of the dial, the card lands beside him, then he slides back down (`src/components/LemzPlay.tsx`, `public/lemz/lizard.png`). He sits a little below the frame edge so the bounce never shows a gap.
- `/preview` "Lemz plays" view with the real Lemz cards panel, the STFU-on-Sam result, lizard size/card size sliders; the Sam view shows cards on Sam. The preview defaults to the live OBS art (smoked oak bronze desk, dusk room, B15 banner).

### Changed
- **STFU-on-Sam result (r5):** no centre text across the jumbotron. It reads like regular STFU plays, all at once when the vote lands: the STFU slam on Sam (the guests' "SHUT THE !@#$ UP!!" text with a red flash that fades inside his frame, then SILENCED), each guest voter's STFU card beside their camera, and Lemz's lizard if he voted. `samStfu` carries the host's `layout` so the cards land beside the right cameras. The classic set keeps its centre announce.
- **Producer panel order:** Roster names > Mute controls > Buzz board > Lemz cards > Reset cards > Panelist answers (renamed from Host tracker) > MVP > Activity feed > Calibration.

---

## [v1.9] — 2026-12-09 (PR #73)

Fixes from the first four-guest r5 show, plus the MVP crown.

### Added
- **MVP crown:** an MVP section on the producer panel (one button per guest, plus Clear MVP) sends a new `mvp` event. The overlay draws a gold pixel crown with an MVP tag perched on that guest's camera frame, at the inner top corner, until it's cleared, then lifts off; crowning a different guest lifts the old crown off while the new one drops (2026-12-09, from Hermes's review) (`src/components/MvpCrown.tsx`, Lemz's pick B). With six guests it sits a little lower on every camera. Clear MVP is always clickable, so a reloaded producer dock can still take a crown off screen. The MVP controls are one shared component (`MvpPanel`), also shown on `/preview`. The producer re-sends it on `getRoster` while a crown is up, and the overlay now sends `getRoster` on load, so a refreshed overlay gets the crown back. It is never persisted, so last week's crown can't come back.
- **Dev-only `/preview` page** (`npm run dev`, then `/preview`): the r5 room with the real overlay components and controls for played cards, crown styles, featured-chat width and Sam. It is not in production builds.

### Fixed
- **Four-guest played cards landed between the rows.** The r5 collection has one Overlay source for both layouts and its URL has no `layout`, so 4-guest cards used six-guest positions. `cardPlay` and `chatToScreen` now carry the sender's layout (optional, validated; guests and the chat dock already know theirs), and the overlay uses it, falling back to its URL for older senders. Top-row cards now sit beside the camera at full size, overlapping the jumbotron's edge a little, instead of above it (Lemz). Six-guest positions are unchanged.
- **Featured chat in four-guest shows** is capped at 1040 px (was 1100), clear of the bottom name plates. Six guests keep 1100.
- **Sam's r5 position:** Sam Cam was moved and enlarged in the r5 collection (493,446, 932x524). The r5 default is now `HOST_TILE_R5`, with its own override slot (`gamified.tiles.host.r5.v1`), so SILENCED-on-Sam centres on him. His played card stands on the desk top whatever his size.

### Deploying
- Every surface has to be on the new build for the layout fix: refresh the Overlay, the guests and the chat dock after the deploy (an old sender or an old overlay falls back to the six-guest guess).

---

## [v1.8] — 2026-11-18

Round 5 set refresh. Everything visual in this release is behind `?set=r5`, which only the round 5 OBS scene collection carries; without it every route behaves as v1.7 (one exception: the featured-chat fix below applies everywhere).

### Added
- **Round 5 tiles (`?set=r5`):** six-guest 300x300 map `TILES_R5` (x 84/1536, rows y 26/366/706) on `/underlay`, `/overlay` and `/producer`, with its own calibration slot `gamified.tiles.calibrated.r5.v1`. The classic `TILES` map and keys are unchanged.
- **Round 5 card styles** (`src/components/R5CardFx.tsx`, `src/lib/pixelFont.ts`, Lemz's picks from the v6 mockups): bold 5x7 pixel lettering drawn as SVG (no font file) with a stepped 3D edge on the target camera; STFU slam with a short cyan/pink glitch and four bars running down once; neon stopwatch that drains, then rings (replaces the alarm clock emoji); chrome mic image falling through (`public/cards/mic_chrome.png`, replaces the mic emoji); edge glows clipped to the visible picture; SILENCED as a stepped pixel tag in STFU red with a red wash and ring.
- **Played card on `/overlay`:** a pixel card slaps down beside the player's camera, outside the topic area and clear of every camera (STFU stays for the 10 s mute, the others 4.5 s). Sam's plays get one too, standing on the desk just right of his shoulder (anchored to `HOST_TILE`); Lemz's producer plays show none. Under r5 the underlay's centre "X played Y on Z" box is off: the card shows who played it.
- **Calibration events carry their set** (`calibration.set`, optional; absent = classic): receivers ignore events for the other set, so a classic producer can never move r5 tiles and vice versa.
- **`?debug=1` chip shows the active set and layout** on `/underlay`, to catch an r5 collection whose Underlay and Overlay disagree.

### Changed
- **r5 camera glows are a soft halo** (blur only, no spread): strongest at the edge, fading to the middle, with no solid line around the camera. Same for the SILENCED ring.
- **r5 SILENCED on Sam:** the STFU-on-Sam result now draws the round 5 pixel tag on Sam with a soft red wash that fades out inside his frame (classic keeps the old label). Sam's tile is read at the moment of the result, so a host calibration saved after the Overlay loaded is used.
- **Self-muted guests show the muted mic icon** on the host panel (still amber), instead of the speaker icon.
- **Darker host-mute red** on the producer seat buttons (`#d81e3c`) and Sam's host panel rows (`#b0182f` border, `#ff3a4f` name), so host mute reads apart from the amber SELF-MUTED state (Sam's request). On-stream washes unchanged.
- **Overlay layout:** `/overlay` now reads `?layout=` (default 6). On a 4-guest show the Overlay URL MUST carry `layout=4`, like the Underlay; an event naming seat L3 or R3 is always placed as six-guest. (Superseded in the next release: the live collection shares one Overlay between both layouts, so events now carry the layout.)

### Fixed
- **Featured chat fade** (from staging `414127e`): the fade wrapper is keyed per message, so a second featured chat inside 15 s gets its own full fade instead of the first one's clock, and a third is no longer lost.

### Verified
- **4-guest geometry for r5:** the camera holes in the round 5 collection match `TILES_4` (350 px at 62,139 / 62,586 / 1509,139.5 / 1508,587, measured from the scene JSON on 2026-11-18; cameras scaled up behind a hole, like Guest1 and Guest4, are deliberate framing and cropped by the set). r5 keeps sharing `TILES_4`.

---

## [v1.7] — 2026-10-21

### Added
- **Guest layouts (4/6):** `?layout=4` URL param selects the 4-guest OBS scene geometry (2×2, 350×350 tiles measured from the "Gamified (4 guests)" scene collection). Applies to `/play`, `/underlay`, `/producer`, `/chat`, and `/editorchat`. Seat count, tile positions, STFU area-mute, mute-all, buzz board, tracker, roster, host mute panel, and card target picker all gate to the layout's seats; effects never paint on empty set space. Layout-aware STFU-on-Sam threshold (2-of-4 / 3-of-6) via `samVoteThreshold` in `vdoninja.ts`.
- **Per-layout calibration:** tile calibration overrides persist per layout (6-guest keeps the legacy localStorage key; 4-guest uses its own), so nudges never cross-contaminate.
- **STFU on Sam:** guests (plus the producer) vote to hard-mute the host for 10s. 60s vote window anchored at the first vote, no withdrawal, votes auto-expire; card reservation with timeout-refund (the vote reserves the STFU card, burned only on success); voter-name announce; flat 10s synced cooldown after success and timeout (host's `cooldownEndsAt` syncs every tab); host wrapper is the sole committer (audit #3). Host link MUST carry the same `?layout=` as the guests; it derives the vote threshold from its own URL. Sam's SILENCED treatment paints on `/overlay` above his cam (elliptical variant, `fa3d560`/`e3001e1`); the underlay keeps a below-camera copy. Full spec: `docs/stfu-on-sam.md`.
- **Self-mute visibility:** `micState` broadcast on every guest self-toggle (suppressed during force mutes). Producer + host panels show LIVE green / SELF-MUTED amber / MUTED red; host-mute wins display. Republished after a force mute clears (audit #12). State is transient like buzz.
- **Deep payload validation + route error boundary** (audit #1/#14): inbound data-channel payloads are validated per type (seat IDs, bounded strings, tile geometry, roster completeness) before any surface acts on them; `RouteErrorBoundary` in `App.tsx` contains render crashes; the overlay paints transparent (safe air), panels show a refresh note.

### Changed
- **Producer link generator removed** (`bf7bb52`): the "Guest links" section was added to the producer panel and then removed before this release; links are hand-built from the show doc (formats in the README and `docs/stfu-on-sam.md`). Listed here so nobody hunts for a UI that no longer exists.
- **Individual unmute releases mute-all force** (audit #2): the host (or producer) unmuting one seat after a mute-all releases that seat's hard lock; no longer necessary to unmute everyone. Guests still cannot self-unmute out of a mute-all.
- **Per-seat STFU wash expiry** (audit #9): the underlay runs a 1s per-seat sweeper so one effect's wash expiry no longer wipes another effect's wash on the same tile.
- **Card reservation semantics** (audit #13): a Sam vote reserves the voter's STFU card at vote time; success burns it, timeout refunds it; one card can never pay for two actions.
- **Producer Sam-vote mirror rules** (audit #11): the producer's vote and tally follow the wrapper rules exactly.
- **Sprite concurrency caps** (audit #14): `CARD_SPRITE_CAP` 4 live card sprites, `AURA_SPRITE_CAP` 8 auras, 30 emoji sprites per seat; oldest dropped when the cap is hit.
- **Vote expiry + cooldown clamping** (audit #4/#5): late votes after the local window closes are ignored; cooldowns clamp to absolute expiry so delayed OBS CEF interval callbacks can't stretch them.
- `parseSeat` rejects out-of-range seats for the active layout (seat 5/6 links fail with the missing-params help screen on a 4-guest show instead of mapping to phantom seats).
- **VDO.Ninja integration deep dive** (`docs/vdo-ninja-integration.md`): iframe API transports, `mic-mute-state` event firing rules, `iframetarget` requirement, codirector topology, postMessage security, advisory vs force mute architecture, `reconcileMic` bidirectional bug history, full event type reference.
- **OBS/CEF gotchas** (`docs/obs-cef-gotchas.md`): Source Record encoder defaults, audio crackling diagnosis, emoji codepoint compatibility, focus ring fix, chat auto-scroll rule, dual-OBS bandwidth math.
- **VDO.Ninja quality parameters** (`docs/vdo-ninja-quality-params.md`): full URL parameter research with rationale, rejected alternatives, OBS encoder settings, verification steps.
- **Mute sync architecture** section added to `ARCHITECTURE.md` with flow diagrams and the three-ref system.
- **Docs sync round** (this release): STFU-on-Sam doc marked shipped; README host-link `layout=4` rule and corrected producer panel section list; event-types table rewritten from `VALID_TYPES` in `docs/vdo-ninja-integration.md` (19 real events, 5 phantom entries deleted); new docs: `docs/forking.md` (credential rotation checklist + threat model), `docs/obs-scene-setup.md` (scene stack best practices), `docs/url-params.md` (canonical URL parameter reference).

---

## [v1.6] — 2026-08-12

### Added
- **Square camera publish:** guest cameras now publish 1:1 square (`aspectratio=square`) with `contenthint=detail` and 30fps cap. Saves upload bandwidth vs 16:9 since OBS uses square cutouts. Only affects guest iframes, not host or overlay.
- **OBS Source Record setup guide:** `docs/obs-source-record-setup.md` documents guest ISO recording via OBS Source Record plugin.

### Added
- **Two-layer OBS architecture:** overlay system split into `/underlay` (beneath camera layers) and `/overlay` (top-layer, above all sources)
- **Chat-to-screen feature:** producer can select chat messages and push them to the top-layer overlay as styled on-screen text graphics with neon glow ring and Gamified branding
- New `OverlayRoute.tsx` for top-layer overlay (chat-to-screen card)
- New `UnderlayRoute.tsx` (renamed from old `OverlayRoute.tsx`)
- Two-iframe architecture on producer panel: existing data-only codirector iframe + new chat-only iframe for VDO.Ninja chat reception
- `ChatToScreenEvent` and `ChatToScreenClearEvent` on P2P data channel
- Underlay/overlay route split in `App.tsx` with `React.lazy`
- **Tracker always visible:** tracker section renders on `/play` and `/chat` at all times. Empty state shows "WAITING" header with "Waiting..." placeholders. Never hides.
- **Tracker on chat routes:** `ChatRoute` now listens for `rosterUpdate` and `trackerUpdate` events and renders a `TrackerBar` component. Sends `getRoster` on mount for late joiner sync.
- **Tracker persistence:** committed tracker stored to `gamified.tracker.v1` in localStorage. Producer refresh restores the last sent tracker. Late joiners after a producer refresh receive the correct state.
- **Effective label sync:** `PlayRoute` maintains `effectiveLabel` state updated from `rosterUpdate`. Local chat messages, card sender, emoji sender, header display, and featured chat attribution all use the producer-set name instead of the stale URL param.
- **Chat-to-screen on `/chat`:** `ChatRoute` can feature messages to the overlay.
- **Producer mute controls:** mute/unmute buttons for individual guests plus mute-all/unmute-all in the producer panel. Uses existing `muteGuest`/`unmuteGuest` events. Producer mutes are mic-control only (no SILENCED overlay for individual mutes; mute-all shows the visual on the underlay).
- **Popcorn emoji:** added to chat emoji picker (24 total). Heart eyes removed. Clown moved to row 3 first for visual balance.
- **Clickable chat links:** URLs in chat are now cyan and underlined, rendered via `src/lib/linkify.tsx`.
- **Sanitize module:** shared `sanitizeForOverlay` extracted to `src/lib/sanitize.ts` for PlayRoute and ChatRoute.
- **Payload validation hardening:** emoji events validated against `EMOJIS` set, `from` sender field validated on emoji and cardPlay, `rosterUpdate` and `cardReset` field validation, `trackerUpdate` title type check, `chatToScreen` author length cap (64 chars).

### Fixed
- **STFU sender cooldown:** the guest who plays STFU now gets the 10s cooldown locally. Previously, VDO.Ninja doesn't echo P2P events back to the sender, so the sender's WRAP IT UP button stayed available while all other guests were locked. Extracted `startStfuCooldown` helper called from both `onMessage` and `playCard`.
- **STFU cooldown timer accuracy:** cooldown now uses absolute expiry time (`cooldownEndsAtRef`) instead of decrementing state. Delayed interval callbacks in OBS CEF no longer extend the cooldown past 10 real seconds.
- **STFU auto-unmute:** after STFU expires, `reconcileMic` now actively sends `mic: true` to unmute the guest, unless the guest self-muted (dog barking, cough). Previously guests stayed muted after STFU because nothing sent the unmute command.
- **STFU circuit breaker speed:** re-assert interval reduced from 500ms to 150ms. Tightens the gap between STFU card play and actual mic silence.
- **Self-mute tracking:** `selfMutedRef` tracks manual mic mutes via VDO.Ninja's `mic-mute-state` event (both directions). Prevents force-unmuting a guest who muted themselves when STFU or host-mute clears.
- **SILENCED overlay bookkeeping:** individual unmute after mute-all now clears both "host" and "muteall" reasons. `guestSelfUnmuted` clears "host" and "muteall" but never "stfu". Prevents stale SILENCED overlays.
- **Mute-all no longer affects host:** mute-all and unmute-all skip the host seat. Host mic is controlled independently.
- **Mute state sync:** producer and host mute states now stay in sync. Previously they could drift if one panel muted and the other didn't reflect it.
- **Late joiner tracker sync:** `lastTrackerRef` initialized from localStorage (not null). `getRoster` handler always re-broadcasts tracker state. `clearTracker` stores empty state (not null).
- **Chat scroll:** removed smart auto-scroll (nearBottom check) from PlayRoute ChatPanel and ChatRoute ChatFeed. Always pin to newest message.
- **Chat-to-screen backdrop:** ambient backdrop now fades in/out in sync with the card. No more visual pop on entry or exit. CardPill backdrop removed entirely; card self-handles readability.
- **Featured message truncation:** `join("…")` was inserting the ellipsis between every character, producing H…e…l…l…o. Fixed to join with empty string and append … at the end.
- **Featured message clear:** clearing a featured message now fades out over 400ms instead of vanishing instantly. Uses `fadeOut` keyframe + `cleared` flag on the sprite.
- **Label dedup aliases:** removed duplicate "cry" and "lmao" aliases that mapped to two different emojis.
- **Underlay roster cache:** underlay loads cached roster from localStorage for instant display before `getRoster` reply.
- **Underlay getRoster on mount:** underlay sends `getRoster` on mount (1.5s delay) so refreshed underlay shows correct names in card announcements.

### Changed
- `/overlay` route now points to the NEW top-layer overlay, not the original underlay
- Existing OBS browser source should be renamed from `/overlay` to `/underlay`
- New OBS browser source pointing to `/overlay` should be added at top of source stack
- Page title changed from "Game Show Control Deck" to "Gamified"
- `CardColor` type removed from `cards.ts` (unused, colors are inline in cardThemes)
- Dead CSS keyframes removed from `index.css` (~400 lines: `slamIn`, `shake`, `flashOnce`, `flashRed`, `floatUp`, `pulseGlow`, `spin`, `buzzPulse`, `buzzRing`, `arrowUp`, `arrowDown`, `bannerSwap`, intro keyframes, MVP keyframes, `timerPulse`, `sentimentNumberFly`, `sentimentDialHide`, `silencedRingPulse`)

---

## [v1.5] — 2026-06-30

### Added
- **Card play glow rework:** `SourceAura` changed from inset shadow to outset glow with gold border ring, higher opacity (0.95/0.70/0.45/0.25), 3s duration
- **STFU silenced effect (Aria v2 spec):** rebuilt with layered approach — base wash `rgba(35,35,42,0.72)`, radial vignette, pink accent tint `rgba(255,46,107,0.12)`, pulsing pink border ring (`silencedRingPulse` keyframe), SILENCED label with entrance animation
- **Host tracker:** producer can type answers per seat and send to host display via `trackerUpdate` event. Host sees a 2x3 grid below buzzers with guest names + answers, styled with dark cards (#0e0e16) and Orbitron font
- **Producer panel reorder:** roster > buzz board > reset cards > host tracker > activity feed > calibration
- **Buzzer timer:** increased from 120s to 300s (5 minutes)
- Activity feed logs tracker send/clear events
- Uppercase answers on host display

### Changed
- STFU overlay color revised through multiple iterations — from flat gray to Aria's radial gray wash (`rgba(100,100,108,0.55)` center fading to `rgba(45,45,52,0.92)` edges)
- Host mute uses audio-only muting (no SILENCED overlay visual, since host mic is independent of the STFU card system)
- Card box styling: `overflow:hidden` + `borderRadius` on `cardBoxStyle`
- Dim wash: `rgba(20,18,25,0.55)` for subtle background dim

### Fixed
- STFU overlay no longer uses `mix-blend-mode: saturation` (doesn't work across OBS browser sources)
- SILENCED overlay correctly clips to rounded camera corners
- Host mute no longer triggers visual SILENCED overlay (only STFU card does)

---

## [v1.4] — 2026-06-10

### Added
- **Source Aura:** gold inset glow ring on the card player's tile (not the target) via `SourceAuraSprite` component. 3s duration (300ms fade in, 2.4s hold, 300ms fade out). `sourceAuraGlow` CSS keyframe
- **Muted Tile Overlay:** SILENCED label + desaturation wash on muted guest tiles. Tracks `mutedSeats` state from `muteGuest`/`unmuteGuest` events. `MutedTileOverlay` component with `silencedLabelIn` CSS keyframe
- **STFU cooldown timer:** global 10s lockout after any STFU is played. Countdown displayed on card button with `cooldownPulse` border animation. Prevents retaliation
- **WRAP IT UP card:** third card added (orange #ff7700). Time's up / nudge speaker. `CardColor` type extended with `"orange"`
- **SFX system:** card sound effects for STFU, MIC DROP, WRAP IT UP. Preloaded and cached, cloned per playback for overlap. `sfx.ts` library
- **Buzz-in panel:** `BuzzPanel` component, buzzer auto-off timer

### Changed
- Buzzer auto-off: 30s to 120s
- STFU mute duration: 5s to 10s
- SFX volume: stfu 0.4, micdrop 0.4, wrapitup 0.4 (source files pre-attenuated at 50% at encode time)
- Card center-screen announce: 3s to 6s (camera animations stay at 2.5s)
- WRAP IT UP color: yellow (#ffcc00) to orange (#ff7700) to avoid clashing with gold source aura
- STFU card alarm volume reduced to 40%

### Fixed
- STFU stacking orphan overlay bug: per-seat mute reasons system prevents orphaned SILENCED overlays when STFU is stacked
- `reconcileMic` stale closure: changed from `useCallback` to `reconcileMicRef`
- Over-engineered circuit-breakers: consolidated into single interval checking `hostMutedRef || stfuMutedRef`
- `muteCooldownDone` retained as no-op handler for backward compatibility

---

## [Phase 1-5 Hardening] — 2026-06-03

### Added
- **Per-seat mute reasons:** dual-flag system (`hostMutedRef` + `stfuMutedRef`) with single circuit-breaker. Fixes STFU stacking permanently silencing a guest
- **React.memo on all sprite components:** `EmojiFloat`, `StfuCard`, `MicDropCard`, `WrapItUpCard`, `SourceAura`, `MutedTileOverlay` — prevents unnecessary re-renders in OBS Chromium
- **Single sweep removal:** unified cleanup effect replaces multiple `setTimeout` calls for sprite removal
- **Self-hosted fonts:** Orbitron 900 and Inter self-hosted at `/fonts/` instead of Google Fonts CDN. `font-display: optional` prevents mid-animation font swap
- **Code-split routes:** `React.lazy` per route. Overlay JS bundle reduced to roughly 1/3 size
- **Payload validation:** runtime guard on inbound data-channel payloads. Validates event types, seat IDs, emoji strings, card IDs, string lengths, number finiteness
- **Debug HUD:** `?calibrate=1` or `?debug=1` shows connection status chip on overlay
- **Data-channel health:** `lastEventAt` tracking, connection-status rendering in debug mode

### Changed
- DRY: `EMOJI_COLOURS` extracted to shared module in `emojis.ts` (was duplicated in PlayRoute + OverlayRoute)
- DRY: `SEAT_ORDER` deduplicated into `coords.ts`
- DRY: `buildIframeUrl` and `buildHostIframeUrl` were byte-identical — deduped in Phase 5.3
- Multiple `setTimeout` for sprite removal replaced by single sweep interval

### Fixed
- `reconcileMicRef` stale closure: ref-based approach avoids `useCallback` dependency churn
- Circuit-breaker race condition: single interval checking both flags eliminates race
- Host mute visual override by STFU expiry: dual-flag system means host mute persists independently

---

## [v1.2-staging] — 2026-05-27

### Added
- STFU dim wash changed from near-black to bright red (`rgba(220,0,40,0.55)`)
- Chat logging pipeline added to `vdoninjaChat.ts` to diagnose HTML parsing issues

### Fixed
- **Chat HTML bleed RESOLVED:** parser now handles all VDO.Ninja message shapes. Raw HTML no longer renders in chat panel
- Animation sizing on rounded camera windows: overlays now render correctly against inner cam shape

---

## [v1.2] — 2026-05-22 (PRs #16-22)

### Added
- **Guest layout fix:** added `&broadcast` to guest iframe URL — fixes layout breaking when multiple guests join
- **Animation polish v2:** MIC DROP green theme (#00d96b) + falling mic animation, STFU intensity boost
- **Producer auth:** `localStorage` password gate on `/producer` route. `gamified.auth.v1` key. OBS Custom Browser Docks retain auth across restarts
- **Editor role:** `?role=editor` variant — audio-only publish via `&videodevice=0`, chat-only panel, excluded from card target pickers
- **Host + editor single-URL pattern:** director/codirector privileges baked into one URL

### Fixed
- **Card reset bug RESOLVED (PR #26):** producer joins overlay context as "dataonly codirector" for bidirectional data flow. Cards now propagate per-guest correctly across tabs. Previous attempts (localStorage epoch, ref-pinned listener, `&novideo&noaudio&push`) all failed

### Changed
- Chat HTML parsing: DOMParser-based sanitizer for VDO.Ninja's `<b><span>` message format

---

## [v1.1] — 2026-05-06 (PRs #11-15)

### Added
- Animation polish v1: `slamIn` keyframes, mic fall animation
- Header rework: GAMIFIED wordmark moved to top center between guest label and LIVE indicator
- Producer panel section reorder: roster, calibration, reset, activity
- Chat extraction in wrapper: input + emoji picker + send button

### Fixed
- Card reset bug: epoch comparison attempt (did not solve the bug)

---

## [v1.0] — 2026-05-04 (Phases 1-7)

### Added
- **Phase 1:** Repo cleanup — legacy Socket.IO server removed, unused routes deleted (LoginRoute, ProducerRoute, HostRoute, OverlayRoute, ContestantRoute)
- **Phase 2:** Config files — `src/coords.ts` (tile coordinates), `src/emojis.ts` (12 reaction emojis + 15 chat emojis), `src/cards.ts` (STFU + MIC DROP)
- **Phase 3:** VDO.Ninja iframe wrapper library — `src/lib/vdoninja.ts` (postMessage API, sendData broadcasting, event type system)
- **Phase 4:** `/play` wrapper route — VDO.Ninja iframe + emoji panel + card panel + target picker modal
- **Phase 5:** `/overlay` route — transparent OBS browser source, emoji float animation, STFU + MIC DROP card animations
- **Phase 6:** `/producer` route — roster names, reset cards, activity feed, calibration mode
- **Phase 7:** Deployment polish — `_redirects`, `_headers`, Cloudflare Pages setup, show-day documentation
- VDO.Ninja chat library: `src/lib/vdoninjaChat.ts` (websocket-based chat, DOMParser sanitization)
- Auth library: `src/lib/auth.ts`
- SFX library: `src/lib/sfx.ts`

### Architecture
- Static site on Cloudflare Pages, no backend server
- Real-time via VDO.Ninja P2P data channels (`sendData` API)
- Three surfaces: guest wrapper, OBS overlay, producer panel
- 1920x1080 canvas, tile coordinates measured from actual OBS scenes
