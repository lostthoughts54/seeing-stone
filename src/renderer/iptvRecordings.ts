import type { IptvCatalogueItem, IptvChannelSchedule, IptvRecordingSchedule, IptvRecordingStatus } from "../shared/iptv";
import { iptvRecordingLocation, mountRecordingScheduleForm } from "./recordingScheduleForm";

const statusLabels: Record<IptvRecordingStatus, string> = {
  scheduled: "Scheduled", starting: "Tuning channel", recording: "Recording", reconnecting: "Reconnecting",
  completed: "Saved", partial: "Saved with gaps", missed: "Missed", failed: "Failed", cancelled: "Cancelled",
};
const pendingStatuses: IptvRecordingStatus[] = ["scheduled", "starting", "recording", "reconnecting"];
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function mountIptvRecordings(panel: HTMLElement, errorText: (error: unknown) => string) {
  const form = mountRecordingScheduleForm(panel, errorText);
  const listDialog = document.createElement("dialog");
  listDialog.className = "iptv-recording-dialog";
  listDialog.setAttribute("aria-labelledby", "iptvRecordingsHeading");
  listDialog.innerHTML = `
    <div class="iptv-recordings-header"><h2 id="iptvRecordingsHeading">IPTV recordings</h2><button type="button" data-action="close">Close</button></div>
    <p class="iptv-muted" data-role="message" role="status"></p>
    <div data-role="list" class="iptv-recordings-list"></div>`;
  panel.append(listDialog);
  listDialog.querySelector<HTMLButtonElement>("[data-action=close]")!.addEventListener("click", () => listDialog.close());
  listDialog.addEventListener("keydown", (event) => event.stopPropagation());
  const listMessage = listDialog.querySelector<HTMLElement>("[data-role=message]")!;
  const list = listDialog.querySelector<HTMLElement>("[data-role=list]")!;
  let rendered = "";
  let poll: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let actionPending = false;

  function render(schedules: IptvRecordingSchedule[]): void {
    const snapshot = JSON.stringify(schedules);
    if (snapshot === rendered) return;
    rendered = snapshot;
    const focus = document.activeElement instanceof HTMLButtonElement ? document.activeElement.dataset.recordingAction : undefined;
    list.replaceChildren();
    if (!schedules.length) list.textContent = "No IPTV recordings yet.";
    for (const entry of schedules) {
      const row = document.createElement("article");
      const title = document.createElement("h3");
      title.textContent = entry.title;
      const detail = document.createElement("p");
      detail.textContent = `${entry.title === entry.channelName ? "" : `${entry.channelName} · `}${dateTime.formatRange(new Date(entry.startUtc), new Date(entry.endUtc))}`;
      const status = document.createElement("p");
      status.textContent = entry.parts > 1 ? `${statusLabels[entry.status]} · ${entry.parts} files` : statusLabels[entry.status];
      row.append(title, detail, status);
      if (pendingStatuses.includes(entry.status)) {
        const cancel = document.createElement("button");
        cancel.type = "button";
        cancel.dataset.recordingAction = `cancel-${entry.id}`;
        cancel.textContent = entry.status === "scheduled" ? "Cancel schedule" : "Stop recording";
        cancel.addEventListener("click", () => {
          if (actionPending) return;
          actionPending = true;
          cancel.disabled = true;
          listMessage.textContent = "";
          void window.iptv.cancelRecordingSchedule({ id: entry.id }).then(() => refresh())
            .catch((error) => { listMessage.textContent = errorText(error); })
            .finally(() => { actionPending = false; cancel.disabled = false; });
        });
        row.append(cancel);
      }
      if (entry.parts) {
        const folder = document.createElement("button");
        folder.type = "button";
        folder.dataset.recordingAction = `folder-${entry.id}`;
        folder.textContent = "Open folder";
        folder.addEventListener("click", () => {
          listMessage.textContent = "";
          void window.iptv.openRecordingFolder({ id: entry.id }).catch((error) => { listMessage.textContent = errorText(error); });
        });
        row.append(folder);
      }
      list.append(row);
    }
    if (focus) {
      const button = Array.from(list.querySelectorAll<HTMLButtonElement>("button")).find((item) => item.dataset.recordingAction === focus);
      (button ?? listDialog.querySelector<HTMLButtonElement>("[data-action=close]"))?.focus();
    }
  }

  async function refresh(): Promise<void> {
    if (!listDialog.open) return;
    clearTimeout(poll);
    const request = ++generation;
    try {
      const schedules = await window.iptv.listRecordingSchedules();
      if (request === generation) render(schedules);
    } catch (error) {
      if (request === generation) listMessage.textContent = errorText(error);
    } finally {
      if (request === generation) poll = setTimeout(() => { void refresh(); }, 2000);
    }
  }

  listDialog.addEventListener("close", () => { generation++; clearTimeout(poll); });
  function showList(message = ""): void {
    listMessage.textContent = message;
    if (!listDialog.open) listDialog.showModal();
    void refresh();
  }

  return {
    showList,
    schedule(item: IptvCatalogueItem, programme?: IptvChannelSchedule["programmes"][number]): void {
      const now = Date.now();
      const starts = programme ? Math.max(Date.parse(programme.startUtc), now) : Math.ceil(now / 60_000) * 60_000;
      const ends = programme ? Date.parse(programme.endUtc) : starts + 3_600_000;
      form.show({
        label: programme ? `${programme.title} · ${item.name}` : item.name,
        detail: iptvRecordingLocation, editable: true,
        startUtc: new Date(starts).toISOString(), endUtc: new Date(ends).toISOString(),
        save: (times) => window.iptv.createRecordingSchedule({
          ...times, channelId: item.identity.itemId, providerId: item.identity.providerId, title: programme?.title.slice(0, 240),
        }),
        saved: () => showList("Recording scheduled."),
      });
    },
    close(): void { form.close(); listDialog.close(); },
  };
}
