from pathlib import Path
import zipfile, shutil, hashlib, json
import argparse

parser = argparse.ArgumentParser(description="Prepare source resources for the 706 loopback build.")
parser.add_argument("stage", type=Path)
parser.add_argument("workspace", type=Path, nargs="?", default=Path(__file__).resolve().parents[3] / "srvpro")
parser.add_argument("--catalog", type=Path, required=True, help="Path to the Visual Studio installation's catalog.json")
args = parser.parse_args()
s = args.stage.resolve()
catalog = args.catalog.resolve()
packages = catalog.parents[2]
j = json.loads(catalog.read_text(encoding="utf-8-sig"))
pkg=next(p for p in j["packages"] if p["id"]=="Microsoft.VC.14.37.17.7.CRT.x64.OneCore.Desktop.base")
a=next(packages.glob(pkg["id"]+",version=*/payload.vsix"))
assert hashlib.sha256(a.read_bytes()).hexdigest()==pkg["payloads"][0]["sha256"].lower()
with zipfile.ZipFile(a) as z:
    name=next(n for n in z.namelist() if n.endswith("/lib/onecore/x64/oldnames.lib"))
    (next((s/"toolchain/VC/Tools/MSVC").iterdir())/"lib/x64/oldnames.lib").write_bytes(z.read(name))
r=s/"runtime"; r.mkdir(exist_ok=True)
root=args.workspace.resolve()
env=root/"srvprotiantiweb/public/environment/1103-201103-v2"
shutil.copyfile(env/"zh-CN/cards.cdb",r/"cards.cdb")
shutil.copyfile(env/"lflist.conf",r/"lflist.conf")
for n in ("script","expansions"):
    src=root/"srvprotianti/ygopro"/n
    for p in src.rglob("*.lua"):
        d=r/n/p.relative_to(src)
        d.parent.mkdir(exist_ok=True,parents=True)
        if not d.exists(): d.hardlink_to(p)
print("local resource profile",r)
