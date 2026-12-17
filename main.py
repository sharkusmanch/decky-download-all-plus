import asyncio
import sys

import decky

from download_all_core.manifests import steam_roots, update_info

decky.logger.info("main.py loaded")


def _registry_steam_path():
    if sys.platform != "win32":
        return None
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Valve\Steam") as key:
            return winreg.QueryValueEx(key, "SteamPath")[0]
    except OSError:
        return None


class Plugin:
    async def log_from_ui(self, level: str, message: str) -> dict:
        """Log a message from the UI to the Decky log file."""
        log_func = getattr(decky.logger, level.lower(), decky.logger.info)
        log_func(f"[UI] {message}")
        return {"success": True}

    async def get_update_info(self, appids: list) -> dict:
        """Pending-update size and schedule for each appid, from its appmanifest."""
        try:
            roots = steam_roots(sys.platform, decky.DECKY_USER_HOME, _registry_steam_path())
            items = await asyncio.to_thread(update_info, appids, roots)
            return {"ok": True, "items": items}
        except Exception as e:  # never raise across the bridge
            decky.logger.exception("get_update_info failed")
            return {"ok": False, "code": "manifest_read_failed", "message": str(e)}

    async def _main(self):
        decky.logger.info("Download All plugin loaded")

    async def _unload(self):
        decky.logger.info("Download All plugin unloaded")
