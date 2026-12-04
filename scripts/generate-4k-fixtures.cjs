"use strict";

// Generated, local-only test media. No downloaded or redistributed movie assets.
const { spawnSync } = require("node:child_process");
const { mkdirSync, existsSync, writeFileSync, renameSync } = require("node:fs");
const { resolve } = require("node:path");
const root = resolve(__dirname, "..");
const directory = resolve(root, ".runtime", "4k-fixtures");
mkdirSync(directory, { recursive: true });
const software = process.argv.includes("--software");
const fixtures = [];
for (const codec of ["h264", "hevc", "av1"]) {
  for (const fps of [24, 30, 60]) {
    const path = resolve(directory, `${codec}-${fps}.mkv`);
    const encoder = software ? { h264: "libx264", hevc: "libx265", av1: "libsvtav1" }[codec] : `${codec === "h264" ? "h264" : codec}_nvenc`;
    if (!existsSync(path)) {
      const result = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-n",
        "-f", "lavfi", "-i", `testsrc2=size=3840x2160:rate=${fps}:duration=10`,
        "-f", "lavfi", "-i", "sine=frequency=440:duration=10",
        "-f", "lavfi", "-i", "sine=frequency=880:duration=10",
        "-map", "0:v", "-map", "1:a", "-map", "2:a", "-c:v", encoder,
        ...(software ? ["-preset", codec === "av1" ? "12" : "ultrafast"] : ["-preset", "p1"]),
        "-b:v", "40M", "-pix_fmt", codec === "hevc" ? "p010le" : "yuv420p",
        "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
        "-c:a", "aac", "-b:a", "128k", "-shortest", `${path}.partial.mkv`], { encoding: "utf8", windowsHide: true });
      if (result.status !== 0) throw new Error(`${encoder} fixture generation failed: ${result.stderr || result.error}. Use --software if NVENC is unavailable.`);
      renameSync(`${path}.partial.mkv`, path);
    }
    fixtures.push({ codec, fps, width: 3840, height: 2160, main10: codec === "hevc", path });
    process.stdout.write(`Ready: ${codec} 3840x2160 ${fps} fps\n`);
  }
}
const hdrPath = resolve(directory, "hevc-hdr-30.mkv");
if (!existsSync(hdrPath)) {
  const result = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-n",
    "-f", "lavfi", "-i", "testsrc2=size=3840x2160:rate=30:duration=10",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=10",
    "-f", "lavfi", "-i", "sine=frequency=880:duration=10",
    "-map", "0:v", "-map", "1:a", "-map", "2:a", "-c:v", software ? "libx265" : "hevc_nvenc",
    "-preset", software ? "ultrafast" : "p1", "-pix_fmt", "p010le", "-b:v", "40M",
    "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-colorspace", "bt2020nc",
    "-bsf:v", "hevc_metadata=colour_primaries=9:transfer_characteristics=16:matrix_coefficients=9",
    "-c:a", "aac", "-b:a", "128k", "-shortest", `${hdrPath}.partial.mkv`], { encoding: "utf8", windowsHide: true });
  if (result.status !== 0) throw new Error(`HDR fixture failed: ${result.stderr || result.error}`);
  renameSync(`${hdrPath}.partial.mkv`, hdrPath);
}
fixtures.push({ codec: "hevc", fps: 30, width: 3840, height: 2160, main10: true, hdr: true, path: hdrPath });
writeFileSync(resolve(directory, "manifest.json"), JSON.stringify({ generated: true, fixtures }, null, 2));
if (process.argv.includes("--sustained")) {
  for (const codec of ["h264", "hevc", "av1"]) {
    const path = resolve(directory, `${codec}-60-long.mkv`);
    if (existsSync(path)) continue;
    const result = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-n", "-stream_loop", "7",
      "-i", resolve(directory, `${codec}-60.mkv`), "-map", "0", "-c", "copy", "-t", "80", `${path}.partial.mkv`],
      { encoding: "utf8", windowsHide: true });
    if (result.status !== 0) throw new Error(`Continuous fixture failed: ${result.stderr || result.error}`);
    renameSync(`${path}.partial.mkv`, path);
    process.stdout.write(`Ready: continuous ${codec} 4K60 (80 seconds)\n`);
  }
}
