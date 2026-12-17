import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "py_modules"))

from download_all_core.manifests import library_dirs, parse_acf, steam_roots, update_info  # noqa: E402

ACF = '''"AppState"
{
	"appid"		"2185060"
	"StateFlags"		"6"
	"ScheduledAutoUpdate"		"1797596678"
	"BytesToDownload"		"1327960788"
	"BytesDownloaded"		"327960788"
	"InstalledDepots"
	{
		"2185061"
		{
			"manifest"		"123"
			"size"		"999"
		}
	}
}
'''


def make_lib(path, manifests=None):
    os.makedirs(os.path.join(path, "steamapps"), exist_ok=True)
    for appid, text in (manifests or {}).items():
        with open(os.path.join(path, "steamapps", f"appmanifest_{appid}.acf"), "w") as f:
            f.write(text)


def test_parse_acf_takes_top_level_values():
    acf = parse_acf(ACF)
    assert acf["appid"] == "2185060"
    assert acf["BytesToDownload"] == "1327960788"


def test_update_info_reports_remaining_bytes_and_schedule(tmp_path):
    root = str(tmp_path / "Steam")
    make_lib(root, {2185060: ACF})
    assert update_info([2185060], [root]) == [
        {"appid": 2185060, "bytes": 1_000_000_000, "scheduled": 1797596678, "state_flags": 6},
    ]


def test_update_info_searches_extra_libraries_and_skips_missing(tmp_path):
    root = str(tmp_path / "Steam")
    extra = str(tmp_path / "Games")
    make_lib(root)
    make_lib(extra, {2185060: ACF})
    vdf = '"libraryfolders"\n{\n\t"0"\n\t{\n\t\t"path"\t\t"%s"\n\t}\n}\n' % extra.replace("\\", "\\\\")
    with open(os.path.join(root, "steamapps", "libraryfolders.vdf"), "w") as f:
        f.write(vdf)
    result = update_info([2185060, 999], [root])
    assert [r["appid"] for r in result] == [2185060]


def test_library_dirs_dedupes_and_ignores_missing_roots(tmp_path):
    root = str(tmp_path / "Steam")
    make_lib(root)
    assert library_dirs([root, root, str(tmp_path / "nope"), None]) == [root]


def test_update_info_tolerates_garbage_values(tmp_path):
    root = str(tmp_path / "Steam")
    make_lib(root, {5: '"AppState"\n{\n\t"appid"\t"5"\n\t"BytesToDownload"\t"x"\n}\n'})
    assert update_info(["5", "junk"], [root]) == [{"appid": 5, "bytes": 0, "scheduled": 0, "state_flags": 0}]


def test_steam_roots_by_platform():
    assert steam_roots("win32", "C:/Users/u", "d:/steam")[0] == "d:/steam"
    assert steam_roots("win32", "C:/Users/u")[-1] == r"C:\Program Files (x86)\Steam"
    assert steam_roots("linux", "/home/deck")[0] == os.path.join("/home/deck", ".local/share/Steam")
