from pathlib import Path
import concurrent.futures as cf
import hashlib, json, shutil, urllib.request, urllib.parse, zipfile
import argparse

parser = argparse.ArgumentParser(description="Extract the VS C++ toolchain for the 706 loopback build.")
parser.add_argument("stage", type=Path)
parser.add_argument("--catalog", type=Path, required=True, help="Path to the Visual Studio installation's catalog.json")
args = parser.parse_args()
stage = args.stage.resolve()
stage.mkdir(parents=True, exist_ok=True)
catalog = args.catalog
packages = json.loads(catalog.read_text(encoding="utf-8-sig"))["packages"]
wanted = {"Tools.HostX64.TargetX64.base","Tools.HostX64.TargetX64.Res.base","CRT.Headers.base","CRT.x64.Desktop.base"}
entries = [p["payloads"][0] for p in packages if p["id"].removeprefix("Microsoft.VC.14.37.17.7.") in wanted and p.get("language") in (None,"en-US")]
assert len(entries) == 4
def extract(e):
    url=e["url"]
    assert urllib.parse.urlparse(url).hostname == "download.visualstudio.microsoft.com"
    archive = stage / e["fileName"]
    if not archive.exists():
        with urllib.request.urlopen(url,timeout=45) as src, archive.open("wb") as dst:
            shutil.copyfileobj(src,dst)
    assert hashlib.sha256(archive.read_bytes()).hexdigest().lower() == e["sha256"].lower(), e["fileName"]
    with zipfile.ZipFile(archive) as z:
        for item in z.infolist():
            name=urllib.parse.unquote(item.filename).replace("\\","/")
            if not name.startswith("Contents/VC/Tools/MSVC/") or item.is_dir(): continue
            path=(stage/"toolchain"/name.removeprefix("Contents/")).resolve()
            assert path.is_relative_to(stage/"toolchain")
            path.parent.mkdir(parents=True,exist_ok=True)
            with z.open(item) as src, path.open("wb") as dst: shutil.copyfileobj(src,dst)
    return e["fileName"]
with cf.ThreadPoolExecutor(4) as pool:
    for name in pool.map(extract,entries): print(name)
print([str(p) for p in (stage/"toolchain").rglob("cl.exe")])
