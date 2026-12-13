#!/usr/bin/env python3
"""Read-only pre-publish TinyFrens static game artifact checks; no service/API IO."""

import argparse
from html.parser import HTMLParser
import json
import mimetypes
from pathlib import Path, PurePosixPath
import re
import stat
import struct
from urllib.parse import unquote, urlsplit


class WebEntry(HTMLParser):
    def __init__(self):
        super().__init__()
        self.refs = []

    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        if tag == "base":
            raise ValueError("unexpected base element")
        if tag in {"script", "img"} and values.get("src"):
            self.refs.append((tag, values["src"]))
        if tag == "link" and values.get("href"):
            for rel in ("stylesheet", "manifest", "icon", "apple-touch-icon", "modulepreload"):
                if rel in (values.get("rel") or "").split():
                    self.refs.append((rel, values["href"]))


def local(value):
    if any(ord(char) < 33 for char in value):
        raise ValueError("invalid whitespace in game asset URL")
    parsed = urlsplit(value)
    if parsed.scheme in {"http", "https"} or parsed.netloc:
        if parsed.hostname not in {"tinyfrens.lol", "www.tinyfrens.lol"}:
            return None
        if parsed.scheme not in {"https", ""} or parsed.username or parsed.password or parsed.port:
            raise ValueError("unsafe absolute TinyFrens asset URL")
        return local(parsed.path)
    if parsed.scheme == "data":
        return None
    if parsed.scheme:
        raise ValueError("unsupported game asset URL")
    raw = unquote(parsed.path)
    if not raw or not raw.isascii() or "\\" in raw:
        raise ValueError("invalid game asset path")
    prefix, raw = ("", raw[1:]) if raw.startswith("/") else ("web/", raw.removeprefix("./"))
    if any(not re.fullmatch(r"[A-Za-z0-9_+.-]+", part) or part in {".", ".."} for part in raw.split("/")):
        raise ValueError("unsafe game asset path")
    return prefix + raw


def check(root):
    if root.is_symlink() or not root.is_dir():
        raise ValueError("game artifact root must be a real directory")
    root = root.resolve()
    inventory = {}
    for entry in root.rglob("*"):
        rel = entry.relative_to(root).as_posix()
        parts = PurePosixPath(rel).parts
        if rel in {"admin", "admin.html", "web/admin.html"} or any(
            part in {".git", "node_modules"} or part == ".env" or part.startswith(".env.") for part in parts
        ):
            raise ValueError("excluded path in game artifact: " + rel)
        metadata = entry.lstat()
        if stat.S_ISDIR(metadata.st_mode):
            continue
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1:
            raise ValueError("linked or nonregular game artifact entry: " + rel)
        inventory[rel] = metadata.st_size

    def file(rel):
        if not inventory.get(rel, 0):
            raise ValueError("missing or empty game asset: " + rel)
        return root / rel

    for name in ("index.html", "web/index.html", "play/index.html", "game/index.html",
                 "web/style.css", "web/app.js", "web/pet-engine.js", "web/manifest.webmanifest"):
        file(name)
    parser = WebEntry()
    parser.feed(file("web/index.html").read_text("utf-8"))
    parser.close()
    seen = set()
    for rel, ref in parser.refs:
        name = local(ref)
        if name is not None:
            file(name)
            seen.add((rel, name))
    required = {("script", "web/app.js"), ("script", "web/pet-engine.js"),
                ("stylesheet", "web/style.css"), ("manifest", "web/manifest.webmanifest")}
    if not required <= seen:
        raise ValueError("web entry does not load the core local game assets")
    manifest = json.loads(file("web/manifest.webmanifest").read_text("utf-8"))
    if local(manifest.get("start_url", "")) != "web/index.html":
        raise ValueError("web manifest must start at the packaged game")
    icons = set()
    for row in manifest.get("icons", []):
        name = local(row.get("src", ""))
        if not name or mimetypes.guess_type(name)[0] != "image/png":
            raise ValueError("game PWA icons must be local PNGs")
        with file(name).open("rb") as icon:
            header = icon.read(24)
        if not header.startswith(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR") or len(header) != 24:
            raise ValueError("invalid PNG PWA icon: " + name)
        size = struct.unpack(">II", header[16:24])
        if f"{size[0]}x{size[1]}" not in row.get("sizes", "").split():
            raise ValueError("PWA icon dimension mismatch: " + name)
        icons.add(size)
    if not {(192, 192), (512, 512)} <= icons:
        raise ValueError("required game PWA icon sizes are absent")
    return len(inventory), len(seen)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dist", type=Path)
    try:
        total, refs = check(parser.parse_args().dist)
    except (OSError, ValueError, TypeError, AttributeError) as error:
        parser.exit(1, f"TinyFrens game release rejected: {error}\n")
    print(f"TinyFrens game static gate passed: {total} files, {refs} local HTML asset references")
