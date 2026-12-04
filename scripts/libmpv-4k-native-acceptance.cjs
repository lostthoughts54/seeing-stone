"use strict";

// Full-size decode/render tests also run on a 1440p machine. This deliberately
// tests native 4K textures, and does not certify physical 4K display output.
const assert = require("node:assert/strict");
const { readFileSync, writeFileSync, mkdirSync } = require("node:fs");
const { resolve } = require("node:path");
const { app } = require("electron");
const root = resolve(__dirname, "..");
const addon = require(resolve(root, "native/libmpv-bridge/build/Release/seeing_stone_libmpv_bridge.node"));
const manifest = JSON.parse(readFileSync(resolve(root, ".runtime/4k-fixtures/manifest.json"), "utf8"));
const delay = ms => new Promise(done => setTimeout(done, ms));
const results = [];
const directory = resolve(root, "artifacts", "4k-playback");
mkdirSync(directory, { recursive: true });
const reportPath = resolve(directory, "native-result.json");
let producer;

async function nextFrame() {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const frame = producer.nextFrame();
    if (frame) return frame;
    await delay(2);
  }
  throw new Error("Native 4K frame timeout");
}

app.whenReady().then(async () => {
  writeFileSync(reportPath, JSON.stringify({ result: "running", results: [] }));
  for (const fixture of manifest.fixtures) {
    producer = new addon.LibMpvVideoProducer({ libraryPath: resolve(root, ".runtime/libmpv/libmpv-2.dll"),
      angleDirectory: resolve(root, "node_modules/electron/dist"), sourcePath: fixture.path,
      width: 3840, height: 2160, poolSize: 3, audioEnabled: true, loop: true,
      hardwareDecodingMode: "current", diagnosticLogging: true });
    const frame = await nextFrame();
    assert.equal(frame.width, 3840); assert.equal(frame.height, 2160);
    // A render-API startup redraw can precede the demuxer's video metadata.
    const paramsDeadline = Date.now() + 10000;
    let inputParams = producer.getProperty("video-params");
    const paramsReady = () => inputParams?.w === 3840 && inputParams?.h === 2160
      && typeof inputParams.gamma === "string" && (!fixture.hdr || inputParams.gamma === "pq");
    while (!paramsReady() && Date.now() < paramsDeadline) {
      await delay(5);
      inputParams = producer.getProperty("video-params");
    }
    assert.ok(paramsReady(), `Video metadata was not initialized: ${JSON.stringify(inputParams)}`);
    assert.equal(producer.getProperty("options/target-prim"), "bt.709");
    assert.equal(producer.getProperty("options/target-trc"), "srgb");
    if (fixture.hdr) assert.equal(inputParams.gamma, "pq");
    producer.setSuspended(true);
    assert.throws(() => producer.resize(2560, 1440), /RELEASED_TEXTURES/);
    assert.ok(producer.releaseFrame(frame.slot, frame.sequence));
    producer.command(["set", "pause", "yes"]);
    const deadline = Date.now() + 2000;
    while (producer.getProperty("pause") !== true && Date.now() < deadline) await delay(5);
    while (typeof producer.getProperty("time-pos") !== "number" && Date.now() < deadline) await delay(5);
    const position = producer.getProperty("time-pos");
    assert.equal(typeof position, "number");
    let sequence = frame.sequence;
    const resized = [];
    for (const [width, height] of [[2560, 1440], [1920, 1080], [3840, 2160], [2560, 1440], [3840, 2160]]) {
      await producer.resize(width, height);
      assert.equal(producer.getProperty("pause"), true);
      assert.equal(producer.getProperty("time-pos"), position);
      producer.setSuspended(false);
      const next = await nextFrame();
      assert.equal(next.width, width); assert.equal(next.height, height);
      assert.ok(next.sequence > sequence); sequence = next.sequence;
      producer.setSuspended(true);
      assert.ok(producer.releaseFrame(next.slot, next.sequence));
      resized.push({ width, height });
    }
    const tracks = producer.getProperty("track-list");
    const audio = tracks.filter(track => track.type === "audio");
    assert.equal(audio.length, 2);
    producer.command(["set", "aid", String(audio[1].id)]);
    const audioDeadline = Date.now() + 2000;
    while (producer.getProperty("aid") !== audio[1].id && Date.now() < audioDeadline) await delay(5);
    assert.equal(producer.getProperty("aid"), audio[1].id);
    const result = { ...fixture, activeDecoder: producer.getProperty("hwdec-current"),
      videoParams: producer.getProperty("video-params"), output: producer.getStats(), resized, physical4kCertified: false };
    results.push(result);
    producer.command(["stop"]); producer.destroy(); producer = null;
    process.stdout.write(`Passed native 4K render/resize: ${fixture.codec} ${fixture.fps} fps${fixture.hdr ? " HDR to SDR" : ""}\n`);
  }
  assert.equal(addon.quarantinedVideoStateCount(), 0, "Native resizing quarantined or leaked a texture pool.");
  writeFileSync(reportPath, JSON.stringify({ result: "passed", results }, null, 2));
  app.quit();
}).catch(error => {
  process.stderr.write(`${error.stack}\n`);
  writeFileSync(reportPath, JSON.stringify({ result: "failed", message: error.message, results }, null, 2));
  try { producer?.command(["stop"]); producer?.destroy(); } finally { app.exit(1); }
});
setTimeout(() => { producer?.destroy(); app.exit(1); }, 120000).unref();
