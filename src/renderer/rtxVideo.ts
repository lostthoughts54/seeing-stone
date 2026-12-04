import type { RtxVideoPreference } from "../shared/contracts";

export function mountRtxVideoSettings(): { refresh(): Promise<void> } {
  const selects = ["profileRtxVideoSelect", "playerRtxVideoSelect"].map((id) => document.getElementById(id) as HTMLSelectElement);
  const statuses = ["profileRtxVideoStatus", "playerRtxVideoStatus"].map((id) => document.getElementById(id)!);
  let saving = false;
  function render(value: RtxVideoPreference): void {
    const messages: Record<RtxVideoPreference["status"], string> = {
      idle: "Automatic detection when playback starts.",
      off: "RTX upscaling is off.",
      waiting: "Checking this video and GPU…",
      unsupported: "Using standard scaling for this video or GPU.",
      "not-needed": "This video does not need upscaling at this window size.",
      requested: "Requesting NVIDIA RTX upscaling…",
      enabled: `NVIDIA RTX upscaling enabled (${value.scale.toFixed(2)}×). Driver settings control the effect.`,
      fallback: "RTX upscaling is unavailable. Using standard scaling.",
    };
    for (const select of selects) { select.value = value.mode; select.disabled = saving; }
    for (const status of statuses) status.textContent = messages[value.status];
  }
  async function refresh(): Promise<void> {
    if (saving) return;
    try {
      const value = await window.jellyfin.playback.getRtxVideoPreference();
      if (!saving) render(value);
    } catch {
      for (const select of selects) select.disabled = true;
      for (const status of statuses) status.textContent = "Video upscaling settings are unavailable.";
    }
  }
  for (const select of selects) select.addEventListener("change", async () => {
    if (saving) return;
    const mode = select.value === "off" ? "off" : "auto";
    saving = true;
    for (const control of selects) control.disabled = true;
    try { await window.jellyfin.playback.setRtxVideoPreference({ mode }); }
    catch { for (const status of statuses) status.textContent = "Could not save the upscaling setting."; }
    finally { saving = false; }
    await refresh();
  });
  setInterval(() => {
    if (selects.some((select) => select.getClientRects().length > 0)) void refresh();
  }, 1500);
  void refresh();
  return { refresh };
}
