"""The Studio web application: its page, a JSON API over a host (WanGP or the dev mock), job tracking and a persisted history."""
from __future__ import annotations

import io
import json
import os
import re
import shutil
import subprocess
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

WEB = Path(__file__).with_name("web")
KINDS = {".mp4": "video", ".mov": "video", ".webm": "video", ".mkv": "video", ".png": "image", ".jpg": "image", ".jpeg": "image", ".webp": "image",
         ".wav": "audio", ".mp3": "audio", ".flac": "audio", ".ogg": "audio"}
UPLOAD_TYPES = set(KINDS)
MODELS_TTL = 20  # seconds the model list (a file scan for availability) is reused
FIT_ORDER = {"good": 0, "unknown": 1, "slow": 2, "heavy": 3}
VARIANT = re.compile(r"pruned|distill|turbo|flash|step|nvfp4|nf4|gguf|quanto|lightning|fast|lite|small|sparse|veda|pdd|dwd|hyperflow|vdn|ptd", re.I)
IMMUTABLE = {"Cache-Control": "private, max-age=31536000, immutable"}  # a result or an upload never changes under its id
THUMB_WIDTH = 512
TARGET_SIDE = 1080  # the short side an automatic upscale ends on
# detail-restoring upscalers, the ones WanGP describes as best on generated footage first; Lanczos (a plain resize) is the last resort
UPSCALER_PREFERENCE = ("seedvr2", "seedvr2_7b", "flashvsrplus", "flashvsr", "relayvsr", "lanczos")


def media_size(path: Path) -> tuple[int, int] | None:
    try:
        if KINDS.get(path.suffix.lower()) == "image":
            from PIL import Image
            with Image.open(path) as image:
                return image.size
        probe = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", str(path)],
                               capture_output=True, text=True, timeout=30, stdin=subprocess.DEVNULL)
        width, height = (int(value) for value in probe.stdout.strip().split(",")[:2])
        return width, height
    except Exception:
        return None


def fit_short_side(path: Path, side: int = TARGET_SIDE) -> Path:
    """Upscalers offer fixed factors (x2, x2.5...), so the result overshoots the target: bring its short side down to exactly `side`."""
    size = media_size(path)
    if not size or min(size) <= side:
        return path
    target = path.with_name(f"{path.stem}_{side}p{path.suffix}")
    try:
        if KINDS.get(path.suffix.lower()) == "image":
            from PIL import Image
            with Image.open(path) as image:
                scale = side / min(size)
                image.resize((round(size[0] * scale), round(size[1] * scale)), Image.LANCZOS).save(target, quality=95)
        else:
            scale = f"-2:{side}" if size[1] <= size[0] else f"{side}:-2"
            subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(path), "-vf", f"scale={scale}:flags=lanczos", "-c:v", "libx264", "-crf", "16", "-preset", "medium",
                            "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart", str(target)], check=True, timeout=3600, stdin=subprocess.DEVNULL)
        return target if target.is_file() else path
    except Exception:
        return path


def make_thumbnail(source: Path, target: Path) -> bool:
    """A small JPEG of an image or of a video's first frame, so a grid of results does not pull the full files."""
    kind = KINDS.get(source.suffix.lower())
    target.parent.mkdir(parents=True, exist_ok=True)
    try:
        if kind == "image":
            from PIL import Image, ImageOps
            with Image.open(source) as image:
                image = ImageOps.exif_transpose(image).convert("RGB")
                image.thumbnail((THUMB_WIDTH, THUMB_WIDTH * 2))
                image.save(target, "JPEG", quality=82)
        elif kind == "video":
            subprocess.run(["ffmpeg", "-y", "-v", "error", "-ss", "0.1", "-i", str(source), "-frames:v", "1", "-vf", f"scale={THUMB_WIDTH}:-2", "-q:v", "4", str(target)],
                           check=True, timeout=60, stdin=subprocess.DEVNULL)
        return target.is_file()
    except Exception:
        return False


class GenerateRequest(BaseModel):
    model_type: str
    prompt: str = ""
    mode: str = "video"  # video | image | audio: what the model makes, decides which count setting applies
    negative_prompt: str | None = None
    resolution: str | None = None
    duration: float | None = Field(default=None, gt=0, le=600)
    steps: int | None = Field(default=None, ge=1, le=200)
    seed: int | None = None
    count: int = Field(default=1, ge=1, le=8)
    image_start: str | None = None  # upload ids
    image_end: str | None = None
    image_refs: list[str] = Field(default_factory=list)
    audio_guide: str | None = None
    video_source: str | None = None  # a video to continue
    auto_upscale: bool = False  # follow the generation with an upscale of its result to 1080p
    extra: dict[str, Any] = Field(default_factory=dict)  # raw WanGP settings, for anything the page has no control for


class UpscaleRequest(BaseModel):
    upload: str | None = None  # an uploaded file, or a result of the history (item + index)
    item: str | None = None
    index: int = 0
    process: str
    multiplier: Any = None


_PARAMS = re.compile(r"(?<![\d.])(\d+(?:\.\d+)?)\s?B(?![a-zA-Z])")


def estimate_fit(record: dict, vram_gb: float | None) -> tuple[float | None, str]:
    """A rough guess of how a model suits a GPU, from its parameter count (in its name) against the VRAM: WanGP publishes no per-model
    requirement, quantizes and offloads, so 'slow' models still run. good: fits quantized; slow: runs with offloading; heavy: hidden by default."""
    match = _PARAMS.search(f"{record.get('name', '')} {record.get('model_type', '')} {record.get('base_model_type', '')}")
    params = float(match.group(1)) if match and float(match.group(1)) <= 100 else {"large": 20.0, "lighter": 5.0}.get(record.get("size"))
    if not vram_gb or params is None:
        return params, "unknown"
    return params, "good" if vram_gb >= params + 4 else "slow" if vram_gb >= max(6.0, params * 0.5) else "heavy"


class _Callbacks:
    """WanGP calls these from its generation thread; they only update the job record."""

    def __init__(self, job: dict, lock: threading.Lock):
        self.job, self.lock = job, lock

    def on_status(self, status):
        text = str(status or "").strip()
        if text:
            with self.lock:
                self.job["status_text"] = text
                if self.job["status"] == "queued" and not text.lower().startswith("queued"):
                    self.job.update(status="running", started=self.job.get("started") or time.time())

    def on_progress(self, update):
        with self.lock:
            self.job.update(started=self.job.get("started") or time.time(), status="running", progress=int(getattr(update, "progress", 0) or 0), status_text=str(getattr(update, "status", "") or self.job["status_text"]),
                            step=getattr(update, "current_step", None), steps=getattr(update, "total_steps", None))

    def on_preview(self, update):
        image = getattr(update, "image", None)
        if image is None:
            return
        buffer = io.BytesIO()
        image.convert("RGB").save(buffer, "JPEG", quality=80)
        with self.lock:
            self.job["_preview"] = buffer.getvalue()
            self.job["preview_rev"] += 1


def stop_runtime() -> bool:
    """End this Colab runtime, so it stops using compute units. False when not running on Colab."""
    try:
        from google.colab import runtime  # type: ignore
    except Exception:
        return False
    threading.Timer(2.0, runtime.unassign).start()  # let the HTTP answer go out first
    return True


class Studio:
    def __init__(self, host, data_dir: Path):
        self.host, self.data = host, Path(data_dir)
        self.last_activity = time.time()
        idle = float(os.environ.get("STUDIO_IDLE_STOP_MIN") or 0)
        if idle > 0:
            threading.Thread(target=self._idle_watch, args=(idle * 60,), name="studio-idle-stop", daemon=True).start()
        self.uploads = self.data / "uploads"
        self.uploads.mkdir(parents=True, exist_ok=True)
        self.thumbs = self.data / "thumbs"
        self.history_file = self.data / "history.json"
        self.lock = threading.Lock()
        self.jobs: dict[str, dict] = {}
        self.handles: dict[str, Any] = {}
        self.history: list[dict] = json.loads(self.history_file.read_text(encoding="utf-8")) if self.history_file.is_file() else []
        self._models: tuple[float, list[dict]] = (0.0, [])
        self._gpu: dict | None = None

    def busy(self) -> bool:
        with self.lock:
            return any(job["status"] in ("queued", "running") for job in self.jobs.values())

    def touch(self) -> None:
        self.last_activity = time.time()

    def _idle_watch(self, idle_sec: float) -> None:
        """Stop the runtime once nothing has run or been asked for during idle_sec: an idle GPU still costs compute units."""
        while True:
            time.sleep(30)
            if self.busy():
                self.touch()
            elif time.time() - self.last_activity > idle_sec and stop_runtime():
                return

    def gpu(self) -> dict:
        if self._gpu is None:
            self._gpu = self.host.gpu()
        return self._gpu

    # models
    def models(self, refresh=False) -> list[dict]:
        stamp, records = self._models
        if refresh or not records or time.time() - stamp > MODELS_TTL:
            records = [self._model_card(record, self.gpu().get("vram_gb")) for record in self.host.models()]
            # best suited to this GPU first, then the newest family, then a family's full models before its reduced variants, largest first
            records.sort(key=lambda card: (FIT_ORDER.get(card["fit"], 1), -card["family_order"], card["finetune"], bool(VARIANT.search(card["name"])), -(card["params_b"] or 0), card["name"]))
            self._models = (time.time(), records)
        return records

    @staticmethod
    def _model_card(record: dict, vram_gb: float | None = None) -> dict:
        availability = record.get("availability") or {}
        params, fit = estimate_fit(record, vram_gb)
        lipsync = any((entry.get("name") if isinstance(entry, dict) else entry) == "lip sync" for entry in record.get("specialities") or [])
        return {"params_b": params, "fit": fit, "lipsync": lipsync and "video" in (record.get("main_output") or []), "family_order": record.get("family_order", 0), "model_type": record["model_type"], "name": record.get("name") or record["model_type"], "family": record.get("family", ""), "family_label": record.get("family_label") or record.get("family", ""),
                "main_output": record.get("main_output") or [], "outputs": record.get("outputs") or [], "inputs": record.get("inputs") or [], "media_inputs": record.get("media_inputs") or {}, "capabilities": record.get("capabilities") or {},
                "finetune": bool(record.get("finetune")), "size": record.get("size"), "specialities": record.get("specialities") or [], "accelerated": record.get("accelerated", "none"),
                "description": record.get("description", ""), "availability": availability.get("status", "missing") if isinstance(availability, dict) else str(availability)}

    # uploads
    def upload_path(self, upload_id: str | None) -> str | None:
        if not upload_id:
            return None
        path = self.uploads / Path(upload_id).name
        if not path.is_file():
            raise HTTPException(400, f"Unknown upload: {upload_id}")
        return str(path)

    def thumbnail(self, source: str, key: str) -> Path | None:
        target = self.thumbs / f"{Path(key).name}.jpg"
        return target if target.is_file() or make_thumbnail(Path(source), target) else None

    # jobs
    def settings_for(self, request: GenerateRequest) -> dict:
        settings: dict[str, Any] = {**request.extra, "model_type": request.model_type, "prompt": request.prompt}
        for key, value in (("negative_prompt", request.negative_prompt), ("resolution", request.resolution), ("num_inference_steps", request.steps), ("seed", request.seed)):
            if value not in (None, ""):
                settings[key] = value
        if request.duration and request.mode in ("video", "lipsync"):
            settings["video_length"] = f"{request.duration:g}s"
        if request.count > 1:
            settings["batch_size" if request.mode == "image" else "repeat_generation"] = request.count
        for key in ("image_start", "image_end", "audio_guide", "video_source"):
            path = self.upload_path(getattr(request, key))
            if path:
                settings[key] = path
        if request.image_refs:
            settings["image_refs"] = [self.upload_path(upload_id) for upload_id in request.image_refs]
        return settings

    def submit(self, request: GenerateRequest) -> dict:
        settings = self.settings_for(request)
        job = {"id": uuid.uuid4().hex[:12], "status": "queued", "status_text": "Queued", "progress": 0, "step": None, "steps": None, "preview_rev": 0, "created": time.time(),
               "model_type": request.model_type, "prompt": request.prompt, "mode": request.mode, "request": request.model_dump(), "files": [], "error": ""}
        return self._launch(job, lambda callbacks: self.host.start(settings, callbacks))

    def _launch(self, job: dict, start, after=None) -> dict:
        self.touch()
        with self.lock:
            self.jobs[job["id"]] = job
        threading.Thread(target=self._run, args=(job, start, after), name=f"studio-job-{job['id']}", daemon=True).start()
        return self.public(job)

    def submit_upscale(self, request: UpscaleRequest) -> dict:
        if request.upload:
            path = self.upload_path(request.upload)
        else:
            files = (self.find(request.item or "") or {}).get("files", [])
            if not 0 <= request.index < len(files):
                raise HTTPException(400, "Unknown source")
            path = files[request.index]["path"]
        kind = KINDS.get(Path(path).suffix.lower())
        process = next((entry for entry in self.host.upscalers(kind) if entry["id"] == request.process), None) if kind in ("image", "video") else None
        if process is None:
            raise HTTPException(400, "This upscaler is not available for this file")
        return self._upscale(path, process, request.multiplier, "upscale", request.model_dump())

    def _upscale(self, path: str, process: dict, multiplier, mode: str, request: dict, fit: bool = False) -> dict:
        label = process["label"] + (f" x{multiplier:g}" if isinstance(multiplier, (int, float)) else f" {multiplier}" if multiplier else "") + (f" → {TARGET_SIDE}p" if fit else "")
        job = {"id": uuid.uuid4().hex[:12], "status": "queued", "status_text": "Queued", "progress": 0, "step": None, "steps": None, "preview_rev": 0, "created": time.time(),
               "model_type": label, "prompt": f"Upscale of {Path(path).name}", "mode": mode, "request": request, "files": [], "error": ""}
        after = (lambda files: [str(fit_short_side(Path(file))) for file in files]) if fit else None
        return self._launch(job, lambda callbacks: self.host.start_upscale(path, process["id"], multiplier, callbacks), after)

    def auto_upscale(self, job: dict) -> None:
        """Queue an upscale of a finished generation's last image or video with the best upscaler this WanGP has, to a 1080p short side."""
        source = next((file for file in reversed(job["files"]) if file["kind"] in ("image", "video")), None)
        size = media_size(Path(source["path"])) if source else None
        if not size or min(size) >= TARGET_SIDE:
            return
        available = {entry["id"]: entry for entry in self.host.upscalers(source["kind"]) if "missing" not in entry["label"].lower()}
        process = next((available[name] for name in UPSCALER_PREFERENCE if name in available), None)
        if process is None:
            return
        factors = sorted(value for value in process["multipliers"] if isinstance(value, (int, float)) and value > 1)
        multiplier = next((value for value in factors if min(size) * value >= TARGET_SIDE), factors[-1] if factors else None)
        self._upscale(source["path"], process, multiplier, job["mode"], {"item": job["id"], "process": process["id"], "multiplier": multiplier, "prompt": job["prompt"], "auto": True}, fit=True)

    def _run(self, job: dict, start, after=None) -> None:
        try:
            handle = start(_Callbacks(job, self.lock))
            self.handles[job["id"]] = handle
            if job["status"] == "cancelled":
                handle.cancel()
            result = handle.result()
            files = [str(path) for path in (result.generated_files or [])]
            errors = "; ".join(str(getattr(error, "message", error)) for error in (result.errors or []))
            status = "done" if result.success and files else "cancelled" if getattr(result, "cancelled", False) or job["status"] == "cancelled" else "error"
            if status == "done" and after:
                with self.lock:
                    job["status_text"] = "Resizing"
                files = after(files)
            with self.lock:
                job.update(status=status, progress=100 if status == "done" else job["progress"], error="" if status == "done" else errors or "No output was produced.",
                           files=[{"path": path, "kind": KINDS.get(Path(path).suffix.lower(), "file"), "name": Path(path).name} for path in files], finished=time.time())
        except Exception as error:  # a bad setting is reported on the card rather than lost in the console
            with self.lock:
                job.update(status="error", error=f"{type(error).__name__}: {error}", finished=time.time())
        finally:
            self.touch()
            self.handles.pop(job["id"], None)
            job.pop("_preview", None)
            if job["status"] == "done":
                with self.lock:
                    self.history.insert(0, {key: value for key, value in job.items() if not key.startswith("_")})
                    self.jobs.pop(job["id"], None)
                    self._save()
                self._models = (0.0, self._models[1])  # a first generation downloads its model
                if job["request"].get("auto_upscale"):
                    try:
                        self.auto_upscale(job)
                    except Exception:
                        pass  # the generation itself succeeded; the upscale stays available from its card

    def cancel(self, job_id: str) -> dict:
        job = self.jobs.get(job_id)
        if job is None:
            raise HTTPException(404, "Unknown job")
        with self.lock:
            if job["status"] in ("queued", "running"):
                job.update(status="cancelled", status_text="Cancelling...")
        handle = self.handles.get(job_id)
        if handle is not None:
            handle.cancel()
        return self.public(job)

    def dismiss(self, item_id: str) -> None:
        with self.lock:
            job = self.jobs.get(item_id)
            if job is not None and job["status"] in ("queued", "running"):
                raise HTTPException(409, "Cancel the job first")
            self.jobs.pop(item_id, None)
            self.history = [entry for entry in self.history if entry["id"] != item_id]
            self._save()

    def _save(self) -> None:
        self.history_file.write_text(json.dumps(self.history, indent=1), encoding="utf-8")

    def find(self, item_id: str) -> dict | None:
        return self.jobs.get(item_id) or next((entry for entry in self.history if entry["id"] == item_id), None)

    @staticmethod
    def public(job: dict) -> dict:
        record = {key: value for key, value in job.items() if not key.startswith("_")}
        record["files"] = [{"kind": file["kind"], "name": file["name"], "url": f"api/media/{job['id']}/{index}", "thumb": f"api/thumb/{job['id']}/{index}" if file["kind"] in ("image", "video") else None}
                           for index, file in enumerate(job.get("files", []))]
        return record

    def state(self) -> dict:
        with self.lock:
            return {"jobs": [self.public(job) for job in sorted(self.jobs.values(), key=lambda job: -job["created"])], "history": [self.public(entry) for entry in self.history]}


def create_app(host, data_dir: Path) -> FastAPI:
    app = FastAPI(title="Studio", docs_url=None, redoc_url=None, openapi_url=None)
    studio = Studio(host, data_dir)

    @app.get("/")
    def index():
        return FileResponse(WEB / "index.html", headers={"Cache-Control": "no-store"})

    @app.get("/assets/{name}")
    def asset(name: str):
        path = WEB / Path(name).name
        if path.suffix not in (".js", ".css", ".svg") or not path.is_file():
            raise HTTPException(404)
        return FileResponse(path, headers={"Cache-Control": "no-cache"})

    @app.get("/api/info")
    async def info():
        return {**host.info(), "gpu": await run_in_threadpool(studio.gpu), "cu_per_hour": float(os.environ.get("STUDIO_CU_PER_HOUR") or 0),
                "busy": studio.busy(), "idle_sec": round(time.time() - studio.last_activity), "idle_stop_min": float(os.environ.get("STUDIO_IDLE_STOP_MIN") or 0),
                "colab": bool(os.environ.get("COLAB_RELEASE_TAG") or os.path.isdir("/content"))}

    @app.post("/api/runtime/stop")
    async def runtime_stop(force: bool = False):
        """End the Colab runtime (its GPU stops costing compute units). Refused while a job runs unless force."""
        if studio.busy() and not force:
            raise HTTPException(409, "A job is still running; cancel it or pass force=true.")
        if not stop_runtime():
            raise HTTPException(400, "Not running on Colab: stop the server by hand.")
        return {"stopping": True}

    @app.get("/api/upscalers")
    async def upscalers(media: str = "video"):
        return await run_in_threadpool(host.upscalers, media) if media in ("image", "video") else []

    @app.post("/api/upscale")
    async def upscale(request: UpscaleRequest):
        return await run_in_threadpool(studio.submit_upscale, request)

    @app.get("/api/models")
    async def models(refresh: bool = False):
        return await run_in_threadpool(studio.models, refresh)

    @app.get("/api/models/{model_type}")
    async def model(model_type: str):
        studio.touch()
        try:
            return await run_in_threadpool(host.model, model_type)
        except (KeyError, ValueError):
            raise HTTPException(404, f"Unknown model: {model_type}")

    @app.get("/api/state")
    def state():
        return studio.state()  # the open page polls this: it is not activity, or a forgotten tab would keep the runtime alive

    @app.post("/api/generate")
    async def generate(request: GenerateRequest):
        return await run_in_threadpool(studio.submit, request)

    @app.post("/api/jobs/{job_id}/cancel")
    async def cancel(job_id: str):
        return await run_in_threadpool(studio.cancel, job_id)

    @app.delete("/api/items/{item_id}")
    def dismiss(item_id: str):
        studio.dismiss(item_id)
        return {"ok": True}

    @app.get("/api/jobs/{job_id}/preview")
    def preview(job_id: str):
        data = (studio.jobs.get(job_id) or {}).get("_preview")
        if not data:
            raise HTTPException(404)
        return Response(data, media_type="image/jpeg", headers={"Cache-Control": "no-store"})

    @app.get("/api/media/{item_id}/{index}")
    def media(item_id: str, index: int, download: bool = False):
        item = studio.find(item_id)
        files = (item or {}).get("files", [])
        if not 0 <= index < len(files) or not Path(files[index]["path"]).is_file():
            raise HTTPException(404)
        return FileResponse(files[index]["path"], filename=files[index]["name"] if download else None, headers=IMMUTABLE)

    @app.get("/api/thumb/{item_id}/{index}")
    def thumb(item_id: str, index: int):
        files = (studio.find(item_id) or {}).get("files", [])
        path = studio.thumbnail(files[index]["path"], f"{item_id}_{index}") if 0 <= index < len(files) and Path(files[index]["path"]).is_file() else None
        if path is None:
            raise HTTPException(404)
        return FileResponse(path, headers=IMMUTABLE)

    @app.post("/api/upload")
    def upload(file: UploadFile = File(...)):
        suffix = Path(file.filename or "").suffix.lower()
        if suffix not in UPLOAD_TYPES:
            raise HTTPException(400, "Unsupported file type")
        upload_id = f"{uuid.uuid4().hex}{suffix}"
        studio.touch()
        with open(studio.uploads / upload_id, "wb") as target:
            shutil.copyfileobj(file.file, target, 4 * 1024 * 1024)
        return {"id": upload_id, "kind": KINDS[suffix], "name": file.filename, "url": f"api/uploads/{upload_id}"}

    @app.get("/api/uploads/{upload_id}")
    def uploaded(upload_id: str, thumb: bool = False):
        path = studio.uploads / Path(upload_id).name
        if not path.is_file():
            raise HTTPException(404)
        small = studio.thumbnail(str(path), f"upload_{path.stem}") if thumb else None
        return FileResponse(small or path, headers=IMMUTABLE)

    return app
