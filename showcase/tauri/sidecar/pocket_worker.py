"""Long-lived Pocket TTS worker for Jarvis.

Loads the model and a cloned voice once, then answers one JSON request per line on stdin. Keeping this process
alive is the point: loading the model costs ~10-15 s, but a sentence then takes about a second.

Protocol
  stdin   {"id": <n>, "text": "..."}
  stdout  {"ready": true, "rate": <hz>}              once, after the model and voice are loaded
          {"id": <n>, "pcm": "<base64 int16>", "rate": <hz>}
          {"id": <n>, "error": "..."}

Only the JSON lines matter; anything else the libraries print is ignored by the reader. Errors are reported per
request so one bad sentence never takes the model down.
"""
import base64
import json
import sys

import numpy as np
from pocket_tts import TTSModel


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"error": "no voice file given"}), flush=True)
        return 2

    voice_path = sys.argv[1]
    model = TTSModel.load_model()
    state = model.get_state_for_audio_prompt(voice_path)
    rate = int(model.sample_rate)
    print(json.dumps({"ready": True, "rate": rate}), flush=True)

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            continue
        rid = req.get("id")
        text = (req.get("text") or "").strip()
        if not text:
            print(json.dumps({"id": rid, "pcm": "", "rate": rate}), flush=True)
            continue
        try:
            audio = model.generate_audio(state, text)
            pcm = (audio.clamp(-1.0, 1.0).numpy() * 32767.0).astype(np.int16).tobytes()
            print(json.dumps({"id": rid, "pcm": base64.b64encode(pcm).decode("ascii"), "rate": rate}), flush=True)
        except Exception as e:  # a bad sentence must not kill the warm model
            print(json.dumps({"id": rid, "error": str(e)[:200]}), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
