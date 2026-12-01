"""Studio: a focused generation page served at /studio/ on top of WanGP's queue and API. No generation code lives here."""
from __future__ import annotations

import os
from pathlib import Path

import gradio as gr

from shared.utils.plugins import WAN2GPPlugin

WEB_PATH = "/studio"
ROOT = Path(__file__).resolve().parents[2]


class WanGPHost:
    """What the Studio page needs from WanGP, through its public plugin API (shared/api.py web session)."""

    def __init__(self, plugin):
        self.plugin = plugin

    def _session(self):
        return self.plugin.deepy.web_session()

    def models(self) -> list[dict]:
        session = self._session()
        records = session.list_model_metadata(include_availability=True, include_selection=True)
        for record in records:
            model_def = self.plugin.get_model_def(record["model_type"]) or {}
            record["description"] = str(model_def.get("description", "") or "")
            record["family_order"] = (self.plugin.families_infos or {}).get(record.get("family"), (0, ""))[0]
        return records

    def model(self, model_type: str) -> dict:
        session = self._session()
        schema = (session.get_model_schema(model_type) or {}).get("metadata")
        if schema is None:
            raise KeyError(model_type)
        defaults = session.get_default_settings(model_type)
        resolved = self.plugin.get_resolution_choices(defaults.get("resolution"), self.plugin.get_model_def(model_type))
        choices = resolved[0] if isinstance(resolved, tuple) else resolved
        schema["resolutions"] = [{"label": str(label), "value": str(value)} for label, value in choices]
        schema["defaults"] = {key: defaults[key] for key in ("resolution", "video_length", "num_inference_steps", "negative_prompt", "seed", "batch_size", "prompt") if key in defaults}
        schema["availability"] = session.get_model_availability(model_type)["status"]
        schema["needs_ref"] = self._reference_mode(model_type, defaults) is None
        return schema

    def _reference_mode(self, model_type: str, defaults: dict) -> str | None:
        """The video_prompt_type to use when no reference image is given: '' when the model's default already works without one,
        the default with its reference letters swapped for a reference-free choice, or None when the model cannot run without one
        (its only other mode needs a control video)."""
        model_def = self.plugin.get_model_def(model_type) or {}
        current = str(defaults.get("video_prompt_type", "") or "")
        if model_def.get("at_least_one_image_ref_needed") or model_def.get("one_image_ref_needed"):
            return None
        if "I" not in current:
            return ""
        choices = model_def.get("image_ref_choices") or {}
        free = [str(choice[1] if isinstance(choice, (list, tuple)) else choice or "") for choice in choices.get("choices", [])]
        free = [value for value in free if "I" not in value]
        if not free:
            return None
        letters = choices.get("letters_filter", "KFI")
        mode = "".join(letter for letter in current if letter not in letters) + free[0]
        return None if "V" in mode else mode or " "  # V: a control video, which this page cannot supply

    def start(self, settings: dict, callbacks):
        session = self._session()
        if not settings.get("image_refs") and "video_prompt_type" not in settings:
            mode = self._reference_mode(settings["model_type"], session.get_default_settings(settings["model_type"]))
            if mode is None:
                raise ValueError("This model needs a reference image.")
            if mode:
                settings["video_prompt_type"] = mode.strip()
        return session.submit_task(settings, callbacks=callbacks)

    def start_upscale(self, path: str, process: str, multiplier, callbacks):
        from postprocessing import spatial_upsamplers
        value = spatial_upsamplers.build_upsampling_value(process, multiplier)
        if not value:
            raise ValueError(f"No upsampler {process} in this WanGP.")
        return self._session().submit_media_postprocessing(str(path), spatial_upsampling=value, callbacks=callbacks)

    def upscalers(self, media: str) -> list[dict]:
        """WanGP's spatial upsamplers that can run on this kind of file now (its Late Post Processing), with the scales each offers."""
        from postprocessing import catalog
        return [{"id": process["id"], "label": process["label"], "description": process["description"], "category": process.get("category", ""),
                 "multipliers": next((parameter.get("enum") or [] for parameter in process["parameters"] if parameter["name"] == "multiplier"), [])}
                for process in catalog.query_processes(media) if process["type"] == catalog.PROCESS_TYPE_SPATIAL_UPSAMPLING]

    def gpu(self) -> dict:
        try:
            import torch
            if torch.cuda.is_available():
                properties = torch.cuda.get_device_properties(0)
                return {"name": properties.name, "vram_gb": round(properties.total_memory / 2 ** 30, 1)}
        except Exception:
            pass
        return {"name": "", "vram_gb": None}

    def info(self) -> dict:
        args, config = self.plugin.args, self.plugin.server_config
        enabled = args.mcp_webui if getattr(args, "mcp_webui", None) is not None else bool(config.get("mcp_webui", False))
        port = getattr(args, "mcp_port", None) or config.get("mcp_port") or 8000
        return {"mcp_enabled": bool(enabled), "mcp_url": os.environ.get("STUDIO_MCP_URL") or f"http://127.0.0.1:{port}/mcp", "mock": False}


class StudioPlugin(WAN2GPPlugin):
    def __init__(self):
        super().__init__()
        self.name = "Studio"
        self.version = "0.1.0"
        self.description = "A creator-style front end for WanGP: pick a model, write a prompt, generate."

    def setup_ui(self):
        for name in ("server_config", "args", "get_model_def", "get_resolution_choices", "families_infos"):
            self.request_global(name)
        self.add_tab(tab_id="studio", label="Studio", component_constructor=self.create_ui)
        self.register_web_app(WEB_PATH, self.create_web_app)

    def create_web_app(self):
        from .api import create_app
        return create_app(WanGPHost(self), ROOT / "studio_data")

    def create_ui(self):
        gr.HTML(f"""<div class="wangp-addon-web-view">
  <iframe data-src=".{WEB_PATH}/?embedded=1" title="Studio" allow="fullscreen; clipboard-write" style="width:100%;height:calc(100vh - 150px);min-height:640px;border:0;background:#0a0a0b"></iframe>
</div>
<p style="margin:6px 2px;opacity:.7">Full page: <a href=".{WEB_PATH}/" target="_blank">{WEB_PATH}/</a></p>""", padding=False)
