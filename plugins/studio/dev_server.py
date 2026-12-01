"""Runs the Studio page against a mock host, to work on the UI without a GPU or WanGP's dependencies:

    python plugins/studio/dev_server.py     ->  http://127.0.0.1:7870/

Model names come from WanGP's defaults/*.json; capabilities, availability and outputs are faked."""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from plugins.studio.api import create_app  # noqa: E402

IMAGE = ("flux", "qwen", "z_image", "krea", "image", "ideogram", "hidream", "fibo", "pony", "sdxl")
AUDIO = ("ace_step", "audio", "tts", "chatterbox", "heartmula", "yue", "kugel", "fish_", "dramabox")
RESOLUTIONS = ["1920x1088", "1280x720", "832x480", "1088x1920", "720x1280", "480x832", "1024x1024", "768x768", "1280x960", "960x1280"]


class MockJob:
    def __init__(self, settings, callbacks, out_dir):
        self.settings, self.callbacks, self.out_dir = settings, callbacks, out_dir
        self._cancel = threading.Event()

    def cancel(self):
        self._cancel.set()

    def result(self):
        from PIL import Image, ImageDraw
        callbacks, steps = self.callbacks, 12
        callbacks.on_status("Downloading model files 2.1 / 9.8 GB")
        time.sleep(1.5)
        width, height = (int(v) for v in str(self.settings.get("resolution", "1280x720")).split("x"))
        for step in range(1, steps + 1):
            if self._cancel.wait(0.5):
                return SimpleNamespace(success=False, generated_files=[], errors=[SimpleNamespace(message="Generation was cancelled")], cancelled=True)
            callbacks.on_progress(SimpleNamespace(progress=int(100 * step / steps), status=f"Denoising {step}/{steps}", current_step=step, total_steps=steps))
            preview = Image.new("RGB", (width // 4, height // 4), (20 + step * 12, 30, 90 - step * 5))
            callbacks.on_preview(SimpleNamespace(image=preview))
        stem = self.out_dir / f"mock_{int(time.time() * 1000)}"
        hue = abs(hash(self.settings.get("prompt", ""))) % 255
        if self.settings.get("_mode") == "image":
            image = Image.new("RGB", (width, height), (hue, 60, 255 - hue))
            ImageDraw.Draw(image).text((40, 40), self.settings.get("prompt", "")[:80], fill="white")
            image.save(f"{stem}.png")
            return SimpleNamespace(success=True, generated_files=[f"{stem}.png"], errors=[], cancelled=False)
        source = f"testsrc2=size={width}x{height}:rate=24:duration=3" if self.settings.get("_mode") == "video" else "sine=frequency=330:duration=4"
        path = f"{stem}.mp4" if self.settings.get("_mode") == "video" else f"{stem}.wav"
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", source, *(["-pix_fmt", "yuv420p"] if path.endswith(".mp4") else []), path], check=True)
        return SimpleNamespace(success=True, generated_files=[path], errors=[], cancelled=False)


class MockHost:
    def __init__(self):
        self.out_dir = Path(tempfile.mkdtemp(prefix="studio_mock_"))
        self.records = {}
        for path in sorted((ROOT / "defaults").glob("*.json")):
            definition = json.loads(path.read_text(encoding="utf-8"))
            model = definition.get("model", {})
            if model.get("visible") is False:
                continue
            key = f"{path.stem} {model.get('architecture', '')}".lower()
            output = "audio" if any(word in key for word in AUDIO) else "image" if any(word in key for word in IMAGE) else "video"
            start = output == "video" and any(word in key for word in ("i2v", "ltx", "flf", "avatar", "talk", "h3_f"))
            reference = any(word in key for word in ("edit", "kontext", "vace", "phantom", "h3_r", "klein", "qwen", "uso", "umo"))
            single = reference and any(word in key for word in ("kontext", "avatar"))
            audio_in = any(word in key for word in ("talk", "avatar", "ltx", "chatterbox", "index_tts"))
            needs_ref = output == "image" and "edit" in key
            family = str(model.get("architecture") or path.stem).split("_")[0]
            self.records[path.stem] = {
                "model_type": path.stem, "name": model.get("name", path.stem), "family": family, "family_label": family.upper(), "main_output": [output], "outputs": [output],
                "inputs": ["text", *(["image"] if start or reference else []), *(["audio"] if audio_in else [])],
                "media_inputs": {"image": {"start": start, "end": start and ("flf" in key or "ltx" in key), "reference": reference, "single_reference": single, "multiple_references": reference and not single},
                                 "video": {"continue": "ltx" in key}, "audio": {"prompt": audio_in}},
                "capabilities": {"text_to_image": output == "image" and not needs_ref},
                "finetune": False, "size": None, "specialities": [{"name": "lip sync"}] if any(word in key for word in ("talk", "avatar")) else [], "accelerated": "native" if "distill" in key or "turbo" in key or "lightning" in key else "none",
                "description": model.get("description", ""), "availability": {"status": ("available", "missing", "missing", "partial")[len(path.stem) % 4]}, "_defaults": definition,
            }

    def models(self):
        return [{key: value for key, value in record.items() if key != "_defaults"} for record in self.records.values()]

    def model(self, model_type):
        record = self.records[model_type]
        defaults = record["_defaults"]
        return {**{key: value for key, value in record.items() if key != "_defaults"}, "fps": 24, "frames_minimum": 5, "frames_maximum": 481, "availability": record["availability"]["status"],
                "resolutions": [{"label": value, "value": value} for value in RESOLUTIONS],
                "defaults": {"resolution": defaults.get("resolution", "1280x720"), "video_length": defaults.get("video_length", 121), "num_inference_steps": defaults.get("num_inference_steps", 30), "seed": -1}}

    def start(self, settings, callbacks):
        return MockJob({**settings, "_mode": self.records[settings["model_type"]]["main_output"][0]}, callbacks, self.out_dir)

    def gpu(self):
        return {"name": "Mock GPU", "vram_gb": float(os.environ.get("STUDIO_MOCK_VRAM", "12"))}

    def upscalers(self, media):
        both = [{"id": "lanczos", "label": "Lanczos", "description": "Fast resize without AI.", "category": "", "multipliers": [1.5, 2, 4]},
                {"id": "seedvr2", "label": "SeedVR2", "description": "Diffusion restoration and upscaling: sharp detail, slower.", "category": "", "multipliers": [2, 3, 4]}]
        return both + ([{"id": "flashvsr", "label": "FlashVSR", "description": "Fast video super-resolution.", "category": "", "multipliers": [2, 4]}] if media == "video" else [])

    def start_upscale(self, path, process, multiplier, callbacks):
        mode = "video" if str(path).endswith(".mp4") else "image"
        return MockJob({"_mode": mode, "resolution": "1920x1088", "prompt": f"{process} x{multiplier}"}, callbacks, self.out_dir)

    def info(self):
        return {"mcp_enabled": True, "mcp_url": "http://127.0.0.1:8000/mcp", "mock": True}


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(create_app(MockHost(), Path(tempfile.gettempdir()) / "studio_mock_data"), host="127.0.0.1", port=7870)
