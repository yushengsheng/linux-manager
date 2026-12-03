/** Apply only to an isolated release stage, never to the daily source runtime. */
function patchReleaseMain(source) {
  const replacements = new Map([
    [
      'const path = require("path");',
      'const path = require("path");\n' +
        'const releaseMetadata = require("./release-metadata.json");\n' +
        'const releaseHost = require("./release-host.cjs").createReleaseHost({\n' +
        "  app, resourcesPath: process.resourcesPath, applicationName: releaseMetadata.application_name,\n" +
        "  onFailure: () => {\n" +
        "    void (async () => {\n" +
        "      try {\n" +
        "        await app.whenReady();\n" +
        '        if (process.env.LM_RELEASE_SMOKE !== "1") {\n' +
        "          await dialog.showMessageBox({\n" +
        '            type: "error", title: "本地服务不可用",\n' +
        '            message: "本地服务无法运行，程序将退出。",\n' +
        '            detail: "请先退出已运行的本程序，再重试。若问题持续，请检查本机档案权限。",\n' +
        '            buttons: ["退出"], noLink: true,\n' +
        "          });\n" +
        "        }\n" +
        "      } finally { app.quit(); }\n" +
        "    })().catch(() => {});\n" +
        "  },\n" +
        "});\n" +
        'if (releaseHost.smoke) app.commandLine.appendSwitch("use-mock-keychain");',
    ],
    [
      'const isDev = process.env.NODE_ENV === "development" || !app.isPackaged;',
      "const isDev = false;",
    ],
    [
      'function getBackendDataDir() {\n  const userDataPath = app.getPath("userData");\n  const dataDir = path.join(userDataPath, "server-data");',
      "function getBackendDataDir() {\n  const dataDir = releaseHost.dataDir;",
    ],
    [
      "app.whenReady().then(async () => {\n",
      "app.whenReady().then(async () => {\n  if (!(await releaseHost.ready)) return;\n",
    ],
    [
      "          ...process.env,\n          DATA_DIR: dataDir,",
      "          ...process.env,\n          ...releaseHost.backendEnvironment(),\n          DATA_DIR: dataDir,",
    ],
    [
      "          VERSION: app.getVersion(),",
      "          VERSION: releaseMetadata.framework.version,",
    ],
    [
      '      path.join(appRoot, "dist"),',
      '      path.join(appRoot, "dist", "ui"),',
    ],
    [
      "  startAppUpdater();\n",
      "  // Updates are delivered by this product, never the upstream Termix feed.\n",
    ],
    [
      "  if (backendStoppedForQuit || !backendProcess) return;\n",
      "  if (backendStoppedForQuit) return;\n",
    ],
    [
      "  void stopBackendServer().finally(() => {\n    backendStoppedForQuit = true;\n    app.quit();\n  });",
      "  void stopBackendServer().finally(() => releaseHost.stop()).finally(() => {\n" +
        "    backendStoppedForQuit = true;\n    app.quit();\n  });",
    ],
    [
      '  if (isDev) {\n    mainWindow.loadURL("http://localhost:5173");',
      "  if (releaseHost.smoke) {\n" +
        '    require("./renderer-diagnostics.cjs").attachRendererDiagnostics(mainWindow.webContents, {\n' +
        '      probeFile: path.join(releaseHost.fixture, "probe.json"),\n' +
        '      dataDir: app.getPath("userData"),\n' +
        "      appVersion: releaseMetadata.version,\n" +
        '      log: (entry) => console.error("[renderer]", JSON.stringify(entry)),\n' +
        "    });\n  }\n" +
        '  if (isDev) {\n    mainWindow.loadURL("http://localhost:5173");',
    ],
  ]);
  for (const [before, after] of replacements) {
    if (source.split(before).length !== 2)
      throw new Error("RELEASE_ELECTRON_CONTRACT_CHANGED");
    source = source.replace(before, after);
  }
  return source;
}

module.exports = { patchReleaseMain };
