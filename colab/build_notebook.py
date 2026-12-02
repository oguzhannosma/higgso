"""Builds colab/higgso_colab.ipynb: installs this repository on Colab and opens public addresses for the Studio page and for MCP.

    python colab/build_notebook.py
"""
import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REPO = subprocess.run(["git", "remote", "get-url", "github"], cwd=ROOT, capture_output=True, text=True, check=True).stdout.strip()

INTRO = """# Higgso Studio on Colab

WanGP (deepbeepmeep/WanGP) with the Studio page and its MCP server.

1. **Runtime > Change runtime type > GPU** (T4 works for small models; L4/A100/G4 for the large video models).
2. Run the cells top to bottom. The last cell prints the Studio address, its password and the MCP address.
3. Models are downloaded by WanGP the first time you generate with them. Colab storage is temporary: they are downloaded again in a new session.
"""

INSTALL = f"""#@title 1. Install
import os
REPO = "{REPO}"  #@param {{type:"string"}}
BRANCH = "main"  #@param {{type:"string"}}
TORCH = "torch==2.10.0 torchvision==0.25.0 torchaudio==2.10.0 --index-url https://download.pytorch.org/whl/cu130"  #@param {{type:"string"}}
!nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv
if not os.path.isdir("/content/higgso"):
    !git clone -q --depth 1 -b {{BRANCH}} {{REPO}} /content/higgso
%cd /content/higgso
!git pull -q
!pip install -q {{TORCH}}
!pip install -q -r requirements.txt
!python -c "import torch; print('torch', torch.__version__, 'cuda', torch.cuda.is_available())"
"""

LAUNCH = '''#@title 2. Start WanGP + Studio + MCP
import json, os, re, secrets, subprocess, threading
PROTECT_WITH_PASSWORD = True  #@param {type:"boolean"}
MODELS_ON_DRIVE = False  #@param {type:"boolean"}
CU_PER_HOUR = 0  #@param {type:"number"}
IDLE_STOP_MIN = 15  #@param {type:"number"}
# ^ end the runtime by itself after this many minutes with nothing generating, so a forgotten tab does not burn compute units; 0 keeps it running
# ^ compute units this runtime uses per hour (Colab: Resources panel), so Studio can show what each result cost; 0 hides it
EXTRA_ARGS = "--attention sdpa"  #@param {type:"string"}
%cd /content/higgso
if not os.path.isfile("/content/cloudflared"):
    !wget -q https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -O /content/cloudflared && chmod +x /content/cloudflared
!pkill -f "[w]gp.py"; pkill -f "[c]loudflared tunnel"
if MODELS_ON_DRIVE:  # models are downloaded to Drive once and read from there in later sessions (needs free Drive space; the first read of a model is slower)
    from google.colab import drive
    drive.mount("/content/drive")
    os.makedirs("/content/drive/MyDrive/wangp_models", exist_ok=True)
    config = json.load(open("wgp_config.json")) if os.path.isfile("wgp_config.json") else {}
    config["checkpoints_paths"] = ["/content/drive/MyDrive/wangp_models", "ckpts", "."]
    json.dump(config, open("wgp_config.json", "w"), indent=4)

def tunnel(port):
    process = subprocess.Popen(["/content/cloudflared", "tunnel", "--no-autoupdate", "--protocol", "http2", "--url", f"http://localhost:{port}"], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    for line in process.stdout:
        match = re.search(r"https://[-a-z0-9]+\\.trycloudflare\\.com", line)
        if match:
            threading.Thread(target=lambda: [None for _ in process.stdout], daemon=True).start()
            return match.group(0)
    raise RuntimeError(f"No tunnel for port {port}")

ui, mcp = tunnel(7860), tunnel(8000)
os.environ.update(MPLBACKEND="Agg", PYTHONUNBUFFERED="1", GRADIO_ANALYTICS_ENABLED="False", TOKENIZERS_PARALLELISM="false", STUDIO_MCP_URL=f"{mcp}/mcp", STUDIO_CU_PER_HOUR=str(CU_PER_HOUR), STUDIO_IDLE_STOP_MIN=str(IDLE_STOP_MIN))
print("=" * 70)
print("Studio      :", f"{ui}/studio/")
print("Classic UI  :", ui)
print("MCP address :", f"{mcp}/mcp")
print("Claude Code :", f"claude mcp add --transport http wangp {mcp}/mcp")
command = ["python", "-u", "wgp.py", "--server-port", "7860", "--public-url", ui, "--mcp-webui", "--mcp-port", "8000"]
if PROTECT_WITH_PASSWORD:
    os.environ["WANGP_AUTH_PASSWORD"] = os.environ["WANGP_MCP_AUTH_PASSWORD"] = password = secrets.token_urlsafe(12)
    command += ["--auth", "--mcp-auth", "--mcp-auth-url", mcp]
    print("Password    :", password, "(web login and MCP approval, no username)")
import base64
code = base64.urlsafe_b64encode(json.dumps({"url": ui, "password": os.environ.get("WANGP_AUTH_PASSWORD", "")}).encode()).decode()
print("soidutes    :", "SOIDUTES-COLAB:" + code)
print("              ^ paste this line into soidutes > Settings > Colab GPU")
print("=" * 70)
!{" ".join(command)} {EXTRA_ARGS}
'''


def cell(kind, source):
    base = {"cell_type": kind, "metadata": {}, "source": source.splitlines(keepends=True)}
    return base if kind == "markdown" else {**base, "metadata": {"cellView": "form"}, "execution_count": None, "outputs": []}


notebook = {
    "nbformat": 4, "nbformat_minor": 0,
    "metadata": {"accelerator": "GPU", "colab": {"provenance": [], "gpuType": "T4"}, "kernelspec": {"name": "python3", "display_name": "Python 3"}, "language_info": {"name": "python"}},
    "cells": [cell("markdown", INTRO), cell("code", INSTALL), cell("code", LAUNCH)],
}
target = ROOT / "colab" / "higgso_colab.ipynb"
target.write_text(json.dumps(notebook, indent=1), encoding="utf-8")
print(f"{target} ({target.stat().st_size // 1024} KB, {REPO})")
