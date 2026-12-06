# /// script
# requires-python = ">=3.10"
# dependencies = ["Pillow"]
# ///

"""Build and verify an offline HTML viewer beside each TexturePacker source."""

import hashlib
import io
import json
import os
import re
import sys
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.parse import quote
from zipfile import ZipFile, ZipInfo

from PIL import Image


MANIFEST = "manifest.json"
SOURCE_ZIP = "source.zip"
VIEWER = Path(__file__).with_name("viewer")
SHELL_FILES = ("index.html", "viewer.css", "viewer.js")
DATA_PREFIX = b"window.spritePreview = "


def json_object(value):
    return value if isinstance(value, dict) else {}


def texturepacker(data):
    meta = json_object(data.get("meta"))
    return ("frames" in data and "image" in meta) or "codeandweb.com/texturepacker" in str(meta.get("app", ""))


def offset(rect, key, default=None, minimum=0):
    value = rect.get(key, default)
    if type(value) is not int or value < minimum:
        raise ValueError(f"{key} must be an integer ≥ {minimum}")
    return value


def frame_data(frame, width, height):
    rect = json_object(json_object(frame).get("frame"))
    x, y = (offset(rect, key) for key in ("x", "y"))
    w, h = (offset(rect, key, minimum=1) for key in ("w", "h"))
    rotated = frame.get("rotated") is True
    packed_w, packed_h = (h, w) if rotated else (w, h)
    if x + packed_w > width or y + packed_h > height:
        raise ValueError(f"frame lies outside the {width}×{height} atlas")

    trim = json_object(frame.get("spriteSourceSize"))
    size = json_object(frame.get("sourceSize"))
    dx, dy = (offset(trim, key, 0) for key in ("x", "y"))
    sw = offset(size, "w", dx + w, 1)
    sh = offset(size, "h", dy + h, 1)
    if (trim.get("w", w), trim.get("h", h)) != (w, h) or dx + w > sw or dy + h > sh:
        raise ValueError("trim rectangle does not fit its source size")
    return dict(x=x, y=y, packedW=packed_w, packedH=packed_h, rotated=rotated, dx=dx, dy=dy, sourceW=sw, sourceH=sh)


def actions_of(names, explicit):
    indices = {name: i for i, name in enumerate(names)}
    actions = []
    for name, values in json_object(explicit).items():
        if isinstance(values, list):
            frames = [indices[str(value)] for value in values if str(value) in indices]
            if frames:
                actions.append(dict(name=name, frames=frames))
    if actions:
        return actions

    groups = {}
    numbered = False
    for i, name in enumerate(names):
        match = re.fullmatch(r"(.*?)[_\- /]?([0-9]+)", re.sub(r"\.[a-zA-Z0-9]+$", "", name))
        numbered |= match is not None
        label, number = (match[1], int(match[2])) if match else (name, 0)
        groups.setdefault(label, []).append((number, i))
    if not numbered:
        return [dict(name="", frames=list(range(len(names))))]
    return [dict(name=name, frames=[i for _, i in sorted(group)]) for name, group in groups.items()]


def atlas_of(folder, data):
    image = json_object(data.get("meta")).get("image")
    if not isinstance(image, str) or not image.strip() or re.search(r"[:\\\x00-\x1f]", image):
        raise ValueError("meta.image must name an atlas inside the pack")
    relative = Path(image)
    atlas = folder / relative
    if not relative.parts or relative.is_absolute() or ".." in relative.parts or atlas.resolve() != atlas:
        raise ValueError("meta.image must name a regular file inside the pack")
    return atlas


def encode(data):
    return json.dumps(data, ensure_ascii=True, separators=(",", ":")).encode("ascii")


def digest(content):
    return hashlib.sha256(content).hexdigest()


def matches(path, expected):
    if path.is_symlink():
        raise ValueError(f"{path.name}: symbolic links are not supported in packs")
    return path.is_file() and digest(path.read_bytes()) == expected


def write(path, data, expected):
    if matches(path, expected):
        return
    temp = NamedTemporaryFile(dir=path.parent, prefix=".preview-", delete=False)
    staged = Path(temp.name)
    try:
        with temp:
            temp.write(data)
        staged.replace(path)
    finally:
        staged.unlink(missing_ok=True)


def build(source, raw, data, shell):
    folder = source.parent
    atlas = atlas_of(folder, data)
    relative_atlas = atlas.relative_to(folder)
    reserved = (*SHELL_FILES, "data.js", MANIFEST, SOURCE_ZIP)
    if source.name.lower() == MANIFEST or relative_atlas.parts[0].lower() in reserved:
        raise ValueError("the source or atlas uses a reserved viewer filename")
    image = atlas.read_bytes()
    with Image.open(io.BytesIO(image)) as decoded:
        decoded.load()
        width, height = decoded.size

    entries = data.get("frames")
    if isinstance(entries, list):
        named = {}
        for i, frame in enumerate(entries):
            filename = json_object(frame).get("filename")
            named[filename if isinstance(filename, str) else str(i)] = frame
        if len(named) != len(entries):
            raise ValueError("frame names must be unique")
        entries = named
    if not isinstance(entries, dict) or not entries:
        raise ValueError("frames must be a non-empty TexturePacker Hash or Array")
    frames = []
    for name, frame in entries.items():
        try:
            frames.append(frame_data(frame, width, height))
        except ValueError as error:
            raise ValueError(f"{name}: {error}") from error

    atlas_name = relative_atlas.as_posix()
    actions = actions_of(entries, data.get("animations"))
    for action in actions:
        action["id"] = digest(encode(action["name"]))
    viewer_data = dict(atlas="./" + quote(atlas_name), size=[width, height], frames=frames, actions=actions)
    originals = {source.name: raw, atlas_name: image}
    archive = io.BytesIO()
    with ZipFile(archive, "w") as zip_file:
        for name, content in originals.items():
            zip_file.writestr(ZipInfo(name), content)
    outputs = {**shell, "data.js": DATA_PREFIX + encode(viewer_data) + b";\n", SOURCE_ZIP: archive.getvalue()}
    inputs = {name: digest(content) for name, content in originals.items()}
    files = {name: digest(content) for name, content in outputs.items()}
    manifest = encode(dict(texturepacker=source.name, inputs=inputs, files=files)) + b"\n"
    for name, content in outputs.items():
        write(folder / name, content, files[name])
    write(folder / MANIFEST, manifest, digest(manifest))
    for name, expected in {**inputs, **files, MANIFEST: digest(manifest)}.items():
        if not matches(folder / name, expected):
            raise ValueError(f"{name} changed during the build; run validation again")


def packs(root):
    for folder, _, names in os.walk(root):
        pack = Path(folder)
        if pack == root:
            continue
        sources = []
        previous = None
        for name in sorted(names):
            source = pack / name
            if source.suffix.lower() != ".json" or source.is_symlink() or not source.is_file():
                continue
            raw = source.read_bytes()
            try:
                data = json_object(json.loads(raw))
            except (UnicodeError, ValueError):
                continue
            if name == MANIFEST and isinstance(data.get("texturepacker"), str):
                previous = data["texturepacker"]
            elif texturepacker(data):
                sources.append((source, raw, data))
        if len(sources) > 1:
            raise ValueError(f"{pack.relative_to(root)}: use one TexturePacker JSON per pack")
        if sources:
            yield sources[0]
        elif previous:
            raise ValueError(f"{pack.relative_to(root) / previous}: missing or invalid TexturePacker JSON")
        elif "data.js" in names and (pack / "data.js").is_file() and not (pack / "data.js").is_symlink():
            with (pack / "data.js").open("rb") as preview:
                if preview.read(len(DATA_PREFIX)) == DATA_PREFIX:
                    raise ValueError(f"{pack.relative_to(root)}: missing or invalid TexturePacker JSON")


def main():
    root = Path(os.environ["AKB_ASSET_DIR"]).resolve()
    shell = {name: (VIEWER / name).read_bytes() for name in SHELL_FILES}
    try:
        for source, raw, data in packs(root):
            try:
                build(source, raw, data, shell)
            except (ValueError, OSError, Image.DecompressionBombError) as error:
                raise ValueError(f"{source.relative_to(root)}: {error}") from error
    except (ValueError, OSError) as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
