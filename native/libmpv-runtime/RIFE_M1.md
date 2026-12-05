# Seeing Stone RIFE and RTX milestone 1

**Result on November 3, 2026.** RIFE and RTX upscaling processed the same frames through the Seeing Stone presenter at all three requested output sizes. The 1080p-input cases failed the sustained real-time gate.

The developer harness uses Seeing Stone’s `LibMpvHost`, `ElectronLibMpvBridge`, native ANGLE/D3D11 producer, preload and shared-texture presenter. It sets the video filters on its own player instance and uses an isolated Electron profile. The render pool contains three textures. The VapourSynth filter is configured with four buffered frames and two concurrent output requests.

## Interoperability and bottleneck

On the GeForce RTX 4060 Ti with 8,188 MiB of VRAM and NVIDIA driver 616.56, mpv logged its automatic NV12 upload to D3D11 followed by `NVIDIA RTX Super Resolution enabled`. The filter output measured 1920×1080, 2560×1440 and 3840×2160 respectively. ANGLE imported and rendered those surfaces through the regular shared-texture presenter. The physical monitor was 2560×1440.

At 720p30→1080p60, the presenter captured frames at 2.4000, 2.4167 and 2.4333 seconds. The intermediate image had a different SHA-256 from both neighbors. On a crop compared with the matching 60 fps reference, the intermediate scored 0.899 SSIM versus 0.891 and 0.889 for the neighbors. The RTX VSR indicator appears in the image. [Original A](../../artifacts/rife-m1/run-4aKzzB/frame-0.png), [RIFE midpoint](../../artifacts/rife-m1/run-4aKzzB/frame-1.png), [original B](../../artifacts/rife-m1/run-4aKzzB/frame-2.png)

The stepped frames at 6.0000 and 6.0167 seconds had identical video-crop pixel hashes immediately before the cut. The image changed at the next original timestamp, 6.0333 seconds. [Scene-cut run](../../artifacts/rife-m1/run-oVPTnZ/result.json)

TensorRT engine-only tests averaged 4.22 ms GPU compute per 720p inference and 10.49 ms per 1080p inference, excluding transfers. The optimized VapourSynth graph reached 118.52 and 50.98 output fps respectively on a synthetic in-memory clip. Increasing the CPU cache from 128 to 512 MiB raised the 1080p graph from 24.05 to 49.39 fps in the cache-only comparison. CUDA graph scheduling produced 49.89 fps with the same cache. The simpler midpoint graph retained the 512 MiB cache and a single inference stream.

With the monitor probe removed, the optimized 20-second 720p→1080p run delivered 60.03 fps through the presenter. At 1080p input, it delivered 7.46 fps at 1440p and 7.44 fps at 4K. The 1080p RIFE-only playback control delivered 7.85 fps, so the throughput loss was already present before upscaling. The evidence isolates the problem to the streamed interpolation path and its interaction with playback. The engine-only benchmark leaves the conversion, transfer and scheduling costs outside its timing. [720p control](../../artifacts/rife-m1/run-pR6Y2W/result.json), [1440p control](../../artifacts/rife-m1/run-OuiWNO/result.json), [4K control](../../artifacts/rife-m1/run-RwZISf/result.json), [RIFE-only control](../../artifacts/rife-m1/run-MtcVdc/result.json)

## Sustained playback

Each run sampled at least 600 seconds after a three-second warm-up. The decoder was D3D11VA copy-back and audio used WASAPI. The filter produced the expected nominal cadence throughout, while the delivered cadence depended on how quickly the pipeline processed frames.

| Case | Presenter fps | Observed monitor changes/s | mpv + native drops | Peak absolute A/V error | Peak VRAM | Final-minute VRAM |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 720p30 → 1080p60 | 60.00 | 52.88 | 2 | 0.065 ms | 3,194 MiB | 3,159–3,180 MiB |
| 1080p30 → 1440p60 | 8.61 | 8.37 | 21,412 | 114.62 s | 3,903 MiB | 3,662–3,694 MiB |
| 1080p29.97 → 4K59.94 render | 8.63 | — | 21,243 | 115.13 s | 4,013 MiB | 3,879–3,943 MiB |

At 1080p output, the media timeline advanced 600.15 seconds in 600.12 wall-clock seconds. The foreground monitor probe observed 52.88 changes/s and captured only 48.50 and 50.83 changes/s during the native-60 calibration runs. The renderer maintained 60 fps in those calibrations. The 720p-input case passed presenter delivery, mpv A/V sync and sampled latency. Physical 60 fps presentation remains unverified. PresentMon returned access denied when starting its trace.

At 1440p, the timeline advanced 442.93 seconds in 600.23 seconds. mpv reported 3,440 queued video packets totaling 157.3 MB with zero queued audio packets. Audio became unavailable for 617 of 2,378 A/V samples. At 4K, the timeline advanced 440.84 seconds in 600.22 seconds and audio became unavailable for 619 samples. The 4K render measured 7.44 fps during its initial 178.64-second foreground phase. The window later lost focus, and the test monitor displays up to 2560×1440.

[Sustained summary](../../artifacts/rife-m1/sustained-summary.json), [1080p raw run](../../artifacts/rife-m1/run-oVPTnZ/result.json), [1440p raw run](../../artifacts/rife-m1/run-QdYMjY/result.json), [4K raw run](../../artifacts/rife-m1/run-13Umwz/result.json)

## Added latency

The baseline is ordinary playback with the same copy-back decoder, source, output texture size and measurement method. Subtract the baseline sample at each matching original video PTS. The 1440p and 4K render cases fell progressively behind the sender.

| Case | Matched PTS samples | Median added | P95 added | Max sampled added |
| --- | ---: | ---: | ---: | ---: |
| 720p30 → 1080p60 | 654 | 242 ms | 250 ms | 266 ms |
| 1080p30 → 1440p60 | 167 | 5.15 s | 7.65 s | 7.98 s |
| 1080p29.97 → 4K59.94 render | 171 | 5.17 s | 7.77 s | 8.07 s |

[Paired latency data and raw run IDs](../../artifacts/rife-m1/paired-latency.json)

## Foreground retest on November 3–4, 2026

Both 1080p-input cases repeated the ten-minute protocol with the same fixtures, decoder and filter settings. Every sustained sample recorded the test window in focus. RTX confirmation and the expected filtered output dimensions were present in both runs. The two failures reproduced at lower device-wide VRAM use.

| Case | Presenter fps, original → retest | Peak A/V error | Peak VRAM, original → retest | Median added latency | Max sampled added latency |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1080p30 → 1440p60 | 8.61 → 8.62 | 114.61 s | 3,903 → 3,087 MiB | 4.71 s | 7.57 s |
| 1080p29.97 → 4K59.94 render | 8.63 → 8.63 | 115.06 s | 4,013 → 3,463 MiB | 4.88 s | 7.66 s |

The retested latency comparisons each matched 174 original source timestamps against a new ordinary-playback baseline. Added delay rose from about two seconds at the first matched timestamp to over seven seconds at the last. The 4K case rendered at 3840×2160 through the presenter on the same 2560×1440 display.

[Foreground retest summary](../../artifacts/rife-m1/foreground-retest-summary.json), [paired latency data](../../artifacts/rife-m1/foreground-retest-latency.json), [1440p raw retest](../../artifacts/rife-m1/run-I7l9Yg/result.json), [4K raw retest](../../artifacts/rife-m1/run-Iafla1/result.json)

## Reproduce

Build and stage the ordinary controlled libmpv runtime, native bridge and Electron app first. The development build reads the stock Meson configuration and FFmpeg prefix, and writes its DLL under `.runtime/rife-m1/libmpv`. Use a Windows x64 Visual Studio developer prompt for the monitor probe. FFmpeg and FFprobe are needed to generate fixtures.

```powershell
pwsh -NoProfile -File scripts/stage-libmpv-rife-m1.ps1 -AllowDownload
pwsh -NoProfile -File scripts/build-libmpv-rife-m1.ps1
node scripts/generate-libmpv-rife-fixtures.cjs
.runtime/rife-m1/libmpv/python.exe scripts/libmpv-rife-prewarm.py 1280 720
.runtime/rife-m1/libmpv/python.exe scripts/libmpv-rife-prewarm.py 1920 1080
cl /nologo /EHsc /std:c++20 /O2 /MT /Fo.runtime\rife-m1\monitor-capture.obj /Fe.runtime\rife-m1\monitor-capture.exe scripts\libmpv-rife-monitor-capture.cc d3d11.lib windowsapp.lib user32.lib
```

Use a foreground display and run GPU cases sequentially. The `--output=2160` case deliberately allocates a 3840×2160 native output on smaller monitors for render testing. `--images` captures consecutive stepped frames through the presenter. `--image-at=6` starts the 30 fps fixture’s image sequence just before the hard cut.

```powershell
$electron = 'node_modules/electron/dist/electron.exe'
foreach ($size in 1080, 1440, 2160) {
  Start-Process $electron -Wait -ArgumentList @(
    'scripts/libmpv-rife-acceptance.cjs', "--output=$size", '--decoder=auto-copy', '--seconds=600', '--images')
}
Start-Process $electron -Wait -ArgumentList @(
  'scripts/libmpv-rife-acceptance.cjs', '--output=1080', '--decoder=auto-copy', '--latency', '--baseline', '--ordinary')
Start-Process $electron -Wait -ArgumentList @(
  'scripts/libmpv-rife-acceptance.cjs', '--output=1080', '--decoder=auto-copy', '--latency')
node scripts/summarize-libmpv-rife-m1.cjs artifacts/rife-m1/run-EXAMPLE
```

The dependency lock pins libmpv 0.41.0, FFmpeg 8.1.2, VapourSynth R73, private Python 3.12.10, vs-mlrt v15.16, TensorRT 10.16.0, Akarin v0.95 and the RIFE v4.6 ONNX weights. The graph uses FP16 and one inference stream, with the ensemble disabled. It uses 32-pixel model padding, a 512 MiB CPU frame cache, exact rational output durations and a luma scene-cut check. Original YUV frames pass through on the even timestamps and repeat on the odd timestamp at a detected cut. [vs-mlrt v15.16 release](https://github.com/AmusementClub/vs-mlrt/releases/tag/v15.16), [Akarin v0.95 release](https://github.com/AkarinVS/vapoursynth-plugin/releases/tag/v0.95)

## Measurement

- The filter chain, RTX driver message and `video-out-params` establish the active processing stages and video dimensions. Native texture dimensions, renderer acknowledgements and mpv’s frame-drop count are separate measurements.
- The monitor probe counts changes in a video crop captured with Windows Graphics Capture. The calibration footage has a native 60 fps source. The capture count can undercount display updates, so use it as an observed rate. PresentMon is optional and needs permission to start a Windows graphics trace. [Windows Graphics Capture](https://learn.microsoft.com/windows/uwp/audio-video-camera/screen-capture), [PresentMon console](https://github.com/GameTechDev/PresentMon/blob/main/README-ConsoleApplication.md)
- mpv `avsync` is sampled every 250 ms. A sustained violation means over 80 ms in absolute value for at least one second. The values describe the player’s audio clock.
- The latency source paces MPEG-TS video packets over loopback at their source PTS. Each sample measures from the packet write to a renderer acknowledgement, using the mpv media timestamp sampled at that acknowledgement. Compare original timestamps across runs with matching decode mode. These measurements include buffering and transport through the presenter and end before monitor scanout.
- `nvidia-smi` measures total GPU memory use under WDDM. The device-wide measurement includes other applications.

## Checks

The VapourSynth-enabled build completed, and the 36 existing bridge, RTX and output-size tests passed. FFprobe confirmed that the sustained H.264 fixtures have exact 30/1 or 30000/1001 video cadence with AAC audio. The developer scripts passed syntax checks.
