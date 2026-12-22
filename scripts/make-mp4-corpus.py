#!/usr/bin/env python3
"""The MP4/AVC corpus: ffmpeg-generated MP4s at several profiles
(baseline/main/high, CAVLC and the default CABAC), classic and
fragmented, with the elementary-stream oracle (ffmpeg's annex-B h264
dump of the same file) — the container's sample extraction must match
it NAL for NAL, byte-exact, minus the SPS/PPS the mp4toannexb filter
inserts from avcC.

ffmpeg and the lavfi testsrc2 source are required — a missing tool
fails loudly. Files land in .corpus/mp4-corpus/ (gitignored).
"""
import os
import subprocess
import sys

OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", ".corpus", "mp4-corpus")
os.makedirs(OUT, exist_ok=True)

SRC = "testsrc2=size=96x64:rate=1"


def make(name: str, args: list, src: str | None = None) -> None:
    path = f"{OUT}/{name}.mp4"
    src = src or SRC
    cmd = ["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", src, "-t", "4"] + args + [path]
    subprocess.run(cmd, check=True)
    # The picture-kind oracle: ffprobe's per-frame pict_type with its
    # presentation time, PLUS the decode-order packet list — the
    # sample table (stts, our timeStart) is in DECODE order, the
    # decoder's frame list is in PRESENTATION order; the pts joins
    # them. The slice labels (I/P/B) must match it picture for
    # picture.
    frames = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0",
         "-show_entries", "frame=pict_type,pts_time", "-of", "csv=p=0", path],
        check=True, capture_output=True, text=True).stdout
    with open(f"{OUT}/{name}.types", "w") as f:
        f.write(frames)
    packets = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0",
         "-show_entries", "packet=pts_time", "-of", "csv=p=0", path],
        check=True, capture_output=True, text=True).stdout
    with open(f"{OUT}/{name}.pkt-order", "w") as f:
        f.write(packets)
    # The elementary-stream oracle.
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-i", path, "-c", "copy",
         "-bsf:v", "h264_mp4toannexb", "-f", "h264", f"{OUT}/{name}.h264"],
        check=True,
    )
    # The reconstruction oracle: every frame as raw yuv420p, twice —
    # once with the deblocking filter skipped (the PRE-filter
    # reconstruction the MB-layer math must match first) and once
    # fully decoded (the post-filter target for the deblocking stage).
    for suffix, extra in [("yuv", []), ("nofilter-yuv", ["-skip_loop_filter", "all"])]:
        subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error"] + extra + ["-i", path,
             "-f", "rawvideo", "-pix_fmt", "yuv420p", f"{OUT}/{name}.{suffix}"],
            check=True,
        )


def main():
    # Constrained Baseline, CAVLC (the first decode target).
    make("baseline-cavlc", ["-c:v", "libx264", "-profile:v", "baseline", "-pix_fmt", "yuv420p", "-qp", "20"])
    # Main, CAVLC.
    make("main-cavlc", ["-c:v", "libx264", "-profile:v", "main", "-x264-params", "cabac=0", "-pix_fmt", "yuv420p", "-crf", "22"])
    # Main, CAVLC, TEMPORAL direct B frames (the direct derivation's
    # other flavor — the CAVLC inter walk's mirror of high-cabac-bt).
    make("main-cavlc-bt", ["-c:v", "libx264", "-profile:v", "main",
                           "-pix_fmt", "yuv420p", "-crf", "22", "-bf", "3",
                           "-x264-params", "cabac=0:direct=temporal"])
    # High with the 8x8 transform, CAVLC.
    make("high-cavlc", ["-c:v", "libx264", "-profile:v", "high", "-x264-params", "cabac=0", "-pix_fmt", "yuv420p", "-crf", "22"])
    # High with CABAC (the real-world default — the later CABAC stage).
    make("high-cabac", ["-c:v", "libx264", "-profile:v", "high", "-pix_fmt", "yuv420p", "-crf", "22"])
    # High, CABAC, P frames only (no B): the inter-prediction epic's
    # fixture — every sample after the IDR is a P slice, decode order
    # equals display order, and the .yuv oracle is valid frame for
    # frame (the -skip_loop_filter variant is NOT for P frames: it
    # also un-deblocks the references they predict from).
    make("high-cabac-p", ["-c:v", "libx264", "-profile:v", "high", "-pix_fmt", "yuv420p",
                          "-crf", "22", "-bf", "0", "-g", "250"])
    # High, CABAC, B frames with TEMPORAL direct (direct_spatial_mv_pred_flag 0)
    # — the temporal-direct epic's fixture: the B frames derive their
    # motion from the colocated picture scaled by the POC distance.
    make("high-cabac-bt", ["-c:v", "libx264", "-profile:v", "high", "-pix_fmt", "yuv420p",
                            "-crf", "24", "-bf", "3", "-x264-params", "direct=temporal"])
    # High, CABAC, MANY frames (a far click mid-video depends on a
    # real reference ancestry — the chunked lazy-open's fixture).
    make("high-cabac-long", ["-c:v", "libx264", "-profile:v", "high", "-pix_fmt", "yuv420p",
                              "-crf", "24"],
         src="testsrc2=size=96x64:rate=15")
    # High, CABAC, B frames, MANY frames — the far NON-REFERENCE B
    # frame's fixture: a non-ref target (nal_ref_idc 0) with a large
    # uncached closure (the target must never be a member of its own
    # reference closure — a real bug: the first click threw "produced
    # no reference picture", the second worked because the failed
    # attempt had cached every dependency).
    make("high-cabac-bt-long", ["-c:v", "libx264", "-profile:v", "high", "-pix_fmt", "yuv420p",
                                  "-crf", "24", "-bf", "3"],
         src="testsrc2=size=96x64:rate=15")
    # Fragmented (moof/trun), classic sample tables absent.
    make("fragmented", ["-c:v", "libx264", "-profile:v", "baseline", "-pix_fmt", "yuv420p", "-qp", "24",
                        "-movflags", "frag_keyframe+empty_moov+default_base_moof"])
    # Two sync samples (more I-frames to open).
    make("multi-keyframe", ["-c:v", "libx264", "-profile:v", "baseline", "-pix_fmt", "yuv420p", "-qp", "26",
                            "-g", "2", "-keyint_min", "2"])
    # An audio track alongside (parsed, listed, not decoded). The
    # explicit -t matters: this fixture has a SECOND input, which
    # makes the shared -t 4 (placed before it) bind to the audio
    # input instead of the output on newer ffmpeg builds — the video
    # then runs uncapped and the sample count drifts.
    make("with-audio", ["-f", "lavfi", "-i", "sine=frequency=440:duration=4",
                        "-c:v", "libx264", "-profile:v", "baseline", "-pix_fmt", "yuv420p", "-qp", "20",
                        "-c:a", "aac", "-shortest", "-t", "4"])
    print("mp4 corpus done")


if __name__ == "__main__":
    main()
