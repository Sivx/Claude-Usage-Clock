// Run with: npm run test:ui  (shows all three clocks, cycles every skin, saves a screenshot)
// SMOKE_SHOT=<path> chooses where the screenshot goes (default docs/screenshot.png).
const { app, BrowserWindow, webContents } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
app.setName('usage-clock-smoke');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-clock-smoke-'));
app.setPath('userData', dir);
fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ providers: ['claude', 'codex', 'antigravity'], layout: 'row' }));
const errors = [];
app.on('web-contents-created', (_e, contents) => {
  contents.on('console-message', (event) => { if (event.level === 'error') errors.push(event.message); });
});
require('../main');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
app.whenReady().then(async () => {
  const win = BrowserWindow.getAllWindows()[0];
  try {
    await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
    const frames = () => win.webContents.mainFrame.frames;
    const deadline = Date.now() + 60_000;
    // Every card has heard back from its provider (data or an error).
    while (frames().length < 3 || !(await Promise.all(frames().map((f) => f.executeJavaScript('Boolean(st && (st.fetchedAt || st.error))').catch(() => false)))).every(Boolean)) {
      if (Date.now() > deadline) throw new Error('Cards did not load');
      await wait(200);
    }
    const results = [];
    for (const f of frames()) {
      results.push(await f.executeJavaScript(`(() => {
        if (data) for (let i = 0; i < SKINS.length; i++) {
          setSkin(i, 0);
          if (document.querySelectorAll('.skin.on').length !== 1) throw new Error('Skin selection failed');
        }
        setSkin(0, 0);
        return { provider: PROVIDER, label: document.getElementById('card').dataset.name, hasData: !!data, error: st.error };
      })()`));
    }
    const [w, h] = win.getSize();
    if (w !== 630 || h !== 170) throw new Error(`Window is ${w}x${h}, expected 630x170`);
    if (errors.length) throw new Error(errors.join('\n'));
    await wait(600);
    fs.writeFileSync(process.env.SMOKE_SHOT || path.join(__dirname, '../docs/screenshot.png'), (await win.webContents.capturePage()).toPNG());
    console.log(JSON.stringify(results));
    app.exit(0);
  } catch (error) {
    console.error(error);
    app.exit(1);
  }
});
