interface RecordingTimes { startUtc: string; endUtc: string }

interface RecordingFormRequest extends RecordingTimes {
  label: string;
  detail: string;
  editable: boolean;
  save(times: RecordingTimes): Promise<void>;
  saved(): void;
}

export const iptvRecordingLocation = "Keep Seeing Stone running during the recording. Files are saved in Videos → Seeing Stone Recordings.";

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function localDateTime(date: Date): string {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
}

export function mountRecordingScheduleForm(panel: HTMLElement, errorText: (error: unknown) => string) {
  const dialog = document.createElement("dialog");
  dialog.className = "iptv-recording-dialog";
  dialog.innerHTML = `
    <h2>Schedule recording</h2>
    <p data-role="channel"></p>
    <form>
      <div data-role="edit-times">
        <label>Starts (local time)<input type="datetime-local" name="start" step="1" required></label>
        <label>Ends (local time)<input type="datetime-local" name="end" step="1" required></label>
      </div>
      <p data-role="times" hidden></p>
      <p data-role="detail" class="iptv-muted"></p>
      <p data-role="message" class="iptv-muted" role="status"></p>
      <div class="iptv-actions"><button type="button" data-action="close">Back</button><button type="submit" class="primary">Schedule recording</button></div>
    </form>`;
  panel.append(dialog);
  const heading = dialog.querySelector("h2")!;
  heading.id = `${panel.id}ScheduleRecordingHeading`;
  dialog.setAttribute("aria-labelledby", heading.id);
  const form = dialog.querySelector("form")!;
  const label = dialog.querySelector<HTMLElement>("[data-role=channel]")!;
  const times = form.querySelector<HTMLElement>("[data-role=times]")!;
  const edit = form.querySelector<HTMLElement>("[data-role=edit-times]")!;
  const detail = form.querySelector<HTMLElement>("[data-role=detail]")!;
  const status = form.querySelector<HTMLElement>("[data-role=message]")!;
  const start = form.elements.namedItem("start") as HTMLInputElement;
  const end = form.elements.namedItem("end") as HTMLInputElement;
  const save = form.querySelector<HTMLButtonElement>("[type=submit]")!;
  const back = form.querySelector<HTMLButtonElement>("[data-action=close]")!;
  let request: RecordingFormRequest | undefined;
  let initialStart = "";
  let initialEnd = "";

  back.addEventListener("click", () => dialog.close());
  dialog.addEventListener("keydown", (event) => event.stopPropagation());
  dialog.addEventListener("cancel", (event) => { if (save.disabled) event.preventDefault(); });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!request || save.disabled) return;
    const current = request;
    const starts = new Date(start.value === initialStart ? current.startUtc : start.value);
    const ends = new Date(end.value === initialEnd ? current.endUtc : end.value);
    if (!(ends.getTime() > Math.max(Date.now(), starts.getTime()))) {
      status.textContent = "Choose an end time after the start time and in the future.";
      return;
    }
    save.disabled = true;
    back.disabled = true;
    status.textContent = "";
    void current.save({ startUtc: starts.toISOString(), endUtc: ends.toISOString() }).then(() => {
      if (!dialog.open || request !== current) return;
      dialog.close();
      current.saved();
    }).catch((error) => { if (request === current) status.textContent = errorText(error); })
      .finally(() => { save.disabled = false; back.disabled = false; });
  });

  return {
    show(next: RecordingFormRequest): void {
      request = next;
      const starts = new Date(next.startUtc);
      const ends = new Date(next.endUtc);
      start.value = localDateTime(starts);
      end.value = localDateTime(ends);
      initialStart = start.value;
      initialEnd = end.value;
      start.disabled = end.disabled = !next.editable;
      edit.hidden = !next.editable;
      times.hidden = next.editable;
      times.textContent = next.editable ? "" : dateTime.formatRange(starts, ends);
      label.textContent = next.label;
      detail.textContent = next.detail;
      status.textContent = "";
      if (!dialog.open) dialog.showModal();
    },
    close(): void { dialog.close(); },
  };
}
