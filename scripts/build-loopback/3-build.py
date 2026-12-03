from pathlib import Path
import concurrent.futures as cf, os, subprocess, shutil, sys
import xml.etree.ElementTree as ET
import sys
# Usage: python 3-build.py <stage dir> [<srvpro workspace>]
stage_arg = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path.cwd()
workspace_arg = Path(sys.argv[2]).resolve() if len(sys.argv) > 2 else Path(__file__).resolve().parents[3] / "srvpro"
s=stage_arg
src=(workspace_arg/"srvprotianti"/"ygopro").resolve()
binroot=next((s/"toolchain"/"VC"/"Tools"/"MSVC").iterdir())
bin=binroot/"bin/Hostx64/x64"
sdk=Path("C:/Program Files (x86)/Windows Kits/10")
ver="10.0.22621.0"
os.environ["INCLUDE"]=";".join(map(str,[binroot/"include",*[sdk/"Include"/ver/k for k in ("um","ucrt","shared","winrt")]]))
os.environ["LIB"]=";".join(map(str,[binroot/"lib/x64",sdk/"Lib"/ver/"um/x64",sdk/"Lib"/ver/"ucrt/x64"]))
os.environ["PATH"]=str(bin)+";"+os.environ["PATH"]
def call(args,cwd):
    p=subprocess.run(list(map(str,args)),cwd=cwd,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
    if p.returncode: raise RuntimeError(p.stdout.decode("mbcs","replace")[-1700:]+f" (exit {p.returncode})")
patched=s/"source"/"gframe"/"game.cpp"
patched.parent.mkdir(parents=True,exist_ok=True)
shutil.copyfile(src/"gframe/game.cpp",patched)
patch=Path(__file__).resolve().parents[2]/"patches/706-loopback.patch"
call(["git","apply","--check",patch],patched.parent.parent)
call(["git","apply",patch],patched.parent.parent)
ns={"m":"http://schemas.microsoft.com/developer/msbuild/2003"}
libs=[]; hostobj=[]
for pname in ("lua","event","sqlite","lzma","ocgcore","ygopro"):
    build=src/"build"
    proj=ET.parse(build/(pname+".vcxproj")).getroot()
    group=next(e for e in proj.findall("m:ItemDefinitionGroup",ns) if "Release|x64" in e.get("Condition",""))
    cc=group.find("m:ClCompile",ns)
    def vals(n):
        return [s for s in cc.findtext("m:"+n,"",ns).split(";") if s and not s.startswith("%")]
    args=[bin/"cl.exe","/nologo","/c","/W0","/O2","/MT","/EHsc","/utf-8","/DNDEBUG",*[f"/D{x}" for x in vals("PreprocessorDefinitions")],*[f"/I{(build/x).resolve()}" for x in vals("AdditionalIncludeDirectories")]]
    if pname=="lua": args.append("/TP")
    objs=s/"obj"/pname; objs.mkdir(parents=True,exist_ok=True)
    def compile_one(pair):
        i,source=pair
        dest=objs/(str(i)+"-"+source.stem+".obj")
        if dest.exists() and source != src/"gframe/game.cpp": return dest
        if source == src/"gframe/game.cpp": source=patched
        extras=[f"/I{src/'gframe'}"] if source==patched else []
        if source.suffix==".c" and pname!="lua": extras.append("/std:c11")
        call([*args,*extras,f"/Fo{dest}",source],objs)
        return dest
    files=[(build/e.get("Include")).resolve() for e in proj.findall("m:ItemGroup/m:ClCompile",ns) if e.get("Include")]
    with cf.ThreadPoolExecutor(4) as pool: objects=list(pool.map(compile_one,enumerate(files)))
    if pname=="ygopro": hostobj=objects
    else:
        lib=objs/(pname+".lib"); call([bin/"lib.exe","/NOLOGO",f"/OUT:{lib}",*objects],objs); libs.append(lib)
    print("built",pname,flush=True)
call([bin/"link.exe","/nologo","/subsystem:windows","/opt:ref",f"/out:{s/'ygopro-loopback.exe'}",*hostobj,*libs,*[x+".lib" for x in ("ws2_32","iphlpapi","winmm","kernel32","user32","advapi32","shell32","ole32","oleaut32","uuid","gdi32","comdlg32")]],s)
print("built loopback host",flush=True)
