# /// script
# requires-python = ">=3.10"
# dependencies = ["Pillow"]
# ///

from pathlib import Path
from runpy import run_path


if __name__ == "__main__":
    script = Path(__file__).resolve().parents[1] / "skills/sprite-animation/scripts/build_previews.py"
    run_path(str(script), run_name="__main__")
