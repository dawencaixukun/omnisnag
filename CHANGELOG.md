# Changelog

All notable changes to OmniSnag are documented here.

## [1.8.4] — 总时长不再飘动

- **Duration fields now match the `sidx` total**: `mvhd`/`mdhd`/`tkhd`/`mehd`
  were patched with the EXTINF sum while `sidx` carried the measured sample
  total; the two often differ by seconds, so ExoPlayer first showed one total
  then switched to the other while scrubbing. All duration fields now use the
  measured `sidx` total, EXTINF only as fallback when index generation fails.

## [1.8.3] — m3u8 下载进度条修复

- **Fragmented MP4 now carries a `sidx` index**: transmuxed/merged downloads
  were `ftyp+moov(empty stbl)+moof/mdat…` with no segment index, so players
  that only read the header (ExoPlayer / Next Player) could not know the total
  duration or seek map up front — the progress bar total kept changing while
  scrubbing. Downloads now get a generated `sidx` (audio+video moofs merged
  per time window) plus patched `mehd` duration; the fMP4/CMAF concat path
  gets the same duration + index treatment instead of shipping a zero-duration
  moov.

## [1.8.2] — 推送命名与浮窗定位

### 界面

- **Custom save name for VPS pushes**: the push button now asks for a filename
  first (pre-filled from the page title, editable, Enter confirms). The field
  wraps long names onto multiple lines instead of scrolling sideways, and
  ignores Enter while an IME composition is active. Names are stripped of
  characters that are illegal on Windows/Linux, generic titles
  ("… 视频在线观看") get a timestamp suffix, and duplicates within one batch are
  numbered, so the server no longer fails on colliding or malformed filenames.
- **Header action buttons stay on one row**: `.header-actions` now declares an
  explicit horizontal flex layout, so in the narrow side panel the compact /
  refresh / close buttons no longer stack vertically.
- **Floating panel follows the FAB**: the in-page panel is no longer pinned to the
  right edge at full height. It now opens as a rounded card anchored to the
  floating button — right of it when there is room, then left / below / above,
  clamped into the viewport — keeping a 10 px gap and never drifting away from
  the button. The button itself stays put and doubles as the close control.

## [1.8.1] — 面板轻量化与稳定性修复

- Toolbar click now opens a **non-blocking overlay window** instead of a
  full-height drawer with a modal backdrop. The page keeps its width,
  scrollbar and click targets; you can pick a variant while the video plays.
- **Resizable**: drag the left edge 300–760 px; width persists in
  `storage.local.panelWidth` and is restored on every page.
- **Compact mode**: one click collapses the panel to the sniff list only
  (header blurb and batch collector hidden), height drops to 66 vh.
- **Peek / edge-hide**: when closed with peek enabled the panel parks at 8 px
  at the right edge and slides out on hover.
- **Badge on the FAB**: current-page media count shows without opening the panel.
- **FAB gives way**: when the panel opens the button moves left of the panel
  edge instead of floating on top of the content.
- `Alt+S` toggles the panel; embedded layout compresses header/nav so a
  420 px wide panel is all list, not chrome.

### 稳定性修复

- **Restored the dead MAIN-world sniffing path**: added `content-scripts/detected-bridge.js`
  to relay `__OMNI_SNAG_DETECTED__` CustomEvents from the MAIN world to the service worker
  (`MEDIA_DETECTED`). Since 30ad64e the hook fired into the void and only webRequest sniffing worked.
- **No more false-success downloads**: exhausted segment retries are tracked, reported as
  `partial`, and saved with a `.partial.mp4` suffix instead of a bogus `completed / 100%`.
- **Per-task DNR header rules**: session rules are now grouped by owner (`taskId` / `preview`),
  so concurrent downloads no longer delete each other's Referer/Cookie injections.
- **Fetch timeout actually works**: the internal AbortController is linked with the caller's
  cancellation signal instead of being silently overridden.
- **Per-host rate limiting**: the global gate that serialized all requests to ~1 req/s is now
  scoped per host, restoring real concurrency across CDNs while keeping per-site throttling.
- **Storage failures are visible**: quota/persistence errors are throttled and surfaced in the
  side panel; `unlimitedStorage` added, unused `cookies`/`downloads` permissions removed.
- **Offscreen lifecycle fixes**: `hasOffscreenDocument(path)` honours its path argument;
  merge downloads install DNR rules inside the try block; CANCEL only aborts the requested task.
- **HLS playlist coverage**: `EXT-X-BYTERANGE` segments (including omitted offsets) now send
  matching `Range` requests, and `EXT-X-DISCONTINUITY` / `EXT-X-ENDLIST` / `EXT-X-MAP` byte-ranges
  are parsed instead of being silently ignored.
- **Blob-backed segment storage**: downloaded segments are wrapped in `Blob` objects and the
  mux.js transmuxer reads them one at a time, dropping peak JS-heap usage from "all segments +
  output" to "one segment + output". fMP4 parts are concatenated as Blobs without a full copy.
- **Preferred quality for Master Playlists**: a new setting chooses highest / 2160p / 1080p /
  720p / 480p / lowest; if the requested tier is absent it falls back to the nearest lower one.
- **VPS HTTP guard**: public server addresses must use `https://`; plain `http://` is still
  accepted for localhost / private-network hosts so LAN deployments keep working.
- **Legacy message names cleaned up**: `TOGGLE_LINKS_POPUP` / `CLOSE_LINKS_POPUP` are now
  `TOGGLE_OVERLAY_PANEL` / `CLOSE_OVERLAY_PANEL` across the service worker, FAB and panel.

### 界面

- **Settings page rebuilt as a three-layer page**: download essentials first
  (VPS on/off, preferred quality, and a Stable / Balanced / Fast speed preset),
  a collapsed blacklist summary, a collapsible VPS connection block and a
  "supported scope" note. Advanced knobs (concurrency / retries / per-host
  interval) hide behind one disclosure; a sticky footer shows saved vs. dirty
  state, and **restore defaults** resets those numbers plus VPS config without
  touching sniff history or the blacklist.
- **Sniff list decluttered**: one card per media, two lines by default, with
  URL/tags and folded segments behind a detail toggle; secondary actions
  (merge TS, copy group URL, CLI command, direct link) move into a "⋯" menu,
  and the batch collector collapses into a single header row.
- **VPS task cards redesigned**: per-state colour bar, two-line title, progress
  bar with an explicit percentage, one summary line (segments · speed · size ·
  duration) with actions on the right, click-to-expand error text, and a
  scrolling list capped at 46 vh so the media list stays reachable.

## [1.8.0] — Rebrand & public release

- **Rebrand**: OmniSniffer → **OmniSnag** (manifest, UI, tooltips, console logs,
  internal bridge identifiers). Storage keys unchanged — existing settings and
  history are preserved on update.
- Sniff **blacklist**: root-domain matching (entry hits itself and all subdomains),
  media-CDN or source-page domain either one blocks. Manual add (domain or URL,
  auto-extracts hostname) and bulk URL import (one per line, deduped, invalid lines
  counted). 300-entry render cap with instant search filter; changes apply
  immediately via `storage.onChanged` without reloading the extension.
- Blacklist large-list protection: paginated rendering, `DocumentFragment`
  mounting, `Set`-based O(1) dedup on import.

## [1.7.6] — CSS structure fixes

- Fixed two unclosed CSS rules that silently swallowed all following styles
  (batch collector layout broken, textarea styles not applied). Added a CSS
  structure gate (brace balance + duplicate rule-head detection) to prevent
  regressions.
- Import textarea polish: monospace font, thin dark scrollbar, focus ring,
  placeholder dimming.

## [1.7.5] — Sniff blacklist

- Domain blacklist in the settings panel; matched domains skip sniffing entirely
  (three guard points: webRequest layer, `registerMediaItem`, `MEDIA_DETECTED`
  message entry). Data in `chrome.storage.local.sniffBlacklist`.

## [1.7.4] — X (Twitter) platform fixes

- Type detection by **pathname** instead of full URL (query strings no longer
  mislead, e.g. `clip.mp4?ts=123`).
- **Per-work grouping**: master / variants / init segment / segments of one video
  collapse into a single entry (`ext_tw_video/{id}` asset root).
- **Idempotent segment folding**: replaying the same video no longer inflates
  segment counts (dedupe key list stored on the parent entry).
- **Playability labels**: init segments (moov-only), video-only / audio-only
  tracks and bare fragments are explicitly marked as not playable standalone.
- fMP4/CMAF segments are byte-concatenated (init segment first) instead of being
  fed to the TS remuxer, which previously produced broken files.

## [1.7.3] — Empty-state DOM fix

- Empty-state nodes are cached and re-mounted per render; `innerHTML = ''` no
  longer permanently removes them, which used to freeze lists (e.g. "clear
  history" cleared the header but left old cards).
- `renderMediaList` same fix; fallback creates a full empty-state structure when
  a node is missing.

## [1.7.2] — Clear-history race

- `historyMutatedSinceLoad` guard against MV3 service-worker restart races;
  clear tombstone (15 s) prevents polling from re-fetching cleared data.

## [1.7.0 – 1.7.1] — History & UI

- Per-domain history buckets with write-time compression: segment folding,
  normalized-URL dedupe, per-domain/domain-count caps, credential truncation
  (measured ~2400:1 on a real site).
- All native `alert`/`confirm` replaced with in-panel dialogs and toasts.

## [1.5.0 – 1.6.x] — VPS bridge & fixes

- Remote download bridge over the fixed `/api/ext/m3u8` contract
  (resolve / submit / tasks / cancel / retry, `X-Ext-Token` auth).
- Task board with progress, speed, segment counts, cancel & retry; polling only
  while tasks are queued/running.
- Variant picker for master playlists, batch push, auto-push option.
