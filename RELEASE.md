# 本地运行与正式发版

## 日常运行

双击根目录 `启动本地最新版.app`。这是固定的源码入口，直接运行同目录的 `linux服务器管理.py`。新版源码采用 Termix 桌面框架，最低 macOS 13.5；首次准备见 [桌面开发说明](desktop/README.md)。不会生成应用安装包或版本目录。源码更新后正常退出旧窗口，再打开同一个入口即可。

保留 `--desktop-data`，继续使用原桌面版的本机档案、项目缓存和钥匙串。运行中的进程不会自动加载已修改的源码。不要为更新源码替换入口、迁移数据目录或重新安装正式包。

新克隆的源码没有本机启动器时，可在 macOS 上一次性恢复这个轻量入口：

```sh
osacompile -o 启动本地最新版.app scripts/启动本地最新版.applescript
```

它仅生成启动入口，不包含 Python、主程序副本或本机数据；之后修改程序源码无需重复生成。已有入口时保留原文件。

## 正式发版

只有用户明确要求发版时才执行以下流程。普通开发、检查或测试通过都不触发打包、推送或发布；本地入口不会调用发版工具。

单独要求更新 GitHub 时，仅同步检查通过的源码、测试和说明，不构建安装包、不创建标签或 Release。提交使用明确的文件清单，保留无关本机文件。

当前版本为 v0.4.0。正式发布须完成以下构建、独立应用验收与归档审计；后续日常修改仍只更新源码，必须再次获得明确发版指令才生成新交付。

v0.4.0 起正式包仅支持 Apple Silicon（M 系列），最低 macOS 13.5；构建、冻结与验收工具只接受 `arm64`。应用身份、原数据目录及钥匙串标识保持不变，应用名称与窗口显示对应版本。

1. 核对远端主分支并保留已有更新，检查源码、`linux_manager.VERSION` 与发布说明。运行隔离 Python 回归、插件测试与严格 TypeScript、桌面 Node 测试。只提交明确的源码、测试和产品文档；PLAN/TODO、原始构建记录、档案、凭据及缓存留在本机。
2. 在独立临时环境安装固定版本的 PyInstaller、truststore 和 segno，执行 `tools/build_termix_broker.py --python <冻结环境/bin/python> --output <新的临时目录> --target-arch arm64`，构建无 Tk 业务服务并验证 ARM 自检。
3. 确认没有旧程序运行后执行 `desktop/prepare.py --offline` 同步源码资产。执行 `node desktop/release-build.mjs --mode stage --stage <新的/private/tmp目录> --arch arm64 --broker <业务服务目录>`。stage 必须为空；仅在隔离 stage 补齐固定版本的 ARM Electron、SQLite、PTY、串口、Sharp、Node 与 Rust 沙箱，不重建日常原生依赖。原生重建前在 stage 执行固定上游 `scripts/drop-cpu-features.cjs`，再用 electron-rebuild 的 `--only better-sqlite3,node-pty,@serialport/bindings-cpp` 限定模块（`--which-module` 不表示只构建这些模块），避免可选 CPU 检测模块缺少生成文件而阻断构建。Rust 用 `CARGO_ENCODED_RUSTFLAGS` 的 `--remap-path-prefix` 映射源码及构建目录，避免内嵌本机路径。
4. 执行 `node desktop/release-build.mjs --mode package --stage <stage> --output <项目>/dist/release/v<版本>-arm64-build --python <Python>`；必要时显式传已校验的 `--electron-dist`。构建器保留应用身份和数据位置，禁止上游 Termix 自动更新，重新核对签名后的运行组件摘要。正式应用为 `linux服务器管理 v<版本>.app`。
5. 把应用搬离源码目录，执行 `tools/check_packaged_renderer.py --app <正式app> --arch arm64`。只用私有空档案和内存凭据库，禁止远程连接，核对版本、必需插件和窗口稳定性；只清理本次进程。默认观测 30 秒，显式 `--timeout` 限定 30–300 秒，就绪与错误要求不变。
6. 把已验收应用、说明和许可证放入 `dist/release/linux-server-manager-v<版本>-macOS-arm64/`。执行 `tools/package_desktop.py --release-dir <该目录> --archive dist/release/linux-server-manager-macOS-arm64-v<版本>.zip`，再执行 `tools/audit_termix_release.py --release-dir <该目录> --archive <zip> --architecture arm64`，检查源码、资源、ASAR、原生架构、依赖、签名、隐私、权限和摘要。
7. 在明确发版指令的授权范围内，全部验收后提交并推送明确文件和同版本标签，创建 Release，上传 ARM ZIP、`.sha256` 与 `SHA256SUMS`，核对线上附件。临时签名与 Apple 公证状态分别说明；本项目不宣称已公证。

`dist/` 已被 Git 忽略，不提交发布产物。项目根目录只保留固定本地入口；版本历史通过 Git 和 GitHub Releases 获取，不为日常测试生成带版本号的程序。现有正式产物可以保留在 `dist/release/`，不自动删除或覆盖旧版。

`tools/package_desktop.py` 只打包明确指定的交付目录，目录缺失时停止，不打包项目根目录。其默认路径和 `tools/final_release_audit.py` 保留给旧 Tk 的 ARM 兼容路线；新版必须显式传目录并使用 `tools/audit_termix_release.py`。旧 `tools/build_desktop.py` 仅在显式 `--legacy-tk` 时构建兼容包，不是 v0.4.0 的正式入口。

完整回归使用合成数据、假凭据及隔离目录，不预读历史连接档案。`tools/live_*` 等手动服务器测试工具不属于本地回归入口，运行前须有对具体测试服务器及操作范围的明确授权。

手工运行 `tools/live_direct_download_regression.py` 时，须由操作者在本机设置 `LM_AUTHORIZED_TEST_PROFILE` 为已授权测试档案的备注；未设置时在读取档案前停止。源码不保存真实测试档案别名，环境变量本身不代表服务器操作已获授权。
