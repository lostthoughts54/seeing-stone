"use strict";
const { spawnSync } = require("node:child_process");
const { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { gzipSync } = require("node:zlib");
const assert = require("node:assert/strict");
const root = resolve(__dirname, "..");
const testBuild = resolve(root, process.env.IPTV_TEST_BUILD || "dist");
const output = resolve(root, process.env.IPTV_TEST_OUTPUT || "artifacts/iptv-beta");
if (!process.versions.electron) {
  mkdirSync(output, { recursive: true });
  const env = { ...process.env, SEEING_STONE_IPTV_ACCEPTANCE_PROFILE: mkdtempSync(join(tmpdir(), "ss-iptv-electron-")) };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(require("electron"), [__filename], { cwd: root, env, windowsHide: true, timeout: 180000, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) console.error("IPTV Electron child exited:", result.status ?? result.signal);
  process.exitCode = result.status === 0 ? 0 : 1;
} else {
  run().catch(error => { console.error("IPTV Electron acceptance failed:", error.stack || error.message); require("electron").app.exit(1); });
}

async function run() {
  const { app, BrowserWindow, dialog } = require("electron");
  if (process.env.IPTV_GUIDE_ONLY === "1") {
    BrowserWindow.prototype.show = function () {};
    BrowserWindow.prototype.focus = function () {};
  }
  const profile = process.env.SEEING_STONE_IPTV_ACCEPTANCE_PROFILE;
  if (!profile) throw new Error("Launch through the test wrapper.");
  app.setPath("userData", profile);
  const recordingPath = join(profile, "Fixture channel.mkv");
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: recordingPath });
  const usesSharedTextures = process.env.SEEING_STONE_PLAYER === "libmpv"
    && process.env.SEEING_STONE_MPV_PRESENTATION_MODE !== "cpu-readback"
    && process.env.IPTV_GUIDE_ONLY !== "1";
  if (!usesSharedTextures) {
    app.disableHardwareAcceleration();
    app.commandLine.appendSwitch("disable-gpu");
  }
  const { createLiveTvTestServer } = require("./live-tv-test-server.cjs");
  const providerState = {};
  const sportsApiKey = "bbs_live_fixture_sports_key";
  const sportsCalls = [];
  const guideUrl = "https://epgtalk.com/Sports_guide.xml.gz";
  let sportsGuideCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.href === guideUrl) {
      sportsGuideCalls += 1;
      assert.equal(new Headers(init?.headers).has("Authorization"), false);
      const kickoff = new Date(providerState.sportsEvent.kickoff * 1000).toISOString().replace(/\D/g, "").slice(0, 14);
      return Promise.resolve(new Response(new Uint8Array(gzipSync(`<tv><programme channel="alabama.ncaaf" start="${kickoff} +0000"><title>🏈🎓 [NCAAF] Alabama Crimson Tide at Georgia Bulldogs</title><desc>TV: FOX.</desc></programme></tv>`))));
    }
    if (url.origin !== "https://api.bigballsdata.com") return originalFetch(input, init);
    assert.equal(url.pathname, "/v1/matches");
    assert.equal(new Headers(init?.headers).get("Authorization"), `Bearer ${sportsApiKey}`);
    const league = url.searchParams.get("league");
    const day = url.searchParams.get("date");
    sportsCalls.push({ league, day });
    const timeZone = url.searchParams.get("tz");
    const kickoff = providerState.sportsEvent.kickoff * 1000;
    const localDay = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(kickoff);
    const data = league === "ncaaf" && day === localDay ? [{ id: "test-game", league: "NCAAF", sport: "american_football",
      away: { name: "Alabama Crimson Tide", short_name: "ALA" }, home: { name: "Georgia Bulldogs", short_name: "UGA" },
      kickoff_utc: new Date(kickoff).toISOString(), status: "scheduled", broadcast: "FOX", score: { home: 1, away: 0 } }] : [];
    return Promise.resolve(Response.json({ data }));
  };
  const fixture = createLiveTvTestServer({ port: 0, bind: "127.0.0.1", catalogueSize: 123, providerState, oneStream: true });
  await fixture.listen();
  const address = `http://127.0.0.1:${fixture.server.address().port}`;
  const windowPromise = new Promise(resolveWindow => app.once("browser-window-created", (_event, window) => resolveWindow(window)));
  let testPlayer;
  const { MpvPlayerService } = require(join(testBuild, "main/services/mpvPlayer.js"));
  const start = MpvPlayerService.prototype.start;
  MpvPlayerService.prototype.start = function (...args) { testPlayer = this; return start.apply(this, args); };
  if (process.env.IPTV_TEST_NATIVE_ADDON) {
    const runtime = require(join(testBuild, "main/services/libMpvRuntime.js"));
    const detectRuntime = runtime.detectLibMpvRuntime;
    runtime.detectLibMpvRuntime = async (options) => {
      const detected = await detectRuntime(options);
      if (detected.artifacts) detected.artifacts.nativeAddonPath = resolve(process.env.IPTV_TEST_NATIVE_ADDON);
      return detected;
    };
  }
  require(join(testBuild, "main/index.js"));
  const window = await windowPromise;
  if (process.env.IPTV_GUIDE_ONLY === "1") window.webContents.setBackgroundThrottling(false);
  // Other application panels use the same data-role names; keep every test action in IPTV.
  const js = source => window.webContents.executeJavaScript(source.replaceAll("document.querySelector('[data-", "document.querySelector('.iptv-screen [data-")).catch(error => { throw new Error(`${source.slice(0, 160)}: ${error.message}`); });
  const waitFor = async (source) => {
    const until = Date.now() + 25000;
    while (Date.now() < until) {
      if (await js(source).catch(() => false)) return;
      await new Promise(resolveDelay => setTimeout(resolveDelay, 100));
    }
    const status = await js("window.jellyfin.playback.getState().then(({phase,error}) => ({phase,error,toast:document.getElementById('toast')?.textContent,status:document.querySelector('.iptv-screen [data-role=status]')?.textContent,setup:document.querySelector('.iptv-screen [data-role=setup-message]')?.textContent,sports:document.getElementById('sportsStatus')?.textContent}))");
    writeFileSync(join(output, "failure.png"), (await window.webContents.capturePage()).toPNG());
    throw new Error(`Timed out: ${source.slice(0, 160)}; ${JSON.stringify({ ...status, liveConnections: fixture.liveConnections })}`);
  };
  const submit = async (name, username) => js(`(() => { const form = document.querySelector('[data-role=setup]'); const values = ${JSON.stringify({ name, address, username, password: "fixture-password" })}; for (const [key,value] of Object.entries(values)) form.elements.namedItem(key).value=value; form.requestSubmit(); })()`);
  await waitFor("!!document.querySelector('#loginIptvButton') && !!window.iptv && !!document.querySelector('.iptv-screen')");
  await waitFor("!document.querySelector('#loginView').classList.contains('is-hidden')");
  await js("document.getElementById('loginIptvButton').click()");
  await waitFor("!document.querySelector('.iptv-screen').classList.contains('is-hidden')");
  await submit("Synthetic account", "viewer");
  await waitFor("document.querySelector('[data-role=status]').textContent.includes('succeeded')");
  assert.equal(await js("document.querySelector('input[name=password]').value"), "");
  await waitFor("document.querySelectorAll('.iptv-item').length === 50");
  await waitFor("document.querySelector('.iptv-now-playing')?.textContent.startsWith('Now:')");
  await js("document.querySelector('[data-role=category-search]').value='int'; document.querySelector('[data-role=category-search]').dispatchEvent(new Event('input'))");
  assert.equal(await js("document.querySelector('[data-role=group]').options.length"), 2);
  assert.equal(await js("document.querySelector('[data-role=group]').options[1].textContent.startsWith('International')"), true);
  await js("document.querySelector('[data-role=category-search]').value=''; document.querySelector('[data-role=category-search]').dispatchEvent(new Event('input'))");
  assert.equal(await js("document.querySelector('[data-role=group]').options.length"), 3);
  assert.equal(await js("document.querySelector('[data-role=coverage]').textContent.includes('123 channels')"), true);
  assert.equal(await js("document.querySelector('#loginView').classList.contains('is-hidden')"), true);
  const firstTitle = await js("document.querySelector('.iptv-item h3').textContent");
  await js("document.querySelector('.iptv-favourite').click()");
  await waitFor("document.querySelector('.iptv-favourite')?.getAttribute('aria-pressed') === 'true'");
  assert.equal(await js("!document.querySelector('.iptv-screen').classList.contains('is-hidden')"), true);
  await js("document.querySelector('[data-action=favourites]').click()");
  await waitFor("document.querySelectorAll('.iptv-item').length === 1");
  await js("document.querySelector('.iptv-favourite').click()");
  await waitFor("document.querySelectorAll('.iptv-item').length === 0");
  await js("document.querySelector('[data-action=favourites]').click()");
  await waitFor("document.querySelectorAll('.iptv-item').length === 50");
  await js("document.querySelector('[data-action=next]').click()");
  await waitFor("document.querySelector('[data-role=page-status]').textContent.includes('Page 2')");
  assert.notEqual(await js("document.querySelector('.iptv-item h3').textContent"), firstTitle);
  await js("document.querySelector('[data-role=search]').value='日本'; document.querySelector('[data-role=search]').dispatchEvent(new Event('input'))");
  await waitFor("document.querySelectorAll('.iptv-item').length === 1 && document.querySelector('.iptv-item h3').textContent.includes('日本語')");
  const providerId = await js("window.iptv.list().then(rows => rows[0].provider.providerId)");
  assert.doesNotMatch(JSON.stringify(await js("window.iptv.list()")), /fixture-password|127\.0\.0\.1/);
  providerState.failAction = "get_series";
  await js("document.querySelector('[data-action=refresh]').click()");
  await waitFor("document.querySelector('[data-role=status]').classList.contains('is-error')");
  assert.equal(await js(`window.iptv.catalogue({providerId:${JSON.stringify(providerId)},contentType:'live'}).then(page => page.items.length)`), 50);
  providerState.failAction = null;
  await js("document.querySelector('[data-action=refresh]').click()");
  await waitFor("document.querySelector('[data-role=status]').textContent.includes('succeeded')");
  await js("document.querySelector('[data-type=movie]').click()");
  await waitFor("document.querySelector('.iptv-item h3')?.textContent === 'Fixture Movie'");
  await waitFor("document.querySelector('.iptv-poster-art img')?.naturalWidth > 0");
  assert.equal(await js("document.querySelector('.iptv-poster-art img').src.startsWith('data:image/png;base64,')"), true);
  if (process.env.IPTV_GUIDE_ONLY !== "1") {
    await js("document.querySelector('.iptv-poster-action').click()");
    await waitFor("window.jellyfin.playback.getState().then(s => s.phase === 'playing' && s.iptvIdentity?.contentType === 'movie' && s.contentKind === 'on-demand' && s.seekable)");
    assert.equal(await js("document.getElementById('playerGoLiveButton').getClientRects().length"), 0);
    await js("document.getElementById('closePlayerButton').click()");
    await waitFor("window.jellyfin.playback.getState().then(s => !s.playbackId)");
  }
  await js("document.querySelector('[data-type=series]').click()");
  await waitFor("document.querySelector('.iptv-item h3')?.textContent === 'Fixture Series'");
  await waitFor("document.querySelector('.iptv-poster-art img')?.naturalWidth > 0");
  await js("document.querySelector('.iptv-poster-action').click()");
  await waitFor("document.querySelector('[data-role=episodes] button strong')?.textContent === 'Fixture Pilot'");
  await js("const menu = document.querySelector('[data-role=season]'); menu.value = '2'; menu.dispatchEvent(new Event('change'))");
  await waitFor("document.querySelector('[data-role=episodes] button strong')?.textContent === 'Fixture Return'");
  if (process.env.IPTV_GUIDE_ONLY !== "1") {
    await js("document.querySelector('[data-role=episodes] button').click()");
    await waitFor("window.jellyfin.playback.getState().then(s => s.phase === 'playing' && s.iptvIdentity?.contentType === 'episode' && s.iptvIdentity.itemId === '1:2' && s.contentKind === 'on-demand' && s.seekable)");
    const playback = await js("window.jellyfin.playback.getState()");
    assert.doesNotMatch(JSON.stringify(playback), /fixture-password/);
    await js(`window.jellyfin.playback.seek({playbackId:${JSON.stringify(playback.playbackId)},positionTicks:30_000_000})`);
    await waitFor("window.jellyfin.playback.getState().then(s => s.positionTicks >= 25_000_000)");
    await js("document.getElementById('closePlayerButton').click()");
    await waitFor("window.jellyfin.playback.getState().then(s => !s.playbackId)");
    assert.equal(await js("document.querySelector('[data-role=season]').value"), "2");
  }
  await js("document.querySelector('[data-action=close-series]').click()");
  await js("document.querySelector('[data-type=live]').click()");
  await waitFor("document.querySelectorAll('.iptv-item').length === 50");
  const overflow = await js("document.querySelector('.iptv-screen').scrollWidth > document.querySelector('.iptv-screen').clientWidth + 1");
  assert.equal(overflow, false);
  writeFileSync(join(output, "catalogue.png"), (await window.webContents.capturePage()).toPNG());
  await js("document.querySelector('[data-action=guide]').click()");
  await waitFor("document.querySelectorAll('.iptv-guide-programme').length > 0");
  await js("document.querySelector('[data-role=search]').value='college'; document.querySelector('[data-role=search]').dispatchEvent(new Event('input'))");
  await waitFor("document.querySelector('.iptv-guide-programme')?.textContent.includes('College Football')");
  await new Promise(resolveDelay => setTimeout(resolveDelay, 500));
  writeFileSync(join(output, "programme-search.png"), (await window.webContents.capturePage()).toPNG());
  assert.equal(await js("document.querySelector('.iptv-guide-channel button').textContent.toLowerCase().includes('college')"), false);
  await js("document.querySelector('[data-role=search]').value=''; document.querySelector('[data-role=search]').dispatchEvent(new Event('input'))");
  await waitFor("document.querySelectorAll('.iptv-guide-row').length === 50 && !!document.querySelector('.iptv-guide-programme')");
  await js("document.querySelector('.iptv-guide-channel .iptv-favourite').click()");
  await waitFor("document.querySelector('.iptv-guide-channel .iptv-favourite')?.getAttribute('aria-pressed') === 'true'");
  assert.equal(await js("document.querySelector('.iptv-catalogue').clientHeight > innerHeight * .45"), true);
  assert.equal(await js("getComputedStyle(document.querySelector('.iptv-sidebar')).display"), "none");
  writeFileSync(join(output, "guide-expanded.png"), (await window.webContents.capturePage()).toPNG());
  await waitFor("(() => { const programme = document.querySelector('.iptv-guide-programme'); if (!programme) return false; programme.click(); return true; })()");
  await waitFor("!document.querySelector('[data-role=programme-details]').hidden");
  writeFileSync(join(output, "guide.png"), (await window.webContents.capturePage()).toPNG());
  if (process.env.IPTV_GUIDE_ONLY === "1") {
    console.log("IPTV guide search acceptance passed using an isolated, hidden profile without starting playback.");
    fixture.server.closeAllConnections(); await fixture.close(); window.close(); return;
  }
  await js("document.querySelector('[data-role=programme-details] button').click()");
  await waitFor("window.jellyfin.playback.getState().then(state => state.phase === 'playing' && !!state.iptvIdentity)");
  await waitFor("window.jellyfin.playback.getState().then(state => (state.diagnostics?.estimatedFps ?? state.diagnostics?.sourceFps ?? 0) > 0)");
  await waitFor("document.getElementById('playerMediaPills')?.textContent.includes('FPS')");
  const firstPlaybackId = await js("window.jellyfin.playback.getState().then(state => state.playbackId)");
  await waitFor("window.jellyfin.playback.getState().then(state => state.positionTicks >= 60_000_000 && !!state.liveSeekRange)");
  const providerOpensBeforeRecording = fixture.liveConnections.opened;
  await js("document.getElementById('playerRecordLiveButton').click()");
  await waitFor("document.getElementById('playerRecordLiveLabel').textContent === 'Stop recording'");
  assert.equal(fixture.liveConnections.opened, providerOpensBeforeRecording);
  const initialRecordingSize = statSync(recordingPath).size;
  await js("document.getElementById('playerPlayPauseButton').click()");
  await waitFor("window.jellyfin.playback.getState().then(state => state.paused)");
  const paused = await js("window.jellyfin.playback.getState()");
  await waitFor(`window.jellyfin.playback.getState().then(state => state.liveSeekRange?.endTicks > ${paused.liveSeekRange.endTicks + 10_000_000})`);
  assert.ok(Math.abs((await js("window.jellyfin.playback.getState()")).positionTicks - paused.positionTicks) < 2_500_000);
  assert.equal(await js("document.getElementById('playerRecordLiveLabel').textContent"), "Stop recording");
  await js(`(() => {
    const scrubber = document.getElementById('playerTimeline');
    scrubber.value = '100';
    scrubber.dispatchEvent(new Event('input', { bubbles: true }));
    scrubber.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor(`window.jellyfin.playback.getState().then(state => state.paused && !state.seeking && state.positionTicks + 30_000_000 < ${paused.positionTicks})`);
  assert.equal((await js("window.jellyfin.playback.getState()")).playbackId, firstPlaybackId);
  await js("document.getElementById('playerGoLiveButton').click()");
  await waitFor(`window.jellyfin.playback.getState().then(state => state.phase === 'playing' && !!state.iptvIdentity && state.playbackId !== ${JSON.stringify(firstPlaybackId)})`);
  assert.equal(fixture.liveConnections.opened, providerOpensBeforeRecording, "Go Live reused the provider connection");
  writeFileSync(join(output, "playing.png"), (await window.webContents.capturePage()).toPNG());
  const beforeGuide = await js("window.jellyfin.playback.getState()");
  await js("document.getElementById('playerMiniGuideButton').click()");
  await waitFor("document.querySelectorAll('#playerMiniGuide .iptv-mini-channel').length > 1");
  await js("document.getElementById('playerMiniGuide').querySelector('[data-next]').click()");
  await waitFor("document.querySelector('#playerMiniGuide .iptv-mini-status').textContent.startsWith('Page 2')");
  await js("(() => { const input = document.querySelector('#playerMiniGuide input'); input.value = 'news'; input.dispatchEvent(new Event('input')); })()");
  await waitFor("document.querySelector('#playerMiniGuide .iptv-mini-status').textContent.startsWith('Page 1')");
  assert.equal((await js("window.jellyfin.playback.getState()")).playbackId, beforeGuide.playbackId);
  await waitFor(`window.jellyfin.playback.getState().then(state => state.playbackId === ${JSON.stringify(beforeGuide.playbackId)} && state.phase === 'playing')`);
  await js("(() => { const input = document.querySelector('#playerMiniGuide input'); input.value = ''; input.dispatchEvent(new Event('input')); })()");
  await waitFor("document.querySelectorAll('#playerMiniGuide .iptv-mini-channel').length === 20");
  await js("document.getElementById('playerMiniGuide').querySelector('[data-favourites]').click()");
  await waitFor("document.querySelectorAll('#playerMiniGuide .iptv-mini-channel').length === 1");
  await js("document.querySelector('#playerMiniGuide input').dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}))");
  assert.equal(await js("document.getElementById('playerMiniGuide').classList.contains('is-hidden')"), true);
  assert.equal((await js("window.jellyfin.playback.getState()")).playbackId, beforeGuide.playbackId);
  await js("document.getElementById('playerMiniGuideButton').click()");
  await waitFor("document.querySelectorAll('#playerMiniGuide .iptv-mini-channel').length === 20");
  writeFileSync(join(output, "iptv-mini-guide.png"), (await window.webContents.capturePage()).toPNG());
  const differentChannel = { ...beforeGuide.iptvIdentity, itemId: beforeGuide.iptvIdentity.itemId === "1" ? "2" : "1" };
  const tuneError = await js(`window.iptv.play({ identity: ${JSON.stringify(differentChannel)}, resumeMode: 'start-over' }).then(() => null, error => error.message)`);
  assert.match(tuneError, /Stop the recording/);
  assert.equal((await js("window.jellyfin.playback.getState()")).playbackId, beforeGuide.playbackId, "Main retained the current tune after a blocked request.");
  await js("document.getElementById('playerMiniGuide').querySelector('.iptv-mini-channel[aria-current=false]').click()");
  await waitFor("document.getElementById('toast').textContent.includes('Stop the recording')");
  assert.equal((await js("window.jellyfin.playback.getState()")).playbackId, beforeGuide.playbackId);
  assert.equal(await js("document.getElementById('playerRecordLiveLabel').textContent"), "Stop recording");
  assert.equal(fixture.liveConnections.rejected, 0);
  assert.equal(fixture.liveConnections.peak, 1);
  await js("document.getElementById('playerRecordLiveButton').click()");
  await waitFor("document.getElementById('toast').textContent.includes('Saved') && document.getElementById('playerRecordLiveLabel').textContent === 'Record'");
  assert.ok(statSync(recordingPath).size > initialRecordingSize, "recording grew before it was finalized");
  assert.equal(readFileSync(recordingPath).subarray(0, 4).toString("hex"), "1a45dfa3");
  const { MediaProbeService } = require(join(testBuild, "main/services/mediaProbe.js"));
  const recordingProbe = new MediaProbeService({ executable: join(root, ".runtime/libmpv/mpv.exe") });
  assert.equal((await recordingProbe.probe(profile, recordingPath)).container, "mkv");
  await js("document.getElementById('playerMiniGuideButton').click()");
  await waitFor("document.querySelectorAll('#playerMiniGuide .iptv-mini-channel').length > 1");
  await js("document.getElementById('playerMiniGuide').querySelector('.iptv-mini-channel[aria-current=false]').click()");
  await waitFor(`window.jellyfin.playback.getState().then(state => state.phase === 'playing' && state.iptvIdentity?.itemId !== ${JSON.stringify(beforeGuide.iptvIdentity.itemId)})`);
  if (process.env.IPTV_DVR_ONLY === "1") {
    await js("document.getElementById('closePlayerButton').click()");
    await waitFor("window.jellyfin.playback.getState().then(state => !state.playbackId || state.phase === 'stopped')");
    console.log("One-stream DVR acceptance passed:", fixture.liveConnections);
    fixture.server.closeAllConnections();
    await fixture.close();
    window.close();
    return;
  }
  const secondChannel = await js("window.jellyfin.playback.getState().then(state => state.iptvIdentity.itemId)");
  const secondPlaybackId = await js("window.jellyfin.playback.getState().then(state => state.playbackId)");
  await js("document.getElementById('playerGoLiveButton').click()");
  await waitFor(`window.jellyfin.playback.getState().then(state => state.phase === 'playing' && state.playbackId !== ${JSON.stringify(secondPlaybackId)})`);
  await waitFor("!document.getElementById('playerLastChannelButton').disabled");
  await js("document.getElementById('playerLastChannelButton').click()");
  await waitFor(`window.jellyfin.playback.getState().then(state => state.phase === 'playing' && state.iptvIdentity?.itemId === ${JSON.stringify(beforeGuide.iptvIdentity.itemId)})`);
  await js("document.getElementById('playerLastChannelButton').click()");
  await waitFor(`window.jellyfin.playback.getState().then(state => state.phase === 'playing' && state.iptvIdentity?.itemId === ${JSON.stringify(secondChannel)})`);
  await testPlayer.command(["screenshot-to-file", join(output, "decoded-frame.png"), "video"]);
  await js("document.getElementById('closePlayerButton').click()");
  await waitFor("window.jellyfin.playback.getState().then(state => !state.playbackId || state.phase === 'stopped')");

  providerState.sportsEvent = { kickoff: Math.floor(Date.now() / 1000), channelId: 10001 };
  providerState.sportsAffiliates = [
    ...Array.from({ length: 26 }, (_, index) => ({ stream_id: 11000 + index, name: "US | ABC 10 ALBANY NY (WTEN)" })),
    { stream_id: 11026, name: "US | ABC 13 HOUSTON TX (KTRK)" }, { stream_id: 11027, name: "WFAA" },
  ];
  await js(`window.iptv.refresh({providerId: ${JSON.stringify(providerId)}})`);
  await waitFor(`window.iptv.catalogue({providerId: ${JSON.stringify(providerId)}, contentType: 'live', query: 'fox dothan'}).then(page => page.items.length === 1)`);
  await js("document.getElementById('navSportsButton').click()");
  await waitFor("document.getElementById('sportsFeedStatus').textContent.includes('Connect a schedule feed') && !document.getElementById('sportsConnectFeed').disabled");
  await js(`(() => { document.getElementById('sportsFeedSettings').open = true;
    document.getElementById('sportsGuideUrl').value = ${JSON.stringify(guideUrl)}; document.getElementById('sportsGuideForm').requestSubmit(); })()`);
  await waitFor("document.querySelector('#sportsEvents button')?.textContent.includes('Alabama Crimson Tide vs. Georgia Bulldogs') && document.getElementById('sportsFeedStatus').textContent.includes('EPGTalk covers selected games')");
  assert.equal(sportsGuideCalls, 1);
  assert.equal(sportsCalls.length, 0);
  await js("document.querySelector('#sportsEvents button').click()");
  await waitFor("document.querySelector('#sportsMatches .sports-confidence')?.textContent === 'Possible match' && document.getElementById('sportsMatches').textContent.includes('Guide checked')");
  writeFileSync(join(output, "sports-account-free.png"), (await window.webContents.capturePage()).toPNG());
  await js("document.querySelector('#sportsMatches .primary').click()");
  await waitFor(`window.jellyfin.playback.getState().then(state => state.phase === 'playing' && state.iptvIdentity?.itemId === '${providerState.sportsEvent.channelId}')`);
  await js("document.getElementById('playerView').querySelector('[data-player-route=sports]').click()");
  await waitFor("document.getElementById('playerView').classList.contains('is-hidden') && !document.getElementById('sportsConnectFeed').disabled");
  assert.equal(sportsGuideCalls, 1);
  await js(`(() => { document.getElementById('sportsFeedSettings').open = true;
    document.getElementById('sportsFeedKey').value = ${JSON.stringify(sportsApiKey)}; document.getElementById('sportsFeedForm').requestSubmit(); })()`);
  await waitFor("!document.getElementById('sportsRefresh').hidden && !document.getElementById('sportsRefresh').disabled && document.querySelector('#sportsEvents button')?.textContent.includes('Alabama Crimson Tide vs. Georgia Bulldogs')");
  assert.equal(sportsCalls.length, 6);
  assert.equal(new Set(sportsCalls.map(call => call.day)).size, 3);
  assert.deepEqual([...new Set(sportsCalls.map(call => call.league))].sort(), ["ncaaf", "nfl"]);
  assert.equal(readFileSync(join(profile, "sports-schedule.safe")).includes(Buffer.from(sportsApiKey)), false);
  await js("document.querySelector('#sportsEvents button').click()");
  await waitFor("document.querySelector('#sportsMatches .sports-confidence')?.textContent === 'Possible match' && document.getElementById('sportsMatches').textContent.includes('Guide checked')");
  writeFileSync(join(output, "sports-upcoming.png"), (await window.webContents.capturePage()).toPNG());
  await js("document.querySelector('#sportsMatches .primary').click()");
  await waitFor(`window.jellyfin.playback.getState().then(state => state.phase === 'playing' && state.iptvIdentity?.itemId === '${providerState.sportsEvent.channelId}')`);
  await js("document.getElementById('playerView').querySelector('[data-player-route=sports]').click()");
  await waitFor("document.getElementById('playerView').classList.contains('is-hidden') && !document.getElementById('sportsView').classList.contains('is-hidden') && !!document.querySelector('#sportsMatches .primary')");
  assert.equal(sportsCalls.length, 6);
  const testKickoff = new Date(providerState.sportsEvent.kickoff * 1000).toISOString();
  const schedule = JSON.stringify({ events: [
    { id: "test-game", league: "ncaaf", away: "Alabama", home: "Georgia", startUtc: testKickoff, broadcasts: [{ network: "FOX", coverage: "national" }] },
    { id: "test-abc", league: "ncaaf", away: "Texas Tech", home: "Utah", startUtc: testKickoff, broadcasts: [{ network: "ABC", coverage: "unknown" }] },
  ] });
  await js(`(() => { const file = document.getElementById('sportsScheduleInput'); const data = new DataTransfer();
    data.items.add(new File([${JSON.stringify(schedule)}], 'sports-test.json', {type:'application/json'}));
    file.files = data.files; file.dispatchEvent(new Event('change')); })()`);
  await waitFor("document.querySelector('#sportsEvents [data-event-id=test-game]')?.textContent.includes('Alabama vs. Georgia')");
  await js("document.querySelector('#sportsEvents [data-event-id=test-game]').click()");
  await waitFor("document.getElementById('sportsMatches').textContent.includes('without naming the teams')");
  assert.equal(await js("document.querySelector('#sportsMatches .sports-confidence').textContent"), "Likely match");
  writeFileSync(join(output, "sports-hub.png"), (await window.webContents.capturePage()).toPNG());
  await js("document.querySelector('#sportsMatches .primary').click()");
  await waitFor(`window.jellyfin.playback.getState().then(state => state.phase === 'playing' && state.iptvIdentity?.itemId === '${providerState.sportsEvent.channelId}')`);
  await js("document.getElementById('closePlayerButton').click()");
  await waitFor("!document.getElementById('sportsView').classList.contains('is-hidden') && !!document.querySelector('#sportsMatches .primary')");
  await waitFor("window.jellyfin.playback.getState().then(state => !state.playbackId || state.phase === 'stopped')");

  await js("document.querySelector('#sportsEvents [data-event-id=test-abc]').click()");
  await waitFor("document.getElementById('sportsStatus').textContent === '28 matching channels.' && document.querySelectorAll('#sportsMatchResults li').length === 25");
  assert.equal(await js("document.getElementById('sportsMatchResults').textContent.includes('WFAA')"), false);
  await js("document.querySelector('#sportsMatchResults .sports-show-more').click()");
  assert.equal(await js("document.querySelectorAll('#sportsMatchResults li').length"), 28);
  await js("(() => { const input = document.getElementById('sportsChannelFilter'); input.focus(); input.value = 'Texas'; input.dispatchEvent(new Event('input')); })()");
  assert.deepEqual(await js("Array.from(document.querySelectorAll('#sportsMatchResults li strong'), row => row.textContent)"), ["US | ABC 13 HOUSTON TX (KTRK)", "WFAA"]);
  assert.equal(await js("document.activeElement.id"), "sportsChannelFilter");
  await js("document.querySelector('#sportsMatchResults .primary').click()");
  await waitFor("window.jellyfin.playback.getState().then(state => state.phase === 'playing' && state.iptvIdentity?.itemId === '11026')");
  await js("document.getElementById('closePlayerButton').click()");
  await waitFor("window.jellyfin.playback.getState().then(state => !state.playbackId || state.phase === 'stopped')");

  await js("document.getElementById('loginIptvButton').click()");
  await waitFor("!document.querySelector('.iptv-screen').classList.contains('is-hidden')");
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(join(profile, "localfirst.sqlite3"), { readOnly: true });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM servers").get().n, 0);
  assert.equal(Buffer.from(db.prepare("SELECT protected_configuration FROM iptv_providers").get().protected_configuration).includes(Buffer.from("fixture-password")), false);
  db.close();
  await js("document.querySelector('[data-action=guide]').click()");
  assert.equal(await js("document.querySelector('.iptv-screen').classList.contains('is-guide-mode')"), false);
  await js("document.querySelector('[data-action=add]').click()");
  await submit("Expired account", "expired");
  await waitFor("document.querySelector('[data-role=provider-name]').textContent === 'Expired account' && document.querySelector('[data-role=status]').textContent.includes('rejected or expired')");
  writeFileSync(join(output, "expired-account.png"), (await window.webContents.capturePage()).toPNG());
  await require("./navigation-acceptance.cjs")({ window, js, waitFor, testBuild, output, providerId });
  writeFileSync(join(output, "result.json"), JSON.stringify({ passed: true, electron: process.versions.electron, accountSetup: true, osProtection: true, signedOutBrowsing: true, pagination: true, multilingualSearch: true, providerGuide: true, sportsSchedule: true, sportsAccountFree: true, livePlayback: true, goLive: true, decodedFrameCapture: true, stopPlayback: true, failedRefreshRecovery: true, moviesAndSeries: true, moviePlayback: true, episodePlayback: true, episodeSeek: true, expiredAccount: true, horizontalOverflow: overflow }, null, 2));
  console.log("IPTV Electron acceptance passed: protected setup, signed-out catalogue, live channels, movie playback, season selection, episode playback and seeking, provider guide, Sports Hub matching, refresh recovery and expired credentials.");
  fixture.server.closeAllConnections(); await fixture.close();
  window.close();
}
