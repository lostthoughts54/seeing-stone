# Seeing Stone

A Windows-first Jellyfin desktop client.

**[⬇ Download Seeing Stone for Windows](https://github.com/lostthoughts54/seeing-stone/releases/latest)**

> Beta software. Windows 10/11 x64.
Current application version: `0.7.7`.

Installed releases support **Settings > About / Updates**, quiet background
downloads, and an explicit **Restart & Update** action. See [UPDATES.md](UPDATES.md)
for supported installations, required release artifacts, and upgrade verification.

## One local application

Use **Launch Seeing Stone.cmd** (or the **Seeing Stone** desktop shortcut).
Jellyfin, IPTV, YouTube rooms, downloads and the phone remote are in this one app,
using `%APPDATA%\Seeing Stone` for saved settings and data.

The maintained local binary is `.runtime/release/win-unpacked/Seeing Stone.exe`.
Use `pnpm run package:windows:dir` to rebuild it from all current source changes.
Future local updates replace this same build; feature work must not introduce
another launcher, profile or hotfix output directory. Older test packages are
historical artifacts, not launch targets. `pnpm start` remains a source development
command, and the libmpv acceptance package remains a developer test fixture.

Seeing Stone is a Windows-first, local-first Jellyfin client. This repository
contains the Electron client built from the accepted `0.3.0` interface baseline.

## What this milestone does

- Signs into a Jellyfin server with username/password.
- Finds Jellyfin servers on the local network using Jellyfin's UDP discovery protocol.
- Remembers Jellyfin sessions only through OS-protected storage; unavailable protection means signing in again.
- Loads the signed-in user's libraries.
- Filters libraries by watched or local availability and sorts by title, year, or rating.
- Builds a Plex-style home from Continue Watching, Next Up, and recently added library rows.
- Opens dedicated movie, show, and episode detail views.
- Loads show seasons and episode rows.
- Displays Jellyfin poster/backdrop images when available.
- Preserves primary artwork aspect ratios instead of cropping posters to fill cards.
- Streams playable Jellyfin items through a main-controlled native mpv window.
- Returns to the prior route and scroll position after playback.
- Sends authoritative playback reports from main-side mpv events.
- Persists those events as per-server, per-user, per-item revisions and retries them when Jellyfin becomes reachable.
- Coalesces ordinary offline progress without dropping completion or newer explicit Start Over, replay, watched, or unwatched actions.
- Lets users explicitly mark movies or episodes watched or unwatched from details and episode rows; offline actions remain queued durably.
- Closes movies at natural completion and uses Jellyfin Next Up for episode autoplay after a cancellable countdown.
- Adds an opt-in Companion Remote (Beta) for paired phones on one selected private IPv4 network, with library-first browsing, server-side sorting and paging, and an explicit queue that continues after movies, episodes, and videos.
- Initializes a versioned SQLite database in a worker thread for later downloads, verified local versions, and offline progress.
- Downloads individual movies and episodes into the user's Videos folder through a main-owned transfer queue.
- Selects an entire season or any combination of episodes and queues them through the same item-ID-only download boundary.
- Shows transfer progress with pause, resume, retry, cancel, explicit delete, and Keep Downloaded controls.
- Follows individual series for Smart Downloads and maintains one to five upcoming unwatched regular episodes through complete, identity-safe Jellyfin enumeration.
- Detects newly added episodes during launch, actual reconnects, playback completion, manual checks, and three-hour in-app checks while preserving failed targets, explicit skips, kept copies, and active playback.
- Supports fully local offline unfollow choices: keep copies as ordinary downloads or remove eligible managed copies without requiring the series to remain on Jellyfin.
- Lets the user choose a larger drive for future downloads, open the active folder in Windows, or return to the default Videos folder without orphaning existing copies.
- Verifies path containment, expected size when available, finalized-file state, existence, and mpv media probing before marking a copy downloaded.
- Pauses for manual cleanup when storage is insufficient; only explicitly managed Smart Download copies participate in automatic rotation.
- Resolves every normal Play action through a main-only local-first boundary: an exact verified download is used first, otherwise Jellyfin direct streaming or transcoding is used.
- Exposes quick Play on Home, library, and search cards while retaining the existing details action.
- Builds the desktop and player library rails from the authenticated user's Jellyfin views and preserves their server-defined names and order; mixed video views are browsable while unsupported media types remain visible and clearly disabled.
- Adds a local-only Downloaded library to both rails whenever verified local media is available; it remains browseable when Jellyfin is offline and disappears when empty.
- Lets the Downloaded library select and delete multiple local copies, using remove-and-skip for managed Smart Download episodes, and shows the account's currently followed series without starting another check.
- Shows completed downloads directly on Home when Jellyfin is unreachable, so offline playback does not require entering the Downloads panel.
- Revalidates the authorized root, path containment, existence, size, and media probe before every local playback.
- Keeps source resolution behind the Play action so the future local-first choice does not clutter browsing.
- Lists, creates, joins, and leaves authenticated same-Jellyfin-server watch parties through Jellyfin SyncPlay.
- Keeps watch-party synchronization in Electron main while every participant independently resolves the exact item ID to a verified local file or Jellyfin stream.
- Uses shared play, pause, seek, and item selection with bounded drift correction and feedback-loop prevention.
- Creates named, temporary YouTube rooms visible to authenticated users of the same Jellyfin server, with an official YouTube embed, a shared Up Next queue, synchronized automatic advancement, last-action-wins controls, late-join convergence, member status, reconnect polling, and a confirmed handoff to standard Jellyfin SyncPlay.
- Holds a newly selected watch-party item until at least two participants are present, then lets Jellyfin begin both players together automatically.
- Adds a saved per-computer timing adjustment from 2 seconds earlier to 2 seconds later; changes converge with brief playback-rate correction instead of an immediate jump.
- Exposes the same watch-party timing controls on a paired Companion Remote.
- Produces a branded x64 Windows installer with the sandboxed application and pinned mpv runtime packaged together.

## Try it

### Live TV recording

Pause, rewind, or scrub back through the live buffer, then choose **Go Live** to
return to the broadcast. **Record** saves the currently airing guide programme
to Jellyfin. With Direct IPTV, **Record** opens a save dialog in your Windows
Videos folder for a local MKV. Viewing and recording the same IPTV channel
share one provider stream. Stop the recording before tuning to another IPTV
channel.

With Direct IPTV, choose **Schedule** next to a channel or **Record programme**
in the guide. Manage scheduled jobs under **IPTV → Recordings**. Keep Seeing Stone
running during the broadcast. If the stream drops or stalls for 30 seconds, the
recorder retunes and saves the resumed video as a new MKV part in the same folder.

### Sports Hub

Open **Sports** and expand **Schedule feed settings**. For free access without an account, copy the compressed **Sports** guide URL from [EPGTalk](https://epgtalk.com/), paste it in **EPGTalk Sports guide URL**, and select **Connect free guide**. Seeing Stone shows the named NFL and college games in the guide for today and the next two days in your time zone. It caches the guide locally and checks it at most twice a day. EPGTalk compiles listings from sources including ESPN and [TVmaze (CC BY-SA)](https://www.tvmaze.com/api).

You can also use a [free Big Balls Sports Data API key](https://bigballsdata.com/pricing) with **American Football** enabled. Paste the key and choose **Connect schedule feed** to use that schedule instead. The saved source and schedule cache use Windows-protected storage.

Select a game to find and tune channels from Jellyfin Live TV or direct Xtream. The schedule supplies the game and, when available, the network. A generic guide listing such as **College Football** leaves the matchup unverified, and a regional network assignment may still need a specific guide listing. JSON import is available for a schedule you already have.

Choose **Schedule recording** on a matching channel to record the game. Direct
IPTV offers editable times and saves locally. Jellyfin uses the matching guide
programme and records on the server.

### NVIDIA RTX video upscaling

The profile menu and the player's settings include **RTX video upscaling**:
**Automatic (NVIDIA RTX)** (the default) or **Off**. On an RTX GPU, eligible SDR
video is enlarged using mpv's NVIDIA D3D11 video-processing extension before
subtitles are drawn. Enable **Super Resolution** in the NVIDIA app's video
settings as well; the driver controls whether the enhancement runs and its quality.

Automatic mode follows the video viewport, caps enlargement at 2×, and skips
video that does not need enlarging. The player automatically sizes its SDR
output to the viewport's physical pixels, capped at the current monitor and
3840×2160. A 1440p monitor therefore never requests 4K output or 4K RTX scaling.
Window resizing, fullscreen, and monitor/DPI changes resize the output without
restarting playback. Playback information shows source resolution, actual output
size, presented FPS, and any allocation fallback separately. 4K60 performance
depends on codec hardware decoding, the GPU, and network throughput; native HDR
display output is not supported (HDR sources are tone-mapped to SDR).
HDR, unsupported GPUs and
incompatible decoding paths keep ordinary playback. If the filter fails, it is
removed for that session. YouTube embeds use their separate browser video path.

The controlled mpv build includes the hash-checked ANGLE device-query patch in
`native/libmpv-runtime/patches`. Rebuild/stage the native runtime when updating
from an older build. `electron scripts/libmpv-integrated-transport-smoke.cjs --rtx`
checks actual enlarged frames, driver-extension confirmation, and the settings
control on a supported NVIDIA machine.

For local 4K acceptance, run `pnpm run generate:4k-fixtures -- --sustained`
(FFmpeg with NVENC, or add `--software`), then `pnpm run test:libmpv-4k-native`.
Fixtures are generated under `.runtime/4k-fixtures` and are not distributed.
The native check covers 4K textures, codecs, HDR-to-SDR rendering, audio tracks,
and repeated paused resizing. For sustained production presentation, run
`electron scripts/libmpv-integrated-transport-smoke.cjs --fixture=.runtime/4k-fixtures/h264-60-long.mkv --performance-seconds=60`;
repeat for `hevc` and `av1`. Add `--http-source --http-subtitle` to check streamed
media and subtitles, and `--resize-output` for output-size transitions.
Use `--require-4k-display` on a physical 4K display to certify 4K presentation;
native texture tests on a smaller monitor do not certify physical 4K output.

For a movie night that mixes Jellyfin and YouTube, open **Watch Parties** and
create a room in the main **Watch Party** section. Your friend joins that same
room once. Paste a trailer link and choose **Watch now**, or search the Jellyfin
library and choose **Watch now** on a result. **Back to [title]** returns from
YouTube to a queued Jellyfin video at its saved position. Switching retains the
room, chat and queue, and waits for participant readiness. With automatic next
enabled, a finished trailer advances to the next queued video after the countdown.

This flow requires the updated Seeing Stone Player Features server plugin with
the `watch-now` capability and updated clients for both viewers. The separate
YouTube and Jellyfin SyncPlay room controls remain in the expandable section
below. Existing separate parties are not automatically migrated.

Companion Remote is disabled by default. After signing in, choose **Phone Remote**
in the primary navigation, select a trusted private network, enable it,
and choose **Pair a phone**. See [COMPANION_REMOTE.md](COMPANION_REMOTE.md).

Install dependencies and the bundled mpv runtime once:

```powershell
pnpm install
pnpm setup:mpv
```

Start the development application:

```powershell
pnpm start
```

If `pnpm` is not installed globally, the same commands can be run as `npx pnpm install`, `npx pnpm setup:mpv`, and `npx pnpm start`.

Build the current unsigned Windows installer:

```powershell
pnpm package:windows
```

The installer is written to `.runtime\release\Seeing-Stone-Setup-0.7.7-x64.exe`. Windows may show a SmartScreen warning for unsigned builds. See [WINDOWS_PACKAGING.md](WINDOWS_PACKAGING.md) for the release checks.

Example server URLs:

- `http://192.168.1.10:8096`
- `http://localhost:8096`
- `https://your-domain.example`

## Verification

```powershell
pnpm test
pnpm test:mpv-runtime
pnpm test:mpv-visual
pnpm test:mpv-completion
pnpm test:authenticated
pnpm test:syncplay-spike
pnpm test:syncplay-service
pnpm test:youtube-rooms
pnpm test:package
```

The YouTube room architecture and installation path are documented in [WATCH_TOGETHER_YOUTUBE.md](WATCH_TOGETHER_YOUTUBE.md). The download lifecycle is documented in [DOWNLOADS.md](DOWNLOADS.md), unified source selection is documented in [LOCAL_PLAYBACK.md](LOCAL_PLAYBACK.md), and durable progress behavior is documented in [OFFLINE_SYNCHRONIZATION.md](OFFLINE_SYNCHRONIZATION.md). The main-owned playback backend contract is documented in [PLAYER_CONTROLLER.md](PLAYER_CONTROLLER.md). The SyncPlay protocol pin and live proof are documented in [SYNCPLAY_W1.md](SYNCPLAY_W1.md), and the functional integration plus its verified boundary are documented in [SYNCPLAY_W3.md](SYNCPLAY_W3.md). The SQLite schema and invariants are documented in [DATABASE.md](DATABASE.md). Windows release construction and its current redistribution limitation are documented in [WINDOWS_PACKAGING.md](WINDOWS_PACKAGING.md). The broader process and security model is in [ARCHITECTURE.md](ARCHITECTURE.md).

## Milestone boundary

The SyncPlay W4 implementation, automated regressions, live two-service Jellyfin acceptance, packaged Windows acceptance, and initial Adam/Kayla field use are complete. The 0.4.3 timing retest and several extended physical scenarios were explicitly deferred as accepted follow-up risk; [SYNCPLAY_PHYSICAL_ACCEPTANCE.md](SYNCPLAY_PHYSICAL_ACCEPTANCE.md) remains the exact later regression sheet.
