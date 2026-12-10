# /// script
# requires-python = ">=3.10,<3.14"
# dependencies = ["faster-whisper==1.2.1", "av==15.1.0"]
# ///
"""Transcribes a podcast episode for Feed (src/transcriber.ts) with Whisper,
on the CPU, through faster-whisper. Run by uv, which brings Python and the
packages above on its first run; faster-whisper downloads the model (about
1.6 GB for large-v3-turbo) from Hugging Face on its first use of it.

  uv run --script whisper/transcribe.py [--model M] [--threads N] AUDIO

Writes {"language": "en", "duration": 1234.5, "segments": [[start, text]]}
to stdout, and "progress SECONDS DURATION" lines to stderr as it goes.
"""

import argparse
import json
import sys

from faster_whisper import WhisperModel


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("audio")
    parser.add_argument("--model", default="large-v3-turbo")
    parser.add_argument("--threads", type=int, default=8)
    args = parser.parse_args()

    model = WhisperModel(args.model, device="cpu", compute_type="int8", cpu_threads=args.threads)
    # vad_filter skips silence and music without speech, where Whisper
    # otherwise makes up words.
    segments, info = model.transcribe(args.audio, vad_filter=True)
    found = []
    for segment in segments:
        text = segment.text.strip()
        if text:
            found.append([round(segment.start, 2), text])
        print(f"progress {segment.end:.0f} {info.duration:.0f}", file=sys.stderr, flush=True)
    json.dump({"language": info.language, "duration": info.duration, "segments": found}, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main()
