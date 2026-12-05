import { normalizeLiveTvSearchText } from "../shared/liveTvSearch";
import {
  SPORTS_SCHEDULE_MAX_BYTES, sportsGuideUrlSchema, sportsLocalDay, sportsRefreshIntervalSchema, type SportsCandidateInput, type SportsChannelMatch,
  type SportsChannelResults, type SportsEvent, type SportsMatchReason, type SportsScheduleRequest, type SportsScheduleSettings, type SportsScheduleState,
} from "../shared/sports";
import { iptvRecordingLocation, mountRecordingScheduleForm } from "./recordingScheduleForm";
import "./sportsHub.css";

const confidenceLabel = { "epg-confirmed": "EPG confirmed", likely: "Likely match", possible: "Possible match", conflicting: "Conflicting programming" };
const confidenceOrder = { "epg-confirmed": 0, likely: 1, possible: 2, conflicting: 3 };
const reasonLabel: Record<SportsMatchReason, string> = {
  "guide-names-matchup": "The guide names both teams at kickoff.",
  "guide-generic-football": "The network matches. The guide lists football without naming the teams.",
  "national-network": "The channel matches the national network assignment.",
  "uncertain-market": "The network matches. The local matchup is unknown.",
  "alternate-feed": "The channel name suggests a related network feed.",
  "different-programme": "The guide lists different or conflicting programming in this slot.",
  "guide-matchup-unverified": "The latest guide listing could not confirm this matchup.",
};
const guideLabel = { unchecked: "Guide unchecked", unavailable: "No guide listing for this window", stale: "Guide data is stale", available: "Guide checked" };
const localTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const dateLabel = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "short", day: "numeric", timeZone: "UTC" });
const channelPageSize = 25;

interface SportsElements {
  view: HTMLElement;
  file: HTMLInputElement;
  example: HTMLElement;
  status: HTMLElement;
  browse: HTMLElement;
  team: HTMLInputElement;
  league: HTMLSelectElement;
  events: HTMLElement;
  matches: HTMLElement;
  matchHeading: HTMLElement;
  channelFilterLabel: HTMLLabelElement;
  channelFilter: HTMLInputElement;
  matchResults: HTMLElement;
  feedNotice: HTMLElement;
  feedSettings: HTMLDetailsElement;
  feedForm: HTMLFormElement;
  feedKey: HTMLInputElement;
  connectFeed: HTMLButtonElement;
  feedWebsite: HTMLButtonElement;
  guideForm: HTMLFormElement;
  guideUrl: HTMLInputElement;
  connectGuide: HTMLButtonElement;
  guideWebsite: HTMLButtonElement;
  connected: HTMLElement;
  interval: HTMLSelectElement;
  intervalLabel: HTMLLabelElement;
  disconnectFeed: HTMLButtonElement;
  refresh: HTMLButtonElement;
  sourceLabel: HTMLLabelElement;
  source: HTMLSelectElement;
  dayLabel: HTMLLabelElement;
  day: HTMLSelectElement;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function button(text: string): HTMLButtonElement {
  const node = element("button", text);
  node.type = "button";
  return node;
}

function message(error: unknown, fallback: string): string {
  return error && typeof error === "object" && "message" in error && typeof error.message === "string"
    ? error.message : fallback;
}

export function mountSportsHub(ui: SportsElements, tune: (input: SportsCandidateInput, match: SportsChannelMatch) => Promise<void>) {
  let imported: SportsEvent[] = [];
  let schedule: SportsScheduleState | undefined;
  let scheduleLoading = false;
  let settingsChanging = false;
  let scheduleError = "";
  let visible = false;
  let refreshTimer: number | undefined;
  let selected: SportsEvent | undefined;
  let results: SportsChannelResults | undefined;
  let revision = 0;
  let importing = false;
  let loading = false;
  let visibleChannels = channelPageSize;
  let preparingRecording: SportsCandidateInput | undefined;
  const checking = new Set<string>();
  const guideErrors = new Map<string, string>();
  const recordingForm = mountRecordingScheduleForm(ui.view, error => message(error, "The recording could not be scheduled."));

  ui.example.textContent = JSON.stringify({ events: [{
    id: "example", league: "ncaaf", away: "Alabama", home: "Georgia", startUtc: "2030-10-05T15:30:00-04:00",
    broadcasts: [{ network: "FOX", coverage: "national" }],
  }] }, null, 2);

  const currentEvents = () => ui.source.value === "import" ? imported : schedule?.events ?? [];
  const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

  function renderEvents(): void {
    const events = currentEvents();
    const zone = timeZone();
    const query = normalizeLiveTvSearchText(ui.team.value);
    const rows = events.filter(event => (!ui.league.value || event.league === ui.league.value)
      && (!ui.day.value || ui.source.value === "import" || sportsLocalDay(Date.parse(event.startUtc), zone) === ui.day.value)
      && normalizeLiveTvSearchText(`${event.away} ${event.home} ${(event.awayAliases ?? []).join(" ")} ${(event.homeAliases ?? []).join(" ")}`).includes(query));
    const selectedButton = document.activeElement instanceof HTMLButtonElement
      && ui.events.contains(document.activeElement) ? document.activeElement.dataset.eventId : undefined;
    let nextFocus: HTMLButtonElement | undefined;
    ui.events.replaceChildren(...rows.map(event => {
      const item = document.createElement("li");
      const select = button("");
      select.dataset.eventId = event.id;
      select.setAttribute("aria-pressed", String(event === selected));
      select.append(element("strong", `${event.away} vs. ${event.home}`),
        element("span", [localTime.format(new Date(event.startUtc)), ...new Set(event.broadcasts.map(broadcast => broadcast.network))].join(" · ")));
      select.addEventListener("click", () => { void find(event); });
      if (event.id === selectedButton) nextFocus = select;
      item.append(select);
      return item;
    }));
    if (!rows.length && events.length) ui.events.append(element("li", "No games match these filters."));
    nextFocus?.focus({ preventScroll: true });
  }

  function resetSelection(): void {
    revision += 1;
    selected = undefined;
    results = undefined;
    loading = false;
    checking.clear();
    guideErrors.clear();
  }

  function renderSchedule(): void {
    const configured = Boolean(schedule?.configured);
    const usesGuide = schedule?.source === "guide";
    ui.connectFeed.textContent = schedule?.source === "api" ? "Replace API key" : "Connect schedule feed";
    ui.connectGuide.textContent = usesGuide ? "Replace guide URL" : "Connect free guide";
    ui.connected.hidden = !configured;
    ui.refresh.hidden = !configured || usesGuide;
    ui.refresh.disabled = scheduleLoading || settingsChanging;
    ui.connectFeed.disabled = scheduleLoading || settingsChanging;
    ui.connectGuide.disabled = scheduleLoading || settingsChanging;
    ui.disconnectFeed.disabled = scheduleLoading || settingsChanging;
    ui.intervalLabel.hidden = usesGuide;
    ui.interval.disabled = scheduleLoading || settingsChanging;
    ui.interval.value = String(schedule?.refreshMinutes ?? 15);
    ui.sourceLabel.hidden = !imported.length;
    ui.browse.hidden = !configured && !imported.length;
    ui.dayLabel.hidden = ui.source.value === "import";
    const chosenDay = ui.day.value;
    const days = schedule?.days ?? [];
    if (Array.from(ui.day.options).slice(1).map(option => option.value).join(",") !== days.join(",")) {
      ui.day.replaceChildren(new Option("All three days", ""), ...days.map((day, index) =>
        new Option(index === 0 ? "Today" : dateLabel.format(Date.parse(`${day}T00:00:00Z`)), day)));
      ui.day.value = days.includes(chosenDay) ? chosenDay : "";
    }
    if (scheduleError) ui.feedNotice.textContent = scheduleError;
    else if (settingsChanging) ui.feedNotice.textContent = "Updating schedule settings…";
    else if (scheduleLoading && !schedule?.events.length) ui.feedNotice.textContent = "Loading upcoming games…";
    else if (!configured) ui.feedNotice.textContent = "Connect a schedule feed to load today and the next two days automatically.";
    else {
      const details = [schedule?.message];
      if (schedule?.stale) details.push("Showing saved games while refresh is unavailable or pending.");
      if (usesGuide) {
        details.push("EPGTalk covers selected games and refreshes at most twice daily. Sources include ESPN and TVmaze (CC BY-SA).");
        if (!schedule?.events.length) details.push("No named NFL or college games are listed in this window.");
      } else if (schedule?.coverage === "partial") details.push("The feed returned part of the three-day schedule.");
      if (schedule?.coverage === "empty" && !details[0]) details.push("No schedule is cached yet.");
      if (schedule?.coverage === "complete" && !schedule.events.length) details.push("No NFL or FBS games are listed for the next three days.");
      ui.feedNotice.textContent = details.filter(Boolean).join(" ");
    }
    renderEvents();
  }

  function applySchedule(next: SportsScheduleState): void {
    schedule = next;
    if (selected && ui.source.value === "automatic") {
      const current = next.events.find(event => event.id === selected?.id);
      if (!current) {
        resetSelection();
        ui.status.textContent = "The selected game is outside the current schedule.";
        renderChannels();
      } else if (JSON.stringify(current) !== JSON.stringify(selected)) {
        void find(current);
      } else {
        selected = current;
      }
    }
    renderSchedule();
  }

  async function loadSchedule(mode: SportsScheduleRequest["mode"], firstOpen = false): Promise<void> {
    if (scheduleLoading || settingsChanging) return;
    scheduleLoading = true;
    scheduleError = "";
    renderSchedule();
    try {
      const zone = timeZone();
      applySchedule(await window.sports.getSchedule({ mode, timeZone: zone }));
      if (firstOpen && visible && schedule?.configured) applySchedule(await window.sports.getSchedule({ mode: "auto", timeZone: zone }));
    } catch (error) { scheduleError = message(error, "The upcoming schedule could not be loaded."); }
    finally { scheduleLoading = false; renderSchedule(); }
  }

  async function updateSettings(input: SportsScheduleSettings): Promise<void> {
    if (settingsChanging || scheduleLoading) return;
    settingsChanging = true;
    scheduleError = "";
    renderSchedule();
    let saved = false;
    try {
      await window.sports.updateSettings(input);
      saved = true;
      if (input.action === "connect" || input.action === "connect-guide") { ui.feedSettings.open = false; ui.source.value = "automatic"; }
      if (input.action !== "interval") {
        schedule = undefined;
        if (ui.source.value === "automatic") { resetSelection(); renderChannels(); }
      }
    } catch (error) { scheduleError = message(error, "The schedule setting could not be saved."); }
    finally { settingsChanging = false; renderSchedule(); }
    if (saved) await loadSchedule("auto");
  }

  function renderChannels(): void {
    const event = selected;
    ui.matches.hidden = !event;
    ui.matches.setAttribute("aria-busy", String(loading));
    if (!event) { ui.matchResults.replaceChildren(); return; }
    const focused = document.activeElement instanceof HTMLButtonElement && ui.matches.contains(document.activeElement)
      ? document.activeElement.dataset.sportsControl : undefined;
    ui.matchHeading.textContent = `${event.away} vs. ${event.home}`;
    const list = document.createElement("ul");
    list.className = "sports-list sports-channel-list";
    let nextFocus: HTMLButtonElement | undefined;
    const allChannels = results?.channels ?? [];
    const query = normalizeLiveTvSearchText(ui.channelFilter.value);
    const terms = query ? query.split(" ") : [];
    const channels = allChannels.filter(match => {
      if (!terms.length) return true;
      const name = normalizeLiveTvSearchText(`${match.channelName} ${match.region ?? ""} ${match.sourceName}`);
      return terms.every(term => name.includes(term));
    }).sort((left, right) => confidenceOrder[left.confidence] - confidenceOrder[right.confidence]);
    ui.channelFilterLabel.hidden = allChannels.length === 0;
    for (const match of channels.slice(0, visibleChannels)) {
      const input = { eventId: event.id, candidateId: match.candidateId };
      const li = document.createElement("li");
      const title = element("strong", match.channelName);
      const badge = element("span", confidenceLabel[match.confidence]);
      badge.className = "sports-confidence";
      badge.dataset.confidence = match.confidence;
      const source = match.source === "jellyfin" ? "Jellyfin TV" : "Direct IPTV";
      const details = element("span", `${source} · ${match.sourceName}`);
      const reason = element("p", reasonLabel[match.reason]);
      const guide = element("p", guideErrors.get(match.candidateId) ?? guideLabel[match.guide]);
      const actions = document.createElement("div");
      actions.className = "sports-actions";
      const play = button("Tune channel now");
      play.className = "primary";
      play.dataset.sportsControl = `tune:${match.candidateId}`;
      play.setAttribute("aria-label", `Tune ${match.channelName} now`);
      play.addEventListener("click", () => { void tune(input, match); });
      const preparing = preparingRecording?.candidateId === match.candidateId;
      const record = button(preparing ? "Checking recording times…" : "Schedule recording");
      record.dataset.sportsControl = `record:${match.candidateId}`;
      record.setAttribute("aria-disabled", String(Boolean(preparingRecording)));
      record.setAttribute("aria-label", `Schedule recording on ${match.channelName}`);
      record.addEventListener("click", () => { void prepareRecording(input, event, match); });
      const busy = checking.has(match.candidateId);
      const check = button(busy ? "Checking guide…" : "Check guide");
      check.dataset.sportsControl = `check:${match.candidateId}`;
      check.setAttribute("aria-disabled", String(busy));
      check.addEventListener("click", () => { void verify(input); });
      if (focused === play.dataset.sportsControl) nextFocus = play;
      if (focused === record.dataset.sportsControl) nextFocus = record;
      if (focused === check.dataset.sportsControl) nextFocus = check;
      actions.append(play, record, check);
      li.append(title, badge, details, reason, guide, actions);
      list.append(li);
    }
    ui.matchResults.replaceChildren();
    if (loading) ui.matchResults.append(element("p", "Looking for channels…"));
    if (results?.limited) ui.matchResults.append(element("p", "Some sources or search results were unavailable or limited."));
    if (results && !allChannels.length) ui.matchResults.append(element("p", event.broadcasts.length
      ? "No matching channels in your connected Jellyfin TV or Xtream sources."
      : "The schedule feed has no network assignment and the available guides could not verify a channel."));
    if (query && allChannels.length) ui.matchResults.append(element("p", channels.length
      ? `${channels.length} of ${allChannels.length} channels` : "No channels match this filter."));
    if (channels.length) ui.matchResults.append(list);
    if (channels.length > visibleChannels) {
      const more = button(`Show more channels (${visibleChannels} of ${channels.length} shown)`);
      more.className = "sports-show-more";
      more.dataset.sportsControl = "show-more";
      if (focused === more.dataset.sportsControl) nextFocus = more;
      more.addEventListener("click", () => {
        const firstNew = visibleChannels;
        visibleChannels += channelPageSize;
        renderChannels();
        ui.matchResults.querySelectorAll<HTMLButtonElement>(".sports-channel-list .primary")[firstNew]?.focus();
      });
      ui.matchResults.append(more);
    }
    nextFocus?.focus({ preventScroll: true });
  }

  async function prepareRecording(input: SportsCandidateInput, event: SportsEvent, match: SportsChannelMatch): Promise<void> {
    if (preparingRecording) return;
    const request = revision;
    const stillSelected = () => visible && request === revision;
    preparingRecording = input;
    renderChannels();
    const plan = await window.sports.planRecording(input).then(result => preparingRecording === input ? result : null).catch(error => {
      if (preparingRecording === input && stillSelected()) ui.status.textContent = message(error, "Recording times could not be loaded.");
      return null;
    }).finally(() => {
      if (preparingRecording !== input) return;
      preparingRecording = undefined;
      if (stillSelected()) renderChannels();
    });
    if (!plan || !stillSelected()) return;
    if (plan.alreadyScheduled) {
      ui.status.textContent = "This programme is already scheduled in Jellyfin TV.";
      return;
    }
    const iptv = plan.source === "iptv";
    const timing = plan.guide === "estimate" ? "Times are estimated around kickoff. Adjust them for the game."
      : plan.guide === "generic" ? `The guide lists “${plan.programmeTitle}”. The matchup is unverified.`
        : iptv ? "" : `Guide listing “${plan.programmeTitle}”.`;
    const destination = iptv ? iptvRecordingLocation : "Jellyfin will save the recording on the server.";
    let outcome: Awaited<ReturnType<typeof window.sports.scheduleRecording>>;
    recordingForm.show({
      label: `${event.away} vs. ${event.home} · ${match.channelName}`,
      detail: [timing, destination].filter(Boolean).join(" "),
      editable: iptv, startUtc: plan.startUtc, endUtc: plan.endUtc,
      save: async (times) => { outcome = await window.sports.scheduleRecording({ ...input, draftId: plan.draftId, ...(iptv ? { times } : {}) }); },
      saved: () => {
        if (!stillSelected()) return;
        ui.status.textContent = outcome === "already-scheduled" ? "This programme is already scheduled in Jellyfin TV."
          : iptv ? "Game recording scheduled. Manage it in IPTV → Recordings."
            : "Game recording scheduled. Manage it in Jellyfin TV → Scheduled.";
      },
    });
  }

  async function find(event: SportsEvent): Promise<void> {
    if (importing || (loading && event === selected)) return;
    const request = ++revision;
    preparingRecording = undefined;
    if (selected?.id !== event.id) ui.channelFilter.value = "";
    visibleChannels = channelPageSize;
    selected = event;
    results = undefined;
    checking.clear();
    guideErrors.clear();
    loading = true;
    ui.status.textContent = `Looking for channels for ${event.away} vs. ${event.home}.`;
    renderEvents();
    renderChannels();
    try {
      const response = await window.sports.find({ eventId: event.id });
      if (request !== revision) return;
      results = response;
      ui.status.textContent = `${response.channels.length} matching ${response.channels.length === 1 ? "channel" : "channels"}.`;
    } catch (error) {
      if (request === revision) ui.status.textContent = message(error, "Channel lookup failed. Select the game again to retry.");
    } finally {
      if (request === revision) {
        loading = false;
        renderChannels();
        for (const channel of results?.channels.filter(channel => channel.guide === "unchecked").slice(0, 3) ?? []) {
          void verify({ eventId: event.id, candidateId: channel.candidateId }, false);
        }
      }
    }
  }

  async function verify(input: SportsCandidateInput, announce = true): Promise<void> {
    if (!results || importing || checking.has(input.candidateId)) return;
    const request = revision;
    checking.add(input.candidateId);
    guideErrors.delete(input.candidateId);
    renderChannels();
    try {
      const updated = await window.sports.verify(input);
      if (request !== revision || !results) return;
      results = { ...results, channels: results.channels.map(channel => channel.candidateId === updated.candidateId ? updated : channel) };
      if (announce) ui.status.textContent = `${updated.channelName}: ${confidenceLabel[updated.confidence]}. ${guideLabel[updated.guide]}.`;
    } catch (error) {
      if (request === revision) guideErrors.set(input.candidateId, message(error, "The channel guide could not be checked."));
    } finally {
      if (request === revision) { checking.delete(input.candidateId); renderChannels(); }
    }
  }

  async function importFile(file: File): Promise<void> {
    if (file.size > SPORTS_SCHEDULE_MAX_BYTES) { ui.status.textContent = "Choose a schedule file under 512 KB."; return; }
    importing = true;
    ui.file.disabled = true;
    ui.status.textContent = "Importing schedule…";
    try {
      imported = await window.sports.importSchedule({ text: await file.text() });
      ui.source.value = "import";
      resetSelection();
      ui.status.textContent = `Imported ${imported.length} ${imported.length === 1 ? "game" : "games"}. Select a game to find channels.`;
      renderSchedule();
      renderChannels();
    } catch (error) { ui.status.textContent = message(error, "The schedule could not be imported."); }
    finally { importing = false; ui.file.disabled = false; }
  }

  ui.file.addEventListener("change", () => {
    const file = ui.file.files?.[0];
    ui.file.value = "";
    if (file && !importing) void importFile(file);
  });
  ui.team.addEventListener("input", renderEvents);
  ui.channelFilter.addEventListener("input", () => {
    visibleChannels = channelPageSize;
    renderChannels();
  });
  ui.league.addEventListener("change", renderEvents);
  ui.day.addEventListener("change", renderEvents);
  ui.source.addEventListener("change", () => {
    resetSelection();
    ui.status.textContent = "";
    renderSchedule();
    renderChannels();
  });
  ui.refresh.addEventListener("click", () => { void loadSchedule("refresh"); });
  function openFeedWebsite(source: "api" | "guide"): void {
    void window.sports.openFeedWebsite({ source }).catch(error => {
      scheduleError = message(error, "Could not open the sports feed website.");
      renderSchedule();
    });
  }
  ui.feedWebsite.addEventListener("click", () => openFeedWebsite("api"));
  ui.guideWebsite.addEventListener("click", () => openFeedWebsite("guide"));
  ui.guideForm.addEventListener("submit", event => {
    event.preventDefault();
    const url = sportsGuideUrlSchema.safeParse(ui.guideUrl.value);
    if (!url.success) {
      scheduleError = "Paste the compressed Sports guide URL from EPGTalk or its GitHub mirror.";
      renderSchedule();
      return;
    }
    ui.guideUrl.value = "";
    void updateSettings({ action: "connect-guide", url: url.data });
  });
  ui.feedForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const key = ui.feedKey.value.trim();
    ui.feedKey.value = "";
    if (key) void updateSettings({ action: "connect", key, timeZone: timeZone() });
  });
  ui.disconnectFeed.addEventListener("click", () => { void updateSettings({ action: "disconnect" }); });
  ui.interval.addEventListener("change", () => {
    const minutes = sportsRefreshIntervalSchema.safeParse(Number(ui.interval.value));
    if (minutes.success) void updateSettings({ action: "interval", minutes: minutes.data });
  });

  return {
    setVisible(next: boolean): void {
      if (next === visible) return;
      visible = next;
      window.clearInterval(refreshTimer);
      if (visible) {
        void loadSchedule("cache", true);
        refreshTimer = window.setInterval(() => { if (schedule?.configured) void loadSchedule("auto"); }, 60_000);
      } else {
        recordingForm.close();
        if (preparingRecording) { preparingRecording = undefined; renderChannels(); }
      }
    },
  };
}
