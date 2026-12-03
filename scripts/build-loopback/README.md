# 构建只监听回环的 706 房主（Windows）

本地无界面房主用 `mycard/ygopro@5e63f18`（core `e04144d`）加 [706 回环补丁](../../patches/706-loopback.patch) 构建。常规开发机：在装好依赖的 5e63f18 普通服务端副本里 `git apply patches/706-loopback.patch`，再按上游 Windows 流程构建即可。

这三个脚本是在没有完整安装 Visual Studio C++ 工作负载的机器上重建同一份源码的办法（2026-12-02 实测产出 SHA-256 `f0aa6fc89f79ef7f3aa47cf9c47f656810ae6d021e8019ec0f111ae28da529bd`；编译器输出含时间戳，重建后哈希不一定相同）。需要 Python 3.12+、本机已有的 Visual Studio 安装目录（读其 `catalog.json`）和 Windows SDK 10.0.22621.0。

```
python 1-toolchain.py <工作目录> --catalog <catalog.json> # 下载 MSVC 14.37 组件，逐个核对 SHA-256 后解压
python 2-prepare.py   <工作目录> <srvpro 工作区> --catalog <catalog.json> # 准备 oldnames.lib 与 runtime\
python 3-build.py     <工作目录> <srvpro 工作区>  # 对 game.cpp 打补丁，按预生成 vcxproj 的 Release|x64 源文件与宏编译、链接
```

产物是工作目录下的 `ygopro-loopback.exe` 和 `runtime\`。`runtime\script` 里是源脚本的硬链接，要改脚本先另外复制。用法见仓库根目录 README 和 `scripts/duel-local.mjs`。

`<srvpro 工作区>` 默认是本仓库旁边的 `..\srvpro`，脚本从中读取 `srvprotianti\ygopro`（源码、vcxproj、脚本）和 `srvprotiantiweb\public\environment\1103-201103-v2`（卡库与禁限表）。
