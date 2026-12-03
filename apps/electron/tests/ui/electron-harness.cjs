const { app, BrowserWindow } = require("electron");
if(process.platform==='darwin' && Number(process.versions.chrome.split('.')[0])<145) app.commandLine.appendSwitch('enable-features','OverscrollEffectOnNonRootScrollers');
app.whenReady().then(() => {
  const window = new BrowserWindow({
    show: false,
    width: 1200,
    height: 800,
    webPreferences: { backgroundThrottling: false, scrollBounce: process.platform === 'darwin' },
  });
  window.loadURL(process.env.WORLDBASE_UI_TEST_URL);
});
app.on("window-all-closed", () => app.quit());
