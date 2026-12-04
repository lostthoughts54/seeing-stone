"use strict";

// Run GPU acceptance sequentially so encoding or another test cannot distort
// the sustained frame-delivery measurements. Uses an isolated profile per case.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdirSync, writeFileSync } = require("node:fs");
const { resolve } = require("node:path");
const root = resolve(__dirname, "..");
const smokeOnly = process.argv.includes("--smoke-only");
const codecArgument = process.argv.find(argument => argument.startsWith("--codec="));
const codecs = codecArgument ? [codecArgument.split("=")[1]] : ["h264", "hevc", "av1"];
assert.ok(codecs.every(codec => ["h264", "hevc", "av1"].includes(codec)));
const forwarded = process.argv.filter(argument => argument.startsWith("--resources=") || argument === "--require-4k-display");
const directory = resolve(root, "artifacts", "4k-playback");
mkdirSync(directory, { recursive: true });
const results = [];
const expectedCases = codecs.length * 6;
for (const codec of codecs) {
  for (const fps of [24, 30, 60]) {
    for (const streaming of [false, true]) {
      const performance = !smokeOnly && fps === 60 && !streaming;
      const fixture = `.runtime/4k-fixtures/${codec}-${fps}${performance ? "-long" : ""}.mkv`;
      const args = [resolve(root, "scripts/libmpv-integrated-transport-smoke.cjs"), `--fixture=${fixture}`,
        "--resize-output", ...(performance ? ["--performance-seconds=60"] : []),
        ...(streaming ? ["--http-source", "--http-subtitle"] : []), ...forwarded];
      const run = spawnSync(require("electron"), args, { cwd: root, encoding: "utf8", windowsHide: true, timeout: performance ? 130000 : 65000, maxBuffer: 4 * 1024 * 1024 });
      const reportLine = (run.stdout || "").split(/\r?\n/).findLast(line => line.startsWith('{"result":'));
      const report = reportLine ? JSON.parse(reportLine) : { result: "failed", message: run.stderr || run.error?.message || "Electron exited without an acceptance report",
        exitCode: run.status, signal: run.signal };
      if (run.status !== 0) Object.assign(report, { result: "failed", exitCode: run.status, signal: run.signal });
      results.push({ codec, fps, streaming, ...report });
      const complete = results.length === expectedCases;
      writeFileSync(resolve(directory, "presentation-result.json"), JSON.stringify({
        result: results.some(result => result.result !== "passed") ? "failed" : complete ? "passed" : "running",
        completedCases: results.length, expectedCases,
        smokeOnly, physical4kCertified: complete && !smokeOnly && results.some(result => result.performance?.physical4kDisplay)
          && results.every(result => result.result === "passed"), results,
      }, null, 2));
      process.stdout.write(`${codec} ${fps} fps ${streaming ? "HTTP + subtitles" : "local"}: ${report.result}\n`);
      if (run.status !== 0 || report.result !== "passed") {
        process.stderr.write(`${run.stderr || ""}\n${JSON.stringify(report)}\n`);
        process.exit(1);
      }
    }
  }
}
