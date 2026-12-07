"""Where things live, for both `python agent/main.py` and the packaged JARVIS.exe.

APP_DIR     your files: .env, memory/, CLAUDE.md. Beside the .exe, or the project folder.
BUNDLE_DIR  read-only files shipped inside the program: ui/, data/demo/, agent/prompt.md.
"""
import sys
from pathlib import Path

FROZEN = getattr(sys, "frozen", False)
if FROZEN:
    APP_DIR = Path(sys.executable).resolve().parent
    BUNDLE_DIR = Path(getattr(sys, "_MEIPASS", APP_DIR))
else:
    APP_DIR = BUNDLE_DIR = Path(__file__).resolve().parent.parent
