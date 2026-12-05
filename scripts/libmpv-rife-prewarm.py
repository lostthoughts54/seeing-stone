"""Build an engine and exercise one inferred frame outside Electron."""
import os
from pathlib import Path
import runpy
import sys
import time

import vapoursynth as vs

width, height = map(int, sys.argv[1:3])
benchmark = "--benchmark" in sys.argv[3:]
root = Path(__file__).resolve().parent.parent
runtime = root / ".runtime" / "rife-m1" / "libmpv"
os.environ["SEEING_STONE_RIFE_RUNTIME"] = str(runtime)
os.environ["PATH"] = os.pathsep.join((str(runtime / "vs-plugins" / "vsmlrt-cuda"), os.environ["PATH"]))
clip = vs.core.std.BlankClip(width=width, height=height, format=vs.YUV420P8,
                            length=180 if benchmark else 8, fpsnum=30, fpsden=1)
graph = os.environ.get("SEEING_STONE_RIFE_TEST_GRAPH", root / "scripts" / "libmpv-rife-m1.vpy")
runpy.run_path(str(graph),
               init_globals={"video_in": clip, "user_data": "30/1"})
out = vs.get_output().clip
print(out.get_frame(1).props, flush=True)
if benchmark:
    started = time.perf_counter()
    for frame in out[2:].frames(prefetch=2, backlog=2, close=True):
        pass
    seconds = time.perf_counter() - started
    print(f"{(out.num_frames - 2) / seconds:.2f} filtered fps in {seconds:.3f} seconds", flush=True)
