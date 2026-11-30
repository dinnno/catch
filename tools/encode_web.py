"""Encode source mp4s for the page: H.264 yuv420p, no audio, +faststart, width <= 1280, CRF 26,
keyframe every 15 frames (short GOP keeps the seeks that sync hand on/off pairs and panels fast).

    python tools/encode_web.py SRC.mp4 [SRC.mp4 ...] [--name-prefix epic_] [--crf 26] [--width 1280] [--gop 15]
    python tools/encode_web.py SRC.mp4 --out NAME.mp4

Each SRC is written to static/videos/<prefix><basename>; frame count and fps are kept, so
hand on/off pairs and panels of one clip stay frame-aligned. Sources stay where they are.
ffmpeg is taken from $FFMPEG, else from PATH. Run tools/sync_manifest.py afterwards.
"""
import argparse
import os
import shutil
import subprocess
from pathlib import Path

VIDEOS = Path(__file__).resolve().parent.parent / "static" / "videos"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("src", nargs="+", type=Path)
    ap.add_argument("--name-prefix", default="")
    ap.add_argument("--crf", type=int, default=26)
    ap.add_argument("--width", type=int, default=1280)
    ap.add_argument("--gop", type=int, default=15)
    ap.add_argument("--out", help="output file name in static/videos/ (one SRC only)")
    args = ap.parse_args()
    exe = os.environ.get("FFMPEG") or shutil.which("ffmpeg")
    if not exe:
        raise FileNotFoundError("ffmpeg not found: set FFMPEG=/path/to/ffmpeg")
    if args.out and len(args.src) != 1:
        raise ValueError("--out takes exactly one SRC")
    for src in args.src:
        out = VIDEOS / (args.out or args.name_prefix + src.name)
        if out.resolve() == src.resolve():
            raise ValueError(f"{src}: source and output are the same file")
        subprocess.run([exe, "-loglevel", "error", "-y", "-i", str(src), "-an", "-c:v", "libx264",
                        "-preset", "slow", "-crf", str(args.crf), "-g", str(args.gop), "-pix_fmt", "yuv420p",
                        "-vf", f"scale='min({args.width},iw)':-2", "-movflags", "+faststart", str(out)], check=True)
        print(f"{out.name} {src.stat().st_size // 1024}K -> {out.stat().st_size // 1024}K")


if __name__ == "__main__":
    main()
