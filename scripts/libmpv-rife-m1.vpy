# Developer-only graph. The acceptance fixture is progressive, limited-range
# BT.709, 8-bit 4:2:0 with square pixels.
import os
from pathlib import Path

import vapoursynth as vs

core = vs.core
core.num_threads = 4
# Keep the conversion and model-input planes reusable at 1080p. This is a
# CPU cache limit. The mpv input buffer and output request count stay fixed.
core.max_cache_size = 512

fps_num, fps_den = map(int, user_data.split("/"))
if (fps_num, fps_den) not in [(30, 1), (30000, 1001)]:
    raise ValueError(f"Unsupported fixture frame rate: {user_data}")

if video_in.format.id != vs.YUV420P8:
    raise ValueError(f"Unsupported fixture format: {video_in.format.name}")

original = core.std.AssumeFPS(video_in, fpsnum=fps_num, fpsden=fps_den)
runtime = Path(os.environ["SEEING_STONE_RIFE_RUNTIME"])
plugin = runtime / "vs-plugins" / "vstrt.dll"
if not hasattr(core, "trt"):
    core.std.LoadPlugin(str(plugin))
if not hasattr(core, "akarin"):
    core.std.LoadPlugin(str(runtime / "vs-plugins" / "akarin.dll"))
from vsmlrt import Backend, RIFEMerge, RIFEModel

# Luma SAD detects cuts in the controlled fixture. Only the odd frame is
# replaced at a cut. Do not interpolate across the discontinuity.
following = original.std.DuplicateFrames(frames=original.num_frames - 1)[1:]
stats = core.std.PlaneStats(original, following, plane=0)
rgb = original.resize.Bicubic(format=vs.RGBH, matrix_in_s="709", range_in_s="limited")
pad_right = (-rgb.width) % 32
pad_bottom = (-rgb.height) % 32
padded = rgb.std.AddBorders(right=pad_right, bottom=pad_bottom)
right = padded.std.DuplicateFrames(frames=padded.num_frames - 1)[1:]
midpoint = padded.std.BlankClip(format=vs.GRAYH, color=0.5, keep=True)
interpolated = RIFEMerge(padded, right, midpoint, model=RIFEModel.v4_6, ensemble=False,
                         backend=Backend.TRT(fp16=True, num_streams=1, output_format=1))
odd = interpolated.std.Crop(right=pad_right, bottom=pad_bottom)
generated_yuv = odd.resize.Bicubic(
    format=vs.YUV420P8, matrix_s="709", range_s="limited", chromaloc_s="left"
).std.CopyFrameProps(original)
generated = core.std.FrameEval(generated_yuv,
    lambda n, f: original if f.props.PlaneStatsDiff >= 0.18 else generated_yuv,
    prop_src=stats, clip_src=[original, generated_yuv])
# Keep even frames pixel-identical before RTX. AssumeFPS also writes the
# rational _DurationNum/_DurationDen mpv uses to rebuild the streamed PTS.
core.std.Interleave([original, generated]).std.AssumeFPS(
    fpsnum=fps_num * 2, fpsden=fps_den
).set_output()
