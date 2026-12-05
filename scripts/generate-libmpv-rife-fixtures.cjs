"use strict";

const { spawnSync } = require("node:child_process");
const { mkdirSync, writeFileSync } = require("node:fs");
const { resolve } = require("node:path");

const root = resolve(__dirname, "../.runtime/rife-m1/fixtures");
const sourceSeconds = 12;
const playbackSeconds = 630;
mkdirSync(root, { recursive: true });

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(result.error?.message ?? result.stderr ?? command);
  return result.stdout;
}

const fixtures = [];
for (const { width, height, fpsNum, fpsDen } of [
  { width: 1280, height: 720, fpsNum: 30, fpsDen: 1 },
  { width: 1920, height: 1080, fpsNum: 30, fpsDen: 1 },
  { width: 1920, height: 1080, fpsNum: 30000, fpsDen: 1001 },
]) {
  const stem = resolve(root, `${height}p-${fpsNum}-${fpsDen}`);
  const reference = `${stem}-reference.mkv`;
  const sample = `${stem}-short.mp4`;
  const sustained = `${stem}.mp4`;
  const paced = `${stem}.ts`;
  const frames = sourceSeconds * (fpsDen === 1 ? fpsNum : 30);
  const sampleDuration = frames * fpsDen / fpsNum;
  const source = `testsrc2=s=${width}x${height}:r=${2 * fpsNum}/${fpsDen}:d=${sampleDuration}`;
  const graph = [
    "[0:v]negate=enable='gte(t,6.006)'",
    "drawgrid=width=72:height=72:thickness=1:color=white@0.7",
    "drawbox=x=32:y=24:w=160:h=60:t=fill:color=white:enable='lt(mod(t,2),0.033)'",
  ].join(",");
  const color = ["-pix_fmt", "yuv420p", "-color_range", "tv", "-colorspace", "bt709",
    "-color_primaries", "bt709", "-color_trc", "bt709", "-chroma_sample_location", "left"];
  const ffmpeg = args => run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args]);
  ffmpeg(["-f", "lavfi", "-i", source, "-vf", graph, "-an", "-frames:v", String(2 * frames),
    ...color, "-c:v", "libx264", "-threads", "4", "-preset", "ultrafast", "-crf", "12", reference]);
  ffmpeg(["-i", reference, "-vf", `select=not(mod(n\\,2)),setpts=N*${fpsDen}/(${fpsNum}*TB)`,
    "-r", `${fpsNum}/${fpsDen}`, "-frames:v", String(frames), "-an", ...color,
    "-c:v", "libx264", "-threads", "4", "-preset", "veryfast", "-crf", "17", "-bf", "0",
    "-g", "30", "-sc_threshold", "0", "-video_track_timescale", String(fpsNum), "-movflags", "+faststart", sample]);
  const audio = `aevalsrc='0.045*sin(2*PI*880*t)*lt(mod(mod(t,${sampleDuration}),2),0.033)':s=48000`;
  const av = ["-stream_loop", "-1", "-i", sample, "-f", "lavfi", "-i", audio,
    "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac"];
  ffmpeg([...av, "-t", String(playbackSeconds), "-video_track_timescale", String(fpsNum), "-movflags", "+faststart", sustained]);
  ffmpeg([...av, "-t", String(3 * sampleDuration), "-muxdelay", "0", "-f", "mpegts", paced]);
  const probe = JSON.parse(run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_packets",
    "-show_format", "-show_entries", "packet=pts_time,pos:format=start_time", "-of", "json", paced]));
  const packets = probe.packets.map(packet => ({ position: Number(packet.pos), pts: Number(packet.pts_time) }));
  if (packets.some((packet, i) => !Number.isFinite(packet.pts) || !Number.isInteger(packet.position)
    || (i > 0 && (packet.position <= packets[i - 1].position ||
      Math.abs(packet.pts - packets[i - 1].pts - fpsDen / fpsNum) > 0.00002)))) {
    throw new Error(`Paced fixture packet positions or CFR timestamps are invalid: ${paced}`);
  }
  fixtures.push({ width, height, fpsNum, fpsDen, reference, sample, sustained, paced,
    streamStart: Number(probe.format.start_time), packets });
}
writeFileSync(resolve(root, "manifest.json"), JSON.stringify({ fixtures }, null, 2));
