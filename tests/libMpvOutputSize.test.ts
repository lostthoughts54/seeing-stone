import { describe, expect, it } from "vitest";
import { libMpvOutputSize } from "../src/main/services/libMpvOutputSize";

describe("automatic physical video output", () => {
  it.each([1, 1.5, 2])("renders a 4K physical viewport at %s Windows scaling", (scale) => {
    expect(libMpvOutputSize({ width: 3840 / scale, height: 2160 / scale, deviceScaleFactor: scale },
      { width: 3840, height: 2160 })).toEqual({ width: 3840, height: 2160 });
  });
  it("limits a stale or oversized viewport to a 1440p display", () => {
    expect(libMpvOutputSize({ width: 3840, height: 2160, deviceScaleFactor: 2 },
      { width: 2560, height: 1440 })).toEqual({ width: 2560, height: 1440 });
  });
  it.each([[1920, 1080], [1280, 720], [3440, 1440]])("keeps a smaller %sx%s viewport", (width, height) => {
    expect(libMpvOutputSize({ width, height, deviceScaleFactor: 1 }, { width: 5120, height: 2880 }))
      .toEqual({ width, height });
  });
  it("fits an ultrawide viewport within 4K without changing its aspect ratio", () => {
    expect(libMpvOutputSize({ width: 5120, height: 1440, deviceScaleFactor: 1 }, { width: 5120, height: 1440 }))
      .toEqual({ width: 3840, height: 1080 });
  });
  it("keeps CPU readback within 1080p", () => {
    expect(libMpvOutputSize({ width: 2560, height: 1440, deviceScaleFactor: 1 }, { width: 3840, height: 2160 }, true))
      .toEqual({ width: 1920, height: 1080 });
  });
});
