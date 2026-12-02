const { app, BrowserWindow } = require("electron");
app.whenReady().then(() => {
  const window = new BrowserWindow({
    show: false,
    width: 1200,
    height: 800,
    webPreferences: { backgroundThrottling: false },
  });
  window.loadURL(process.env.WORLDBASE_UI_TEST_URL);
});
app.on("window-all-closed", () => app.quit());
