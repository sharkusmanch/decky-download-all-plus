"""Read pending-update sizes from Steam's appmanifest files.

Steam can know an installed game needs an update (shown as "Update Queued" in
the library) without listing it in the download list the frontend watches, and
the frontend's app data carries no download size. The size lives in the
game's appmanifest_<appid>.acf, which only the backend can read.

Pure stdlib with no Decky imports, so it can be unit-tested offline.
"""

import os
import re

_KV = re.compile(r'^\s*"([^"]+)"\s+"([^"]*)"', re.M)
_PATH = re.compile(r'^\s*"path"\s+"([^"]*)"', re.M | re.I)


def parse_acf(text: str) -> dict:
    """First value of each key. Top-level appmanifest keys (appid, StateFlags,
    BytesToDownload, ...) all precede the nested depot sections, so first-wins
    picks the app-level value."""
    out: dict = {}
    for key, value in _KV.findall(text):
        out.setdefault(key, value)
    return out


def steam_roots(platform: str, home: str, registry_steam_path: str | None = None) -> list:
    """Candidate Steam install roots for this machine."""
    if platform == "win32":
        roots = [registry_steam_path] if registry_steam_path else []
        roots.append(r"C:\Program Files (x86)\Steam")
        return roots
    return [
        os.path.join(home, ".local/share/Steam"),
        os.path.join(home, ".steam/steam"),
        os.path.join(home, ".steam/root"),
        os.path.join(home, ".var/app/com.valvesoftware.Steam/.local/share/Steam"),
    ]


def library_dirs(roots: list) -> list:
    """Every Steam library (root + libraryfolders.vdf "path" entries), deduped."""
    seen: set = set()
    libs: list = []

    def add(p: str) -> None:
        key = os.path.normcase(os.path.realpath(p))
        if key not in seen and os.path.isdir(os.path.join(p, "steamapps")):
            seen.add(key)
            libs.append(p)

    for root in roots:
        if not root or not os.path.isdir(root):
            continue
        add(root)
        vdf = os.path.join(root, "steamapps", "libraryfolders.vdf")
        try:
            with open(vdf, encoding="utf-8", errors="replace") as f:
                text = f.read()
        except OSError:
            continue
        for raw in _PATH.findall(text):
            add(raw.replace("\\\\", "\\"))
    return libs


def _int(v) -> int:
    try:
        return int(v)
    except (TypeError, ValueError):
        return 0


def update_info(appids: list, roots: list) -> list:
    """For each appid with an appmanifest, the bytes still to download for its
    pending update and the time Steam scheduled it for (0 = not scheduled).
    Appids without a manifest are omitted."""
    wanted = {_int(a) for a in appids} - {0}
    found: list = []
    for lib in library_dirs(roots):
        for appid in sorted(wanted):
            path = os.path.join(lib, "steamapps", f"appmanifest_{appid}.acf")
            try:
                with open(path, encoding="utf-8", errors="replace") as f:
                    acf = parse_acf(f.read())
            except OSError:
                continue
            wanted.discard(appid)
            found.append({
                "appid": appid,
                "bytes": max(0, _int(acf.get("BytesToDownload")) - _int(acf.get("BytesDownloaded"))),
                "scheduled": _int(acf.get("ScheduledAutoUpdate")),
                "state_flags": _int(acf.get("StateFlags")),
            })
        if not wanted:
            break
    return found
