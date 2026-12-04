import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { RtxVideoService } from "../src/main/services/rtxVideo";

const nvidia = [{ text: "GL_RENDERER='ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Ti Direct3D11)'" }];
const enabled = [{ prefix: "d3d11vpp", level: "v", text: "NVIDIA RTX Super Resolution enabled" }];
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "seeing-stone-rtx-"));
  const service = new RtxVideoService(directory);
  await service.initialize();
  const params: Record<string, unknown> = { dw: 1280, dh: 720, pixelformat: "d3d11", gamma: "bt.1886" };
  const port = { command: vi.fn(), getProperty: vi.fn(() => params) };
  service.attach(port);
  return { service, params, port, directory };
}

describe("RTX video upscaling", () => {
  it("fits 1080p to 1440p or 4K output, and excludes ultrawide letterboxing", async () => {
    const { service, params } = await fixture();
    params.dw = 1920; params.dh = 1080;
    service.update(nvidia, 2560, 1440);
    expect(service.get().scale).toBe(1.33);
    service.update([], 3840, 2160);
    expect(service.get().scale).toBe(2);
    service.update([], 3440, 1440);
    expect(service.get().scale).toBe(1.33);
    service.update([], 1920, 1080);
    expect(service.get().status).toBe("not-needed");
  });
  it("requests NVIDIA scaling at the display size and waits for driver confirmation", async () => {
    const {service, port} = await fixture();
    service.update(nvidia, 1920, 1080);
    expect(port.command).toHaveBeenCalledWith(["vf", "add", "@seeing-stone-rtx:d3d11vpp=scaling-mode=nvidia:scale=1.5"]);
    expect(service.get().status).toBe("requested");
    service.update(enabled, 1920, 1080);
    expect(service.get().status).toBe("enabled");
    expect(port.command).toHaveBeenCalledTimes(1);
    service.update([], 1280, 720);
    expect(port.command).toHaveBeenLastCalledWith(["vf", "remove", "@seeing-stone-rtx"]);
    expect(service.get().status).toBe("not-needed");
  });

  it("does not alter playback on non-RTX GPUs, HDR video, or copy-back decoding", async () => {
    const {service, port, params} = await fixture();
    service.update([{ text: "GL_RENDERER='ANGLE (Intel)'" }], 1920, 1080);
    expect(service.get().status).toBe("unsupported");
    params.gamma = "pq";
    service.update(nvidia, 1920, 1080);
    expect(port.command).not.toHaveBeenCalled();
    params.gamma = "bt.1886";
    params.pixelformat = "nv12";
    service.update([], 1920, 1080);
    expect(port.command).not.toHaveBeenCalled();
  });

  it("removes just its own filter if the driver rejects RTX and does not retry every poll", async () => {
    const {service, port} = await fixture();
    service.update(nvidia, 1920, 1080);
    service.update([{ prefix: "d3d11vpp", level: "warn", text: "Failed to enable NVIDIA RTX Super Resolution" }], 1920, 1080);
    expect(service.get()).toEqual({ mode: "auto", status: "fallback", scale: 1 });
    expect(port.command).toHaveBeenLastCalledWith(["vf", "remove", "@seeing-stone-rtx"]);
    service.update([], 1920, 1080);
    expect(port.command).toHaveBeenCalledTimes(2);
  });

  it("contains filter command failures and retries only after an explicit setting change", async () => {
    const {service, port} = await fixture();
    port.command.mockImplementationOnce(() => { throw new Error("unsupported filter"); });
    expect(() => service.update(nvidia, 1920, 1080)).not.toThrow();
    service.update([], 1920, 1080);
    expect(service.get().status).toBe("fallback");
    expect(port.command).toHaveBeenCalledTimes(1);
    await service.setMode("auto");
    service.update([], 1920, 1080);
    expect(port.command).toHaveBeenCalledTimes(2);
  });

  it("persists Off, serializes writes, and removes the filter immediately", async () => {
    const {service, port, directory} = await fixture();
    service.update(nvidia, 1920, 1080);
    await Promise.all([service.setMode("auto"), service.setMode("off")]);
    expect(port.command).toHaveBeenLastCalledWith(["vf", "remove", "@seeing-stone-rtx"]);
    const restarted = new RtxVideoService(directory);
    await restarted.initialize();
    expect(restarted.get().mode).toBe("off");
    service.detach();
    expect(service.get().scale).toBe(1);
  });

  it("caps enlargement at 2x and bypasses malformed source dimensions", async () => {
    const {service, port, params} = await fixture();
    params.dw = 640; params.dh = 360;
    service.update(nvidia, 1920, 1080);
    expect(service.get().scale).toBe(2);
    params.dw = Infinity;
    service.update([], 1920, 1080);
    expect(service.get().status).toBe("unsupported");
    expect(port.command).toHaveBeenLastCalledWith(["vf", "remove", "@seeing-stone-rtx"]);
  });
});
