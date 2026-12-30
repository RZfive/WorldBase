import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { verifyToolActivity } from "../tests/ui/tool-activity.mjs";
import { planetBlue } from "../tests/ui/planet-blue.mjs";
import { verifyChatMarkdown, verifyLongHistory, verifyChatMemory, verifyFileOutput } from "./verify-chat-markdown.mjs";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const require = createRequire(import.meta.url);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const reservation = net.createServer();
await new Promise((resolve) => reservation.listen(0, "127.0.0.1", resolve));
const debugPort = reservation.address().port;
await new Promise((resolve) => reservation.close(resolve));
const server = await createServer({
  root,
  logLevel: "error",
  // The suite drives a single session. A hot reload would reset its projects
  // and in-memory fixtures if someone saves a source file during the run.
  server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
  optimizeDeps: {
    entries: [
      "tests/ui/fixture.html",
      "tests/ui/business.html",
      "preview-chat.html",
      "preview-ui.html",
      // Discover the worker's highlight.js entry before opening a file.
      // Late dependency optimization can reload the in-memory chat fixture.
      "src/renderer/components/workspace/tabs/code-highlight.worker.ts",
    ],
  },
});
await server.listen();
const port = server.httpServer.address().port;
const env = {
  ...process.env,
  WORLDBASE_UI_TEST_URL: `http://127.0.0.1:${port}/tests/ui/fixture.html`,
};
delete env.ELECTRON_RUN_AS_NODE;
const electron = spawn(
  require("electron"),
  [
    path.join(root, "tests/ui/electron-harness.cjs"),
    `--remote-debugging-port=${debugPort}`,
  ],
  { env, stdio: ["ignore", "pipe", "pipe"] },
);
let diagnostics = "";
electron.stderr.on("data", (chunk) => {
  diagnostics = (diagnostics + chunk).slice(-12000);
});
let ws;
const deadline = setTimeout(() => {
  console.error("UI browser tests timed out\n" + diagnostics);
  electron.kill();
  process.exitCode = 1;
}, process.argv.includes("--screenshots") ? 300000 : 240000);
browserTests: try {
  let page;
  for (let attempt = 0; attempt < 200 && !page; attempt++) {
    if (electron.exitCode !== null)
      throw new Error(`Electron exited: ${diagnostics}`);
    try {
      page = (
        await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()
      ).find((target) => target.type === "page");
    } catch {}
    if (!page) await pause(50);
  }
  assert.ok(page, "Electron creates a test page");
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let id = 0;
  const fileChooserEvents = [];
  const pending = new Map();
  ws.onclose = () => {
    for (const job of pending.values())
      job.reject(new Error("Electron debugger disconnected"));
    pending.clear();
  };
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if(message.method === 'Page.fileChooserOpened') fileChooserEvents.push(message.params);
    if (message.method === 'Runtime.exceptionThrown') {
      const { exception, text } = message.params.exceptionDetails;
      diagnostics = (diagnostics + '\n' + (exception?.description || text)).slice(-12000);
    }
    const job = pending.get(message.id);
    if (!job) return;
    pending.delete(message.id);
    if (message.error) job.reject(new Error(JSON.stringify(message.error)));
    else job.resolve(message.result);
  };
  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) return reject(new Error("Electron debugger disconnected"));
      pending.set(++id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const result = await call("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails)
      throw new Error(
        result.exceptionDetails.exception?.description ||
          result.exceptionDetails.text,
      );
    return result.result.value;
  };
  await call('Runtime.enable');
  let ready = false;
  for (let attempt = 0; attempt < 200 && !ready; attempt++) {
    try {
      ready = await evaluate("Boolean(window.__uiTest)");
    } catch {}
    if (!ready) await pause(50);
  }
  assert.ok(ready, "Vue test fixture mounts");
  assert.equal(await evaluate("CSS.supports('corner-shape','superellipse(1.5)')"),true);
  const continuousControls=await evaluate("['#opener','input[data-slot=input]'].map(q=>{const s=getComputedStyle(document.querySelector(q));return {shape:s.cornerShape,radius:s.borderTopLeftRadius}})");
  assert.ok(continuousControls.every(s=>s.shape.includes('superellipse(1.5)')&&s.radius==='14px'));
  console.log(
    "Native control contracts:",
    await evaluate("window.__uiTest.controls()"),
  );
  await evaluate("window.__uiTest.openDialog()");
  await call("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Tab",
    code: "Tab",
    windowsVirtualKeyCode: 9,
  });
  await call("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Tab",
    code: "Tab",
    windowsVirtualKeyCode: 9,
  });
  assert.equal(await evaluate("window.__uiTest.checkTab()"), true);
  await evaluate("window.__uiTest.openFloating()");
  await call("Input.insertText", { text: "nested search" });
  assert.equal(await evaluate("window.__uiTest.closeFloating()"), true);
  await call("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
  });
  await call("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
  });
  assert.equal(await evaluate("window.__uiTest.checkClosed()"), true);
  await evaluate("window.__uiTest.openDialog()");
  await call("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: 4,
    y: 4,
    button: "left",
    clickCount: 1,
  });
  await call("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: 4,
    y: 4,
    button: "left",
    clickCount: 1,
  });
  assert.equal(await evaluate("window.__uiTest.checkClosed()"), true);
  await evaluate("window.__uiTest.legacyEscape()");
  await call("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
  });
  await call("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
  });
  assert.equal(await evaluate("window.__uiTest.checkLegacyEscape()"), true);
  console.log(
    "Dialog contracts: focus entry, Tab loop, nested teleported search, Escape, outside click, focus restoration and owner-controlled Escape passed",
  );

  const waitFor = async (expression) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      try {
        if (await evaluate(expression)) return;
      } catch {}
      await pause(50);
    }
    throw new Error(
      `Timed out: ${expression}\n${await evaluate("document.body.innerText.slice(0,1800)")}`,
    );
  };
  if (process.argv.includes('--chat-memory')) {
    await call('Page.navigate', { url: `http://127.0.0.1:${port}/tests/ui/business.html` });
    await waitFor('Boolean(window.__businessTest)');
    await verifyChatMemory({ call, evaluate, waitFor });
    break browserTests;
  }
  const clickElement = async (expression, scroll = true, button = "left") => {
    const point = await evaluate(
      `(() => { const element = (${expression}); ${scroll ? "element.scrollIntoView({ block: 'center' });" : ''} const rect = element.getBoundingClientRect(); return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } })()`,
    );
    await call("Input.dispatchMouseEvent", {
      type: "mousePressed",
      ...point,
      button,
      clickCount: 1,
    });
    await call("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      ...point,
      button,
      clickCount: 1,
    });
  };
  const capturePolish = async name => {
    if (!process.argv.includes('--screenshots')) return;
    await pause(220);
    const shot = await call('Page.captureScreenshot', { format: 'png' });
    await fs.writeFile('/tmp/worldbase-polish-' + name + '.png', Buffer.from(shot.data, 'base64'));
  };
  if (process.argv.includes('--sidebar')) {
    const { verifySidebar } = await import('../tests/ui/sidebar.mjs');
    await verifySidebar({ port, call, evaluate, waitFor, clickElement, capturePolish, pause });
    break browserTests;
  }
  if (process.argv.includes('--connect')) {
    const { verifyConnect } = await import('../tests/ui/connect.mjs');
    await call('Page.navigate', { url: `http://127.0.0.1:${port}/tests/ui/business.html` });
    await waitFor('Boolean(window.__businessTest)');
    await verifyConnect({ call, evaluate, waitFor, clickElement, capturePolish });
    break browserTests;
  }
  if (process.argv.includes('--team')) {
    const { verifyTeam } = await import('../tests/ui/team.mjs');
    await verifyTeam({ port, call, evaluate, waitFor, clickElement, capturePolish });
    break browserTests;
  }
  if (process.argv.includes('--cli-settings')) {
    const { verifyCliSettings } = await import('../tests/ui/cli-settings.mjs');
    await call('Page.navigate', { url: `http://127.0.0.1:${port}/tests/ui/business.html` });
    await waitFor('Boolean(window.__businessTest)');
    await verifyCliSettings({ call, evaluate, waitFor, clickElement, capturePolish });
    break browserTests;
  }
  if (process.argv.includes('--usage-settings')) {
    const { verifyUsageSettings } = await import('../tests/ui/usage-settings.mjs');
    await call('Page.navigate', { url: `http://127.0.0.1:${port}/tests/ui/business.html` });
    await waitFor('Boolean(window.__businessTest)');
    await verifyUsageSettings({ call, evaluate, waitFor, clickElement, capturePolish });
    break browserTests;
  }
  if (process.argv.includes('--project-handoff')) {
    const { verifyProjectHandoff } = await import('../tests/ui/project-handoff.mjs');
    await call('Page.navigate', { url: `http://127.0.0.1:${port}/tests/ui/business.html` });
    await waitFor('Boolean(window.__businessTest)');
    await verifyProjectHandoff({ evaluate, waitFor, clickElement, call, capturePolish });
    break browserTests;
  }
  if (process.argv.includes('--bot-progress')) {
    const { verifyBotProgress } = await import('../tests/ui/bot-progress.mjs');
    await call('Page.navigate', { url: `http://127.0.0.1:${port}/tests/ui/business.html` });
    await waitFor('Boolean(window.__businessTest)');
    await verifyBotProgress({ call, evaluate, waitFor, clickElement, capturePolish });
    break browserTests;
  }
  if (process.argv.includes('--automation-reports')) {
    const { verifyAutomationReports } = await import('../tests/ui/automation-reports.mjs');
    await call('Page.navigate', { url: `http://127.0.0.1:${port}/tests/ui/business.html` });
    await waitFor('Boolean(window.__businessTest)');
    await verifyAutomationReports({ evaluate, waitFor, clickElement });
    break browserTests;
  }
  if (process.argv.includes('--memory-settings')) {
    const { verifyMemorySettings } = await import('../tests/ui/memory-settings.mjs');
    await call('Page.navigate', { url: `http://127.0.0.1:${port}/tests/ui/business.html` });
    await waitFor('Boolean(window.__businessTest)');
    await verifyMemorySettings({ call, evaluate, waitFor, clickElement, capturePolish });
    break browserTests;
  }
  if (process.argv.includes('--provider-catalog')) {
    const { verifyProviderCatalog } = await import('../tests/ui/provider-catalog.mjs');
    await call('Page.navigate', { url: `http://127.0.0.1:${port}/tests/ui/business.html` });
    await waitFor('Boolean(window.__businessTest)');
    await verifyProviderCatalog({ call, evaluate, waitFor, clickElement, capturePolish });
    break browserTests;
  }
  if (process.argv.includes('--tool-activity')) {
    await call('Page.navigate', { url: `http://127.0.0.1:${port}/tests/ui/business.html` });
    await waitFor('Boolean(window.__businessTest)');
    await evaluate("window.__businessTest.polish('report-output')");
    await verifyToolActivity({ call, evaluate, waitFor, clickElement, capturePolish });
    break browserTests;
  }
  const hoverElement = async (expression, scroll = true) => {
    const point = await evaluate(
      `(() => { const element = (${expression}); ${scroll ? "element.scrollIntoView({ block: 'center' });" : ''} const rect = element.getBoundingClientRect(); return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } })()`,
    );
    await call("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
  };
  await clickElement("document.querySelector('#select-trigger')");
  await waitFor("Boolean(document.querySelector('[role=option]'))");
  await clickElement(
    "[...document.querySelectorAll('[role=option]')].find(el => el.textContent.trim() === '1')",
  );
  await waitFor("window.__uiTest.selectState() === 1");
  await waitFor("!document.querySelector('[role=listbox]')");
  await evaluate('window.__uiTest.setSelection(2)');
  await waitFor("document.querySelector('#select-trigger').textContent.trim() === '2'");
  await evaluate('window.__uiTest.disableSelection(true)');
  await waitFor("document.querySelector('#select-trigger').disabled");
  await evaluate('window.__uiTest.disableSelection(false);window.__uiTest.addSelection()');
  await waitFor("!document.querySelector('#select-trigger').disabled");
  await clickElement("document.querySelector('#select-trigger')");
  await waitFor("document.querySelectorAll('[role=option]').length === 3");
  await clickElement("[...document.querySelectorAll('[role=option]')].find(el => el.textContent.trim() === '3')");
  await waitFor('window.__uiTest.selectState() === 3');
  await waitFor("!document.querySelector('[role=listbox]')");
  console.log('Native select bridge: popup preserves object-valued v-model, external changes, disabled state and dynamic options');
  await call("Page.navigate", {
    url: `http://127.0.0.1:${port}/preview-ui.html`,
  });
  await waitFor("document.querySelector('h1')?.textContent?.trim() === '界面组件'");
  const typography = await evaluate(`Object.fromEntries([
    ['pageTitle', 'h1'], ['sectionTitle', '[data-slot=card-title]'],
    ['description', '[data-slot=card-description]'], ['label', '.ui-form-label'],
    ['field', 'input[data-slot=input]'], ['button', '[data-slot=card-content] button']
  ].map(([role, selector]) => {
    const style = getComputedStyle(document.querySelector(selector))
    return [role, [style.fontSize, style.lineHeight, style.fontWeight, style.letterSpacing]]
  }))`);
  assert.deepEqual(
    typography,
    {
      pageTitle: ["20px", "28px", "600", "normal"],
      sectionTitle: ["14px", "20px", "600", "normal"],
      description: ["12px", "18px", "400", "normal"],
      label: ["12px", "18px", "500", "normal"],
      field: ["13px", "20px", "400", "normal"],
      button: ["13px", "20px", "500", "normal"],
    },
    "custom font sizes survive class merging with colors",
  );
  const spacing = await evaluate(`(() => {
    const fields = [...document.querySelectorAll('[data-slot=form-field]')]
    const rect = element => element.getBoundingClientRect()
    const button = text => [...document.querySelectorAll('[data-slot=button]')].find(el => el.textContent.trim() === text)
    const padding = el => { const s = getComputedStyle(el); return [s.paddingTop, s.paddingRight, s.paddingBottom, s.paddingLeft] }
    const card = document.querySelector('[data-slot=card]')
    const header = card.querySelector('[data-slot=card-header]')
    return {
      labelGaps: fields.map(el => { const label = el.querySelector('label'); return rect(document.getElementById(label.htmlFor)).top - rect(label).bottom }),
      fieldGaps: fields.slice(1).map((el, i) => rect(el).top - rect(fields[i]).bottom),
      titleGap: rect(header.querySelector('[data-slot=card-description]')).top - rect(header.querySelector('[data-slot=card-title]')).bottom,
      contentGap: rect(card.querySelector('[data-slot=card-content]')).top - rect(header).bottom,
      panelInset: rect(header).left + parseFloat(getComputedStyle(header).paddingLeft) - rect(card).left,
      buttons: Object.fromEntries(['保存更改','添加成员','筛选'].map(text => [text,padding(button(text))])),
      iconPadding: padding(document.querySelector('button[aria-label=更多选项]'))
    }
  })()`);
  assert.deepEqual(
    spacing,
    {
      labelGaps: [8, 8, 8],
      fieldGaps: [20, 20],
      titleGap: 6,
      contentGap: 20,
      panelInset: 24,
      buttons: {
        保存更改: ["8px", "14px", "8px", "14px"],
        添加成员: ["6px", "12px", "6px", "12px"],
        筛选: ["5px", "10px", "5px", "10px"],
      },
      iconPadding: ["0px", "0px", "0px", "0px"],
    },
    "rendered spacing follows form, panel and button size tokens",
  );
  console.log("Typography and spacing:", { typography, spacing });
  await evaluate(
    "document.querySelector('[data-slot=checkbox]').scrollIntoView({block:'center'})",
  );
  const checkbox = await evaluate(`(() => {
    const root = document.querySelector('[data-slot=checkbox]'), box = root.getBoundingClientRect(), tick = root.querySelector('svg').getBoundingClientRect()
    const label = root.closest('label'), text = label.querySelector(':scope > span').getBoundingClientRect()
    const pseudo = getComputedStyle(root, '::after')
    return { box:[box.width,box.height], tick:[tick.width,tick.height], inset:[tick.x-box.x,tick.y-box.y], textGap:text.left-box.right, hitInset:pseudo.top, textSize:getComputedStyle(label).fontSize }
  })()`);
  assert.deepEqual(checkbox, {
    box: [18, 18],
    tick: [12, 12],
    inset: [3, 3],
    textGap: 10,
    hitInset: "-8px",
    textSize: "13px",
  });
  const beforeCheckbox = await evaluate(
    "document.querySelector('[data-slot=checkbox]').getAttribute('aria-checked')",
  );
  const hitPoint = await evaluate(
    `(() => { const r=document.querySelector('[data-slot=checkbox]').getBoundingClientRect(); return {x:r.x-4,y:r.y+r.height/2} })()`,
  );
  for (const type of ["mousePressed", "mouseReleased"])
    await call("Input.dispatchMouseEvent", {
      type,
      ...hitPoint,
      button: "left",
      clickCount: 1,
    });
  await waitFor(
    `document.querySelector('[data-slot=checkbox]').getAttribute('aria-checked') !== '${beforeCheckbox}'`,
  );
  await clickElement(
    "document.querySelector('[data-slot=checkbox]').closest('label').querySelector(':scope > span')",
  );
  await waitFor(
    `document.querySelector('[data-slot=checkbox]').getAttribute('aria-checked') === '${beforeCheckbox}'`,
  );
  await evaluate('document.querySelector("main").scrollTop = 0');
  console.log(
    "Checkbox: centered tick, expanded hit area and label click passed",
    checkbox,
  );
  const pressKey = async (key, windowsVirtualKeyCode, text) => {
    await call("Input.dispatchKeyEvent", {
      type: "keyDown",
      text,
      key,
      code: key,
      windowsVirtualKeyCode,
    });
    await call("Input.dispatchKeyEvent", {
      type: "keyUp",
      key,
      code: key,
      windowsVirtualKeyCode,
    });
  };
  for (const theme of ["light", "dark"]) {
    if ((await evaluate("document.documentElement.dataset.theme")) !== theme) {
      await evaluate("document.querySelector('header button').click()");
    }
    await waitFor(`document.documentElement.dataset.theme === '${theme}'`);
    assert.equal(
      await evaluate(`(() => {
      const card = getComputedStyle(document.querySelector('[data-slot=card]'))
      const field = getComputedStyle(document.querySelector('input[data-slot=input]'))
      const canvas = getComputedStyle(document.querySelector('main'))
      return card.borderTopWidth === '0px' && card.boxShadow === 'none' && field.borderTopWidth === '0px' && field.boxShadow === 'none' && card.backgroundColor !== canvas.backgroundColor
    })()`),
      true,
      `${theme}: flat surfaces use tone separation without borders or shadows`,
    );
    if (process.argv.includes("--screenshots")) {
      await pause(200);
      const shot = await call("Page.captureScreenshot", { format: "png" });
      await fs.writeFile(
        `/tmp/worldbase-ui-catalog-${theme}.png`,
        Buffer.from(shot.data, "base64"),
      );
    }
    if (process.argv.includes("--screenshots")) {
      await evaluate(
        "document.querySelector('[data-slot=checkbox]').scrollIntoView({block:'center'})",
      );
      const clip = await evaluate(
        `(() => { const r=document.querySelector('[data-slot=checkbox]').closest('[data-slot=card]').getBoundingClientRect(); return {x:r.x,y:r.y,width:r.width,height:r.height,scale:1} })()`,
      );
      const shot = await call("Page.captureScreenshot", {
        format: "png",
        clip,
      });
      await fs.writeFile(
        `/tmp/worldbase-checkbox-${theme}.png`,
        Buffer.from(shot.data, "base64"),
      );
    }
    await clickElement("document.querySelector('#execution-mode')");
    await waitFor(
      "Boolean(document.querySelector('[data-slot=select-content]'))",
    );
    await waitFor(
      "getComputedStyle(document.querySelector('[data-slot=select-content]')).opacity === '1'",
    );
    assert.equal(
      await evaluate(
        "document.querySelector('[role=listbox]').querySelectorAll('[role=option]').length",
      ),
      3,
    );
    assert.equal(
      await evaluate(
        "getComputedStyle(document.querySelector('#execution-mode')).boxShadow",
      ),
      "none",
    );
    const contrast = await evaluate(`(() => {
      const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1
      const context = canvas.getContext('2d')
      const rgba = value => { context.clearRect(0, 0, 1, 1); context.fillStyle = value; context.fillRect(0, 0, 1, 1); return [...context.getImageData(0, 0, 1, 1).data].map((v, i) => i === 3 ? v / 255 : v) }
      const over = (a, b) => a.slice(0, 3).map((v, i) => v * a[3] + b[i] * (1 - a[3]))
      const luminance = rgb => rgb.slice(0, 3).map(v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0)
      const ratio = (a, b) => { const x = luminance(a), y = luminance(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05) }
      const field = getComputedStyle(document.querySelector('input[data-slot=input]'))
      const placeholder = getComputedStyle(document.querySelector('input[data-slot=input]'), '::placeholder')
      const popup = getComputedStyle(document.querySelector('[data-slot=select-content]'))
      const selected = getComputedStyle(document.querySelector('[role=option][data-state=checked]'))
      const selectedBg = over(rgba(selected.backgroundColor), rgba(popup.backgroundColor))
      return { field: ratio(rgba(field.color), rgba(field.backgroundColor)), placeholder: ratio(rgba(placeholder.color), rgba(field.backgroundColor)), selected: ratio(rgba(selected.color), selectedBg) }
    })()`);
    for (const [role, ratio] of Object.entries(contrast))
      assert.ok(
        ratio >= 4.5,
        `${theme} ${role} text contrast ${ratio} must be >= 4.5`,
      );
    console.log(`${theme} text contrast:`, contrast);
    if (process.argv.includes("--screenshots")) {
      await pause(180);
      const clip = await evaluate(`(() => {
        const trigger = document.querySelector('#execution-mode').getBoundingClientRect()
        const popup = document.querySelector('[data-slot=select-content]').getBoundingClientRect()
        const x = Math.max(0, Math.min(trigger.x, popup.x) - 12)
        const y = Math.max(0, Math.min(trigger.y, popup.y) - 32)
        return { x, y, width: Math.max(trigger.right, popup.right) - x + 12, height: Math.max(trigger.bottom, popup.bottom) - y + 12, scale: 1 }
      })()`);
      const shot = await call("Page.captureScreenshot", {
        format: "png",
        clip,
      });
      await fs.writeFile(
        `/tmp/worldbase-flat-select-${theme}.png`,
        Buffer.from(shot.data, "base64"),
      );
    }
    await pressKey("Escape", 27);
    await waitFor("!document.querySelector('[data-slot=select-content]')");
    assert.equal(
      await evaluate("document.activeElement?.id"),
      "execution-mode",
      "Select restores trigger focus",
    );
  }
  await clickElement("document.querySelector('#execution-mode')");
  await waitFor("Boolean(document.querySelector('[role=option]'))");
  await clickElement(
    "[...document.querySelectorAll('[role=option]')].find(item => item.textContent.includes('严格模式'))",
  );
  await waitFor(
    "document.querySelector('#execution-mode').textContent.includes('严格模式')",
  );
  await pressKey("ArrowDown", 40);
  await waitFor("Boolean(document.querySelector('[role=option]'))");
  await pressKey("End", 35);
  await waitFor("document.activeElement?.textContent.includes('快速模式')");
  await pressKey("Enter", 13);
  await waitFor(
    "document.querySelector('#execution-mode').textContent.includes('快速模式') && !document.querySelector('[role=listbox]')",
  );
  console.log(
    "Flat UI: borderless tonal surfaces, custom Select, pointer/keyboard selection and focus restoration passed in both themes",
  );
  const beforeSwitch = await evaluate(
    "document.querySelector('[data-slot=switch]').getAttribute('aria-checked')",
  );
  await evaluate("document.querySelector('[data-slot=switch]').click()");
  await waitFor(
    `document.querySelector('[data-slot=switch]').getAttribute('aria-checked') !== '${beforeSwitch}'`,
  );
  await clickElement(
    "[...document.querySelectorAll('[role=tab]')].find(tab => tab.textContent.includes('业务组件清单'))",
  );
  await waitFor(
    "Boolean(document.querySelector('input[aria-label=搜索业务组件]'))",
  );
  await evaluate(
    "{ const input = document.querySelector('input[aria-label=搜索业务组件]'); input.value = 'ChatInput'; input.dispatchEvent(new Event('input', { bubbles: true })) }",
  );
  await waitFor(
    "document.body.innerText.includes('1 个组件') && document.body.innerText.includes('ChatInput')",
  );
  await clickElement(
    "[...document.querySelectorAll('[role=tab]')].find(tab => tab.textContent.includes('交互与状态'))",
  );
  await waitFor(
    "[...document.querySelectorAll('button')].some(button => button.textContent.trim() === '打开弹窗')",
  );
  await evaluate(
    "[...document.querySelectorAll('button')].find(button => button.textContent.trim() === '打开弹窗').click()",
  );
  await waitFor("Boolean(document.querySelector('[role=dialog]'))");
  await call("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
  });
  await call("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
  });
  await waitFor("!document.querySelector('[role=dialog]')");
  console.log(
    "Component catalog: light/dark rendering, switch, tabs, inventory search and standard dialog passed",
  );
  await call('Page.navigate', { url: `http://127.0.0.1:${port}/preview-chat.html?coding=1` });
  const codingPill = "document.querySelector('.header-coding-pill')";
  const codingPopover = "document.querySelector('.header-coding-popover')";
  await waitFor(codingPill);
  await evaluate(`
    Object.assign(document.querySelector('.preview-chat').style, { minWidth: '0', flex: '0 0 360px' });
    document.querySelector('.preview-workspace').style.flex = '1';
  `);
  await clickElement(codingPill, false);
  await waitFor(codingPopover);
  for (const width of [360, 640, 360]) {
    const layout = await evaluate(`(() => {
      const chat = document.querySelector('.preview-chat');
      chat.style.flexBasis = '${width}px';
      const header = chat.querySelector('.chat-header').getBoundingClientRect();
      const trigger = ${codingPill};
      const popover = ${codingPopover};
      const panel = popover.getBoundingClientRect();
      const action = popover.querySelector('.header-coding-action');
      const button = action.getBoundingClientRect();
      const hit = document.elementFromPoint(button.left + button.width / 2, button.top + button.height / 2);
      return {
        triggerFits: trigger.scrollWidth <= trigger.clientWidth,
        insideColumn: panel.left >= header.left && panel.right <= header.right && panel.top >= header.bottom,
        actionVisible: action.contains(hit),
      };
    })()`);
    assert.deepEqual(layout, { triggerFits: true, insideColumn: true, actionVisible: true }, `coding progress stays usable in a ${width}px chat column`);
  }
  await clickElement(`${codingPopover}.querySelector('.header-coding-action')`, false);
  await waitFor(`!${codingPopover}`);
  console.log('Coding progress: panel and actions stay within the chat column while resizing');

  await call('Page.navigate', { url: `http://127.0.0.1:${port}/preview-chat.html?busy=1` });
  const todoStrip = "document.querySelector('.task-panel .todo-strip')";
  const todoDetail = "document.querySelector('.task-panel .todo-detail')";
  const waitForLayout = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))');
  const readTodoLayout = () => evaluate(`(() => {
    const chat = document.querySelector('.chat-messages');
    const panel = document.querySelector('.task-panel');
    const style = getComputedStyle(panel);
    const stripStyle = getComputedStyle(${todoStrip});
    return {
      scrollHeight: chat.scrollHeight,
      scrollTop: chat.scrollTop,
      lastMessageTop: chat.querySelector('[data-message-id=m6]').getBoundingClientRect().top,
      dockHeight: document.querySelector('.preview-dock').offsetHeight,
      stripTop: ${todoStrip}.getBoundingClientRect().top,
      composerTop: document.querySelector('.composer-stage').getBoundingClientRect().top,
      corners: [style.borderTopLeftRadius, style.borderBottomLeftRadius, style.cornerShape],
      stripCorners: [stripStyle.borderTopLeftRadius, stripStyle.borderTopRightRadius,
        stripStyle.borderBottomRightRadius, stripStyle.borderBottomLeftRadius],
      clipPath: style.clipPath,
    };
  })()`);
  await waitFor(`${todoStrip}?.getAttribute('aria-expanded') === 'false'`);
  for (const [width, theme, motion] of [[640, 'light', 'no-preference'], [360, 'dark', 'reduce']]) {
    await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: motion }] });
    await evaluate(`Object.assign(document.querySelector('.preview-chat').style, { minWidth: '0', flex: '0 0 ${width}px' });
      document.documentElement.dataset.theme = '${theme}'`);
    await waitFor(`document.querySelector('.preview-chat').clientWidth === ${width} && !document.querySelector('.composer-stage').getAnimations().length`);
    await evaluate(`(() => {
      const chat = document.querySelector('.chat-messages');
      chat.scrollTop = ${width === 640 ? 'chat.scrollHeight' : '(chat.scrollHeight - chat.clientHeight) / 2'};
      ${todoStrip}.focus({ preventScroll: true });
    })()`);
    await waitForLayout();
    const collapsed = await readTodoLayout();
    assert.ok(collapsed.scrollTop > 0 && parseFloat(collapsed.corners[0]) > 0);
    assert.deepEqual(collapsed.stripCorners, Array(4).fill(collapsed.corners[0]), 'all strip corners follow the card radius');

    await pressKey('Enter', 13, '\r');
    await waitFor(`${todoStrip}.getAttribute('aria-expanded') === 'true' && ${todoDetail}`);
    await waitForLayout();
    assert.deepEqual(await readTodoLayout(), collapsed, `opening progress preserves transcript, dock and corners at ${width}px`);
    if (motion === 'reduce') {
      assert.equal(await evaluate("document.querySelector('.task-panel').getAnimations({ subtree: true }).length"), 0);
    }
    // On software-rendered frames the compositor can still be translating
    // the card after Vue has removed its enter class. Test the settled bounds.
    await waitFor(`!document.querySelector('.task-panel .todo-float-enter-active') && !${todoDetail}.getAnimations().length`);
    assert.deepEqual(await evaluate(`(() => {
      const style = getComputedStyle(${todoDetail});
      return [style.borderTopLeftRadius, style.borderTopRightRadius, style.borderBottomRightRadius, style.borderBottomLeftRadius];
    })()`), collapsed.stripCorners, 'the detail uses the same corner radius as the strip');
    assert.ok(await evaluate(`(() => {
      const detail = ${todoDetail};
      const bounds = detail.getBoundingClientRect();
      const chat = document.querySelector('.chat-messages').getBoundingClientRect();
      const stream = document.querySelector('.message-stream').getBoundingClientRect();
      const x = bounds.left + bounds.width / 2;
      const y = bounds.top + bounds.height / 2;
      return bounds.bottom <= ${todoStrip}.getBoundingClientRect().top + 1 &&
        bounds.left >= chat.left && bounds.right <= chat.right &&
        y > Math.max(chat.top, stream.top) && y < Math.min(chat.bottom, stream.bottom) &&
        detail.contains(document.elementFromPoint(x, y)) && document.activeElement === ${todoStrip};
    })()`), `progress opens above the fixed strip and is hit-testable over the transcript at ${width}px`);

    await pressKey('Enter', 13, '\r');
    await waitFor(`${todoStrip}.getAttribute('aria-expanded') === 'false'`);
    await waitForLayout();
    assert.deepEqual(await readTodoLayout(), collapsed, `closing animation preserves transcript, dock and corners at ${width}px`);
    await waitFor(`!${todoDetail} && ${todoStrip}.getAttribute('aria-expanded') === 'false'`);
    assert.deepEqual(await readTodoLayout(), collapsed, `closing progress preserves transcript, dock and corners at ${width}px`);

    const editor = "document.querySelector('.chat-input textarea')";
    await evaluate(`${editor}.focus({ preventScroll: true })`);
    await waitFor("document.querySelector('.input-actions').offsetHeight === 44");
    await waitForLayout();
    const single = await readTodoLayout();
    await evaluate(`(() => {
      const chat = document.querySelector('.chat-messages');
      const last = chat.querySelector('[data-message-id=m6]');
      const frames = window.draftFrames = [];
      function sample() {
        frames.push([chat.scrollTop, last.getBoundingClientRect().top, getComputedStyle(chat).paddingBottom, chat.scrollHeight]);
        window.draftFrame = requestAnimationFrame(sample);
      }
      sample();
    })()`);
    await call('Input.insertText', { text: width === 640 ? '第一行\n第二行\n第三行\n第四行' : '自动换行的长草稿'.repeat(32) });
    await waitFor(`${editor}.offsetHeight > 40 && !${editor}.getAnimations().length`);
    await call('Input.insertText', { text: '。' });
    await waitForLayout();
    const multi = await readTodoLayout();
    const frames = await evaluate('cancelAnimationFrame(window.draftFrame); window.draftFrames');
    assert.ok(multi.composerTop < single.composerTop && multi.stripTop < single.stripTop);
    for (const [top, last, padding] of frames) {
      assert.deepEqual([top, last, padding], [single.scrollTop, single.lastMessageTop, frames[0][2]],
        `wrapping must not move messages or resize the viewport at ${width}px`);
    }
    assert.ok(new Set(frames.map(frame => frame[3])).size <= 2, 'extra scroll space changes once, outside the height animation');
    if (width === 360) {
      const jump = "document.querySelector('.return-bottom-button')";
      assert.ok(await evaluate(`${jump}.getBoundingClientRect().bottom <= ${todoStrip}.getBoundingClientRect().top`));
      await clickElement(jump, false);
    } else {
      await evaluate("document.querySelector('.chat-messages').scrollTop = document.querySelector('.chat-messages').scrollHeight");
    }
    await waitFor(`document.querySelector('.message-stream').getBoundingClientRect().bottom <= ${todoStrip}.getBoundingClientRect().top`);
    await evaluate(`${editor}.focus({ preventScroll: true }); ${editor}.select()`);
    await pressKey('Backspace', 8);
    await waitFor(`!${editor}.value && ${editor}.offsetHeight === 20`);
    await evaluate(`${editor}.blur()`);
    await waitFor("document.querySelector('.chat-input').dataset.composerState === 'compact' && !document.querySelector('.composer-stage').getAnimations().length");
    assert.equal((await readTodoLayout()).scrollHeight, single.scrollHeight, 'clearing a draft releases the extra scroll space');
  }
  await call('Emulation.setEmulatedMedia', { features: [] });
  console.log('Todo progress and composer: floating detail, stable transcript during wrapping, return to bottom and reduced motion passed');

  await call('Page.navigate', { url: `http://127.0.0.1:${port}/preview-chat.html?busy=1&ask=1` });
  await waitFor("document.querySelector('.task-panel .ask-strip[aria-expanded=true]') && document.querySelector('.task-panel .todo-strip[aria-expanded=false]') && document.querySelectorAll('.task-panel .ask-custom-input').length === 3");
  assert.equal(await evaluate("document.querySelectorAll('.task-panel').length"), 1);
  const checkTaskLayout = async (narrow) => {
    const layout = await evaluate(`(() => {
      const panel = document.querySelector('.task-panel');
      const card = panel.getBoundingClientRect();
      const ask = panel.querySelector('.ask-strip').getBoundingClientRect();
      const todo = panel.querySelector('.todo-strip').getBoundingClientRect();
      const chat = document.querySelector('.preview-chat').getBoundingClientRect();
      const composer = document.querySelector('.composer-stage').getBoundingClientRect();
      const pixel = document.createElement('canvas').getContext('2d');
      pixel.fillStyle = getComputedStyle(panel).backgroundColor;
      pixel.fillRect(0, 0, 1, 1);
      return {
        opaque: pixel.getImageData(0, 0, 1, 1).data[3] === 255,
        oneRow: ask.width > 0 && todo.width > 0 && Math.abs(ask.top - todo.top) < 1 &&
          Math.abs(ask.bottom - todo.bottom) < 1 && (ask.right <= todo.left || todo.right <= ask.left),
        fits: card.left >= chat.left && card.right <= chat.right && panel.scrollWidth <= panel.clientWidth + 1,
        aligned: Math.abs(card.left - composer.left) < 1 && Math.abs(card.right - composer.right) < 1,
      };
    })()`);
    assert.deepEqual(layout, { opaque: true, oneRow: true, fits: true, aligned: true },
      `questions and progress share an opaque row aligned with the composer in ${narrow ? 'a 360px' : 'a wide'} chat`);
  };
  await checkTaskLayout(false);

  // Answer different questions so the custom answer does not replace the option.
  const firstOption = "document.querySelector('.task-panel .ask-option')";
  const secondInput = "document.querySelectorAll('.task-panel .ask-custom-input')[1]";
  await clickElement(firstOption);
  await waitFor(`${firstOption}.classList.contains('active')`);
  await clickElement(secondInput);
  await waitFor(`document.activeElement === ${secondInput}`);
  await call('Input.insertText', { text: '保留这份草稿' });
  await waitFor(`${secondInput}.value === '保留这份草稿'`);

  const toggleTaskDetail = async (strip, expanded) => {
    await clickElement(`document.querySelector('.task-panel .${strip}-strip')`, false);
    await waitFor(`document.querySelector('.task-panel .ask-strip[aria-expanded=${expanded === 'ask'}]') &&
      document.querySelector('.task-panel .todo-strip[aria-expanded=${expanded === 'todo'}]')`);
    const visibleDetails = `[...document.querySelectorAll('.task-panel .task-detail')]
      .filter(e => e.offsetHeight > 0).map(e => e.closest('section').classList[0].split('-')[0])`;
    // Inspect layout before the exiting detail has finished its transition.
    if (expanded) assert.deepEqual(await evaluate(visibleDetails), [expanded], 'switching never stacks two details');
    await waitFor("!document.querySelector('.task-panel :is(.task-expand-enter-active, .task-expand-leave-active, .todo-float-enter-active, .todo-float-leave-active)')");
    assert.deepEqual(await evaluate(visibleDetails), expanded ? [expanded] : []);
    if (!expanded) assert.ok(await evaluate("Math.abs(document.querySelector('.task-panel').offsetHeight - document.querySelector('.task-panel .ask-strip').offsetHeight) <= 1"), 'collapse leaves only the controls');
  };
  await toggleTaskDetail('todo', 'todo');
  await toggleTaskDetail('ask', 'ask');
  await toggleTaskDetail('ask', null);
  await toggleTaskDetail('ask', 'ask');
  assert.ok(await evaluate(`${firstOption}.classList.contains('active') && ${secondInput}.value === '保留这份草稿'`),
    'switching and collapsing preserve the selected option and the other question’s draft');

  await evaluate("Object.assign(document.querySelector('.preview-chat').style, { minWidth: '0', flex: '0 0 360px' })");
  await waitFor("document.querySelector('.preview-chat').clientWidth === 360 && !document.querySelector('.composer-stage').getAnimations().length");
  await checkTaskLayout(true);
  assert.ok(await evaluate(`(() => {
    const scroll = document.querySelector('.task-panel .ask-scroll');
    scroll.scrollTop = scroll.scrollHeight;
    return ['auto', 'scroll'].includes(getComputedStyle(scroll).overflowY) && scroll.scrollTop > 0;
  })()`), 'all questions are reachable by scrolling inside the narrow panel');
  await call('Page.navigate', { url: 'http://127.0.0.1:' + port + '/preview-chat.html?busy=1&auth=1&sudo=1&ask=1' });
  await waitFor("document.querySelector('.auth-strip[aria-expanded=true]') && document.querySelector('.auth-btn.allow')");
  await evaluate("Object.assign(document.querySelector('.preview-chat').style, { minWidth: '0', flex: '0 0 360px' })");
  await waitFor("document.querySelector('.preview-chat').clientWidth === 360 && !document.querySelector('.composer-stage').getAnimations().length");
  await checkTaskLayout(true);
  assert.ok(await evaluate(`(() => {
    const strips = [...document.querySelectorAll('.task-strip')];
    return strips.length === 4 && strips.every((strip) =>
      strip.offsetTop === strips[0].offsetTop && strip.offsetWidth > 30 && strip.scrollWidth <= strip.clientWidth + 1);
  })()`), 'approval, password, questions and progress fit in one narrow row');
  await toggleTaskDetail('sudo', 'sudo');
  assert.ok(await evaluate("document.querySelector('.sudo-password-input').type === 'password' && document.querySelector('.sudo-btn.confirm').disabled"));
  await toggleTaskDetail('ask', 'ask');
  await toggleTaskDetail('auth', 'auth');
  assert.ok(await evaluate("document.querySelector('.auth-strip-count').textContent === '2' && document.querySelector('.auth-btn.deny')"));
  await waitFor("document.querySelector('.message-stream').getBoundingClientRect().bottom <= document.querySelector('.task-panel').getBoundingClientRect().top");
  console.log('Task panel: shared control row, approval priority, exclusive details, retained drafts and narrow scrolling passed');
  if (process.argv.includes('--through-attention-panel')) break browserTests;
  await evaluate("localStorage.setItem('the-world:locale-preference', JSON.stringify('zh-CN'))");
  await call('Page.navigate', { url: 'http://127.0.0.1:' + port + '/preview-chat.html?subagents=1' });
  const agentElement = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
  const clickAgent = selector => clickElement(agentElement(selector));
  const captureAgents = async name => {
    if (!process.argv.includes('--screenshots')) return;
    await pause(250);
    const clip = await evaluate("(() => { const { x, y, height } = document.querySelector('.preview-chat').getBoundingClientRect(); return { x,y,width:innerWidth-x,height,scale:1 } })()");
    const shot = await call('Page.captureScreenshot', { format: 'png', clip });
    await fs.writeFile('/tmp/worldbase-workspace-agents-' + name + '.png', Buffer.from(shot.data, 'base64'));
  };
  const noAgentTranscript = async () => {
    assert.ok(await evaluate("!document.querySelector('.preview-chat :is(.task-workspace,.agent-thread,.subagent-item,.task-result)')"));
    assert.ok(await evaluate("!['主要开销来自','spawn_subagents'].some(text => document.querySelector('.message-stream').textContent.includes(text))"));
    assert.ok(await evaluate("!document.querySelector('.chat-input [class*=subagent],.chat-input [aria-label*=子智能体],.auth-strip,.ask-strip')"));
  };
  await waitFor("document.querySelector('.subagent-delegation[data-state=running]')");
  await waitForLayout();
  assert.ok(await evaluate("!document.querySelector('.header-agent-picker,.workspace-agents-link,.header-agent-badge .provider-dropdown-trigger')"), 'header keeps the plain agent badge without the agent switcher or subagent chip');
  assert.ok(await evaluate("!document.querySelector('.workspace-panel,.task-workspace')"), 'delegation is visible without opening the workspace');
  assert.ok(await evaluate("document.querySelector('.delegation-summary .delegation-title')?.textContent.includes('派出 4 个子智能体')"));
  assert.ok(await evaluate("document.querySelector('.delegation-status')?.textContent.includes('3 个运行中') && document.querySelector('.delegation-status').textContent.includes('已完成 1/4')"));
  assert.equal(await evaluate("document.querySelectorAll('.delegation-avatars .subagent-avatar').length"), 4);
  assert.ok(await evaluate("[...document.querySelectorAll('.delegation-avatars .subagent-avatar-face')].every(el => el.tagName.toLowerCase() === 'svg' && el.childElementCount > 0 && el.textContent.trim() === '')"), 'dispatched agents show SVG avatars');
  assert.ok(await evaluate("(() => { const names = document.querySelector('.delegation-names')?.textContent.split('、').map(name => name.trim()) || []; return names.length === 4 && new Set(names).size === 4 && names.every(Boolean) })()"), 'each agent gets a unique cute name');
  assert.ok(await evaluate("!document.querySelector('.delegation-task,.delegation-body')"), 'details stay collapsed until requested');
  assert.ok(await evaluate("!['核对方向键','定位长列表'].some(text => document.querySelector('.message-stream').textContent.includes(text))"), 'collapsed card does not leak task details');
  await noAgentTranscript();
  await captureAgents('closed');
  await clickAgent('.chat-input textarea');
  await waitFor("!document.querySelector('.composer-stage').getAnimations().length && document.querySelector('.chat-input').dataset.composerState === 'focused'");
  await call('Input.insertText', {text:'保留这段草稿'});
  await evaluate("window.__subagentPreview.attention()");
  await waitFor("document.querySelector('.subagent-delegation[data-state=reviewing]')");
  await waitFor("document.querySelector('.delegation-status')?.textContent.includes('1 个审核中')");
  assert.ok(await evaluate("['1 个运行中','1 个排队中','1 个失败'].every(text => document.querySelector('.delegation-status').textContent.includes(text))"), 'status summary reports active, failed and queued counts');
  assert.ok(await evaluate("document.activeElement.matches('.chat-input textarea') && !document.querySelector('.task-workspace,.workspace-panel')"), 'progress must not steal focus or open the split');
  await captureAgents('focused');
  await evaluate("document.querySelector('.delegation-summary').focus()");
  await pressKey('Enter', 13, '\r');
  await waitFor("document.querySelectorAll('.delegation-task').length === 5");
  assert.equal(await evaluate("document.querySelector('.delegation-summary').getAttribute('aria-expanded')"), 'true');
  await waitForLayout();
  assert.equal(await evaluate("document.querySelectorAll('.delegation-task[data-status=running]').length"), 1);
  assert.equal(await evaluate("document.querySelectorAll('.delegation-task[data-status=reviewing]').length"), 1);
  assert.equal(await evaluate("document.querySelectorAll('.delegation-task[data-status=failed]').length"), 1);
  assert.equal(await evaluate("document.querySelectorAll('.delegation-task[data-status=completed]').length"), 1);
  assert.equal(await evaluate("document.querySelectorAll('.delegation-task[data-status=queued]').length"), 1);
  assert.ok(await evaluate("[...document.querySelectorAll('.delegation-task')].every(row => { const face = row.querySelector('.subagent-avatar .subagent-avatar-face'); return face?.tagName.toLowerCase() === 'svg' && face.childElementCount > 0 && row.querySelector('.delegation-task-name')?.textContent.trim() && row.querySelector('.delegation-task-desc')?.textContent.trim() })"), 'expanded rows show SVG avatar, name and task');
  assert.ok(await evaluate("(() => { const line = document.querySelector('.delegation-names').textContent; return [...document.querySelectorAll('.delegation-task-name')].every(el => line.includes(el.textContent.trim())) })()"), 'collapsed names match expanded agents');
  await noAgentTranscript();
  await captureAgents('delegation');
  await evaluate("document.querySelector('.delegation-open-workspace').focus()");
  await pressKey('Enter', 13, '\r');
  await waitFor("document.querySelectorAll('.workspace-panel .subagent-item').length === 5 && document.activeElement.matches('.subagent-item[data-status=running]')");
  await waitForLayout();
  await noAgentTranscript();
  assert.equal(await evaluate("document.querySelectorAll('.task-workspace [data-section=active] .subagent-item').length"), 3);
  assert.equal(await evaluate("document.querySelectorAll('.task-workspace [data-section=done] .subagent-item').length"), 2);
  assert.ok(await evaluate("[...document.querySelectorAll('.subagent-item')].every(row => { const face = row.querySelector('.subagent-avatar .subagent-avatar-face'); return face?.tagName.toLowerCase() === 'svg' && face.childElementCount > 0 && row.querySelector('.agent-name')?.textContent.trim() && row.querySelector('.agent-task')?.textContent.trim() })"), 'workspace rows keep SVG avatar, name and task');
  assert.ok(await evaluate("!document.querySelector('.task-stop, .agents-search, .workspace-agents-link')"));
  await pressKey('ArrowDown', 40);
  await waitFor("document.activeElement.matches('.subagent-item[data-status=reviewing]')");
  await pressKey('End', 35);
  await waitFor("document.activeElement.matches('.subagent-item[data-status=failed]')");
  await pressKey('Home', 36);
  await waitFor("document.activeElement.matches('.subagent-item[data-status=running]')");
  await captureAgents('overview');
  const runningName = await evaluate("document.activeElement.querySelector('.agent-name')?.textContent.trim()");
  await pressKey('Enter', 13, '\r');
  await waitFor("document.querySelector('.agent-thread[data-status=running] .task-steer')");
  assert.equal(await evaluate("document.querySelector('.agent-thread .thread-agent-name')?.textContent.trim()"), runningName);
  assert.ok(await evaluate("(() => { const face = document.querySelector('.agent-thread .subagent-avatar .subagent-avatar-face'); return face?.tagName.toLowerCase() === 'svg' && face.childElementCount > 0 && document.querySelector('.agent-thread .task-title')?.textContent.includes(document.querySelector('.agent-thread .thread-agent-name').textContent.trim()) })()"), 'thread header shows the SVG agent avatar, name and task');
  assert.ok(await evaluate("document.querySelector('.agent-thread .task-prompt .task-prompt-text')?.textContent.includes('为设置页大表格实现虚拟滚动')"), 'thread shows the task the subagent received');
  assert.ok(await evaluate("document.querySelectorAll('.agent-thread .task-process .task-step[data-kind=tool]').length === 3"), 'thread lists the execution process as collapsible call bars');
  assert.ok(await evaluate("(() => { const bars = [...document.querySelectorAll('.agent-thread .task-process .task-step')]; return bars.every(bar => bar.querySelector('.execution-summary .execution-title')?.textContent.trim()) && bars[0].textContent.includes('src/components/SettingsTable.vue:40') && bars.some(bar => bar.classList.contains('running')) })()"), 'process bars show tool actions, targets and running state');
  await clickAgent('.agent-thread .task-step[data-kind=tool] .execution-summary');
  await waitFor("document.querySelector('.agent-thread .task-step[data-kind=tool] .execution-body')");
  assert.ok(await evaluate("document.querySelector('.agent-thread .task-step[data-kind=tool] .execution-body')?.textContent.includes('read_workspace_file')"), 'expanded call bar shows tool details');
  await clickAgent('.agent-thread .task-step[data-kind=tool] .execution-summary');
  await waitFor("!document.querySelector('.agent-thread .task-step .execution-body')");
  await clickAgent('.task-steer');
  await waitFor("document.activeElement.matches('.task-instruction .chat-input textarea')");
  await call('Input.insertText', { text: '先保留键盘导航' });
  await clickAgent('.thread-next');
  await waitFor("document.querySelector('.agent-thread[data-status=reviewing] .task-status')?.textContent.includes('主智能体审核中')");
  await captureAgents('review');
  await clickAgent('.thread-prev');
  await waitFor("document.querySelector('.task-instruction .chat-input textarea')?.value === '先保留键盘导航'");
  await clickAgent('.workspace-panel-close');
  await waitFor("document.querySelector('.subagent-delegation') && !document.querySelector('.workspace-panel')");
  await clickAgent('.delegation-task[data-status=running]');
  await waitFor("document.querySelector('.task-instruction .chat-input textarea')?.value === '先保留键盘导航' && !document.querySelector('.workspace-drawer-enter-active')");
  await clickAgent('.task-instruction .chat-input textarea');
  await waitFor("document.activeElement.matches('.task-instruction .chat-input textarea')");
  await pressKey('Enter', 13, '\r');
  await waitFor("document.querySelector('.task-note[role=status]')");
  await waitFor("!document.querySelector('.task-note[role=status]')");
  await waitFor("document.querySelector('.task-step[data-kind=instruction]')?.textContent.includes('先保留键盘导航')");
  await captureAgents('instruction');
  await clickAgent('.thread-back');
  await waitFor("document.activeElement.matches('.subagent-item[data-status=running]')");
  await clickAgent('.subagent-item[data-status=queued]');
  await clickAgent('.task-stop');
  await waitFor("document.querySelector('.confirm-stop')");
  await pressKey('Escape', 27);
  await waitFor("!document.querySelector('.confirm-stop') && document.querySelector('.agent-thread[data-status=queued]')");
  await clickAgent('.task-stop');
  await clickAgent('.confirm-stop');
  await waitFor("document.querySelector('.agent-thread[data-status=cancelled]')");
  await clickAgent('.thread-back');
  await waitFor("document.querySelector('.subagent-item[data-status=running]') && document.querySelector('.subagent-item[data-status=cancelled]')");
  await clickAgent('.subagent-item[data-status=completed]');
  await waitFor("document.querySelector('.task-result strong')?.textContent === '重复测量行高'");
  await captureAgents('result');
  assert.ok(await evaluate("document.querySelector('.agent-thread .task-prompt-text')?.textContent.includes('请分析设置页大表格在滚动时卡顿的原因')"), 'completed thread keeps the received task');
  assert.ok(await evaluate("document.querySelectorAll('.agent-thread .task-step[data-kind=tool]').length === 4 && document.querySelectorAll('.agent-thread .task-step.completed').length === 4"), 'completed thread keeps its recorded execution process');
  assert.ok(await evaluate("[...document.querySelectorAll('.agent-thread .task-step .execution-meta')].some(meta => /\\d/.test(meta.textContent))"), 'completed process bars show step durations');
  await clickAgent('.quote-result');
  await waitFor("document.querySelector('.chat-input .quote-tag-chip')?.textContent.includes('定位长列表')");
  assert.ok(await evaluate("document.querySelector('.chat-input textarea').value.trim() === '保留这段草稿'"));
  await clickAgent('.thread-back');
  await clickAgent('.subagent-item[data-status=failed]');
  await clickAgent('.retry-task');
  await waitFor("['保留这段草稿','对比改动前后的首屏性能'].every(term => document.querySelector('.chat-input textarea').value.includes(term))");
  await clickAgent('.thread-back');
  await evaluate("window.__subagentPreview.handoff(); window.__subagentPreview.more(); document.documentElement.dataset.theme = 'dark'");
  await waitFor("document.querySelector('.subagent-item[data-status=handoff] .agent-hint')?.textContent.includes('交回主智能体')");
  await waitFor("document.querySelector('.agent-filter')");
  await clickAgent('.agent-filter');
  await waitFor("document.querySelectorAll('[data-section=done] .subagent-item').length === 2");
  await clickAgent('.subagent-item[data-status=handoff]');
  await waitFor("document.querySelector('.agent-thread[data-status=handoff] .task-details')");
  assert.ok(await evaluate("!document.querySelector('.agent-thread :is(.task-actions, .retry-task), .auth-strip, .ask-strip')"));
  await clickAgent('.thread-back');
  await clickAgent('.agents-search input');
  await call('Input.insertText', { text: '键盘导航' });
  await waitFor("document.querySelectorAll('.subagent-item').length === 1");
  await pressKey('ArrowDown', 40);
  await waitFor("document.activeElement.matches('.subagent-item[data-status=running]')");
  await pressKey('ArrowUp', 38);
  await waitFor("document.activeElement.matches('.agents-search input')");
  await pressKey('Escape', 27);
  await waitFor("document.querySelectorAll('.subagent-item').length === 12");
  await evaluate("document.querySelector('.workspace-resize-handle').focus()");
  await pressKey('Home', 36);
  await waitFor("document.querySelector('.task-workspace').clientWidth === 300");
  assert.equal(await evaluate("document.querySelectorAll('.agents-search svg').length"), 1);
  await waitForLayout();
  assert.ok(await evaluate("[...document.querySelectorAll('.subagent-item,.agent-group,.agents-list,.task-workspace')].every(el=>el.scrollWidth <= el.clientWidth+1)"), 'narrow task navigation should fit');
  assert.equal(await evaluate("document.querySelectorAll('.chat-input .quote-tag-chip').length"), 1);
  await captureAgents('compact');
  await clickAgent('.subagent-item[data-status=running]');
  await waitFor("document.querySelector('.agent-thread[data-status=running]')");
  await clickAgent('.task-steer');
  await waitFor("document.activeElement.matches('.task-instruction .chat-input textarea')");
  assert.ok(await evaluate("[...document.querySelectorAll('.agent-thread,.thread-content,.thread-nav,.task-instruction')].every(el => el.scrollWidth <= el.clientWidth + 1)"));
  await pressKey('Escape', 27);
  await waitFor("document.activeElement.matches('.task-steer')");
  await pressKey('Escape', 27);
  await waitFor("document.activeElement.matches('.subagent-item[data-status=running]')");
  await noAgentTranscript();
  await call('Page.navigate', { url: 'http://127.0.0.1:' + port + '/preview-chat.html?subagents=1&complete=1' });
  await waitFor("document.querySelector('.message-row.assistant .subagent-delegation[data-state=running]')");
  assert.ok(await evaluate("Boolean(document.querySelector('.message-item[data-message-id=answer] .message-row.assistant .message-author'))"), 'a delegation-only turn keeps its speaker row and card in the stream');
  assert.equal(await evaluate("document.querySelectorAll('.message-stream .subagent-delegation').length"), 1);
  await evaluate("window.__subagentPreview.complete()");
  await waitFor("document.querySelector('.message-row.assistant')?.textContent.includes('已通过回归测试')");
  await waitFor("document.querySelector('.subagent-delegation[data-state=completed]')");
  assert.ok(await evaluate("document.querySelector('.delegation-status')?.textContent.includes('已完成 4/4')"));
  await clickAgent('.header-workspace-toggle');
  await waitFor("document.querySelectorAll('[data-section=done] .subagent-item').length === 4");
  assert.ok(await evaluate("!document.querySelector('.task-actions,.agent-group[data-section=active]')"));
  await captureAgents('complete');
  await noAgentTranscript();
  // Opening a conversation with existing work must neither steal the tab
  // nor duplicate workspace content in the message stream.
  await call('Page.navigate', { url: 'http://127.0.0.1:' + port + '/preview-chat.html?subagents=1&withDiff=1' });
  await waitFor("document.querySelector('.workspace-tab.active[data-kind=coding-diff]') && document.querySelector('.workspace-task-count') && document.querySelector('.subagent-delegation[data-state=running]') && !document.querySelector('.task-workspace,.workspace-drawer-enter-active')");
  assert.ok(await evaluate("!document.querySelector('.workspace-agents-link')"), 'the header has no subagent shortcut');
  const fileActionsFit = () => evaluate("document.querySelectorAll('.active-file-actions .file-action').length === 3 && [...document.querySelectorAll('.active-file-actions .file-action')].every(el => el.scrollWidth <= el.clientWidth+1)");
  assert.ok(await fileActionsFit());
  await captureAgents('background');
  await evaluate("document.querySelector('.workspace-resize-handle').focus()");
  await pressKey('Home', 36);
  await waitFor("document.querySelector('.workspace-tab.active[data-kind=coding-diff]').clientWidth > 0 && document.querySelector('.subagent-delegation[data-state=running]')");
  assert.ok(await fileActionsFit(), 'diff toolbar labels must fit alongside the background task tab');
  await clickAgent('.delegation-summary');
  await waitFor("document.querySelectorAll('.delegation-task').length === 4");
  await clickAgent('.delegation-open-workspace');
  await waitFor("document.querySelector('.workspace-tab.active[data-kind=subagents]') && document.querySelectorAll('.task-workspace .subagent-item').length === 4");
  await clickAgent('.workspace-tab.active .workspace-tab-close');
  await waitFor("document.querySelector('.workspace-tab.active[data-kind=coding-diff]') && document.querySelector('.subagent-delegation') && !document.querySelector('.task-workspace')");
  await noAgentTranscript();
  console.log('Subagents: body delegation cards, avatars and names, workspace focus, thread navigation, instructions, stops, search, review, return, background tabs and drafts passed');
  if (process.argv.includes('--through-subagents')) break browserTests;

  await call("Page.navigate", {
    url: `http://127.0.0.1:${port}/tests/ui/business.html`,
  });
  await waitFor("Boolean(window.__businessTest)");
  await waitFor("document.documentElement.dataset.theme === 'light'");
  assert.equal(
    await evaluate("document.querySelectorAll('[data-variant=custom]').length"),
    0,
  );
  const settingsItem = '.cat-item:not([inert] *)';
  const settingsLink = category => `document.querySelector('${settingsItem}[data-category="${category}"]')`;
  const settingsSearch = "document.querySelector('.nav-search input')";
  // Click only once a disclosure has reached its final position. Its controls
  // mount before the opening animation has made them visible.
  const waitForSection = id => waitFor(`document.querySelector('.gs-entry.is-open [data-section="${id}"]')
    && !document.querySelector('.gs-expand-enter-active, .gs-expand-leave-active')`);
  const settingsGroup = key => `document.querySelector('.nav-section[data-group="${key}"] .group-heading')`;
  const allSettingsToggle = "document.querySelector('.cat-nav .toggle-all')";
  const settingsCategories = `[...document.querySelectorAll('${settingsItem}')].map(item => item.dataset.category)`;
  const groupHeights = "[...document.querySelectorAll('.group-heading')].map(button => button.offsetHeight)";
  await waitFor(`${settingsCategories}.length === 4 && document.querySelectorAll('.gs-nav-summary').length === 8`);
  assert.deepEqual(await evaluate(settingsCategories), ['connect', 'general', 'providers', 'agent-workspace']);
  assert.equal(await evaluate("document.querySelectorAll('.group-heading[title][aria-description]').length"), 5);
  const closedHeights = await evaluate(groupHeights);
  assert.deepEqual(closedHeights, Array(5).fill(await evaluate(`${settingsLink('general')}.offsetHeight`)));
  const captureSettings = async name => {
    if (!process.argv.includes("--screenshots")) return;
    await pause(220);
    const shot = await call('Page.captureScreenshot', { format: 'png' });
    await fs.writeFile('/tmp/worldbase-settings-' + name + '.png', Buffer.from(shot.data, 'base64'));
  };
  await captureSettings('overview');
  await evaluate(`(async () => {
    const { appUpdateState } = await import('/src/renderer/utils/app-update-state.ts');
    const state = { status: 'update_available', currentVersion: '1.7.20', latestVersion: '1.8.0',
      asset: { kind: 'installer' }, platform: 'darwin',
      notes: { zh: ['查看[发布说明](https://example.test/release)'], en: [] } };
    appUpdateState.state.value = state;
    window.__updateChecks = 0;
    window.__updateListeners = 0;
    Object.assign(window.electronAPI, {
      getAboutInfo: async () => ({ productName: 'WorldBase', version: state.currentVersion, platform: state.platform }),
      getAppUpdateState: async () => state,
      checkAppUpdate: async () => { window.__updateChecks++; return state },
      onAppUpdateStateChanged: () => { window.__updateListeners++; return () => { window.__updateListeners-- } }
    });
  })()`);
  await waitFor("document.querySelector('[data-category=general] .cat-update-dot') && document.querySelector('[data-section=about] .gs-update-dot')");
  assert.equal(await evaluate("document.querySelectorAll('[data-group=system] .cat-update-dot, .au-root').length"), 0);
  await clickElement(settingsSearch);
  await call('Input.insertText', { text: '检查更新' });
  await waitFor("document.querySelector('.cat-item.highlighted[data-category=general][data-section=about] .cat-update-dot')");
  await pressKey('Enter', 13);
  await waitFor("document.querySelector('.gs-nav-item.active[data-section=about]') && document.querySelector('.au-version')?.textContent.includes('1.7.20')");
  await waitForSection('about');
  await clickElement("document.querySelector('.au-release-body a')");
  await waitFor("window.__businessTest.openedSettingsLink() === 'https://example.test/release'");
  await clickElement("document.querySelector('.au-check')");
  await waitFor("window.__updateChecks === 1 && window.__updateListeners === 1");
  await captureSettings('about');
  await evaluate("document.querySelector('.settings-root').style.width = '430px'");
  await waitFor("document.querySelector('.settings-root.compact')");
  assert.ok(await evaluate("[...document.querySelectorAll('.gs-nav-list, .gs-detail, .au-root')].every(el => el.scrollWidth <= el.clientWidth + 1)"));
  await captureSettings('about-compact');
  await evaluate("document.querySelector('.settings-root').style.removeProperty('width')");
  await waitFor("document.querySelector('.settings-root:not(.compact)')");
  await clickElement("document.querySelector('.gs-nav-item[data-section=font]')");
  await waitFor("!document.querySelector('.au-root') && window.__updateListeners === 0");
  await evaluate("window.__businessTest.category('about')");
  await waitFor("document.querySelector('[data-page=general] .au-version')?.textContent.includes('1.7.20')");
  await clickElement(settingsSearch);
  await call('Input.insertText', { text: '子智能体' });
  await waitFor("document.querySelector('.cat-item.highlighted[data-category=general][data-section=execution]')");
  await pressKey('Enter', 13);
  const modeTrigger = "document.querySelector('.gs-subagents [role=combobox]')";
  await waitFor(modeTrigger + "?.textContent.includes('自动')");
  await waitForSection('execution');
  assert.equal(await evaluate("document.querySelector('.gs-subagents .gs-control-hint').textContent.trim()"),
    '主控 AI 按需选择内置或本机成员。本轮本机派工最多向你确认一次。');
  assert.equal(await evaluate("window.__businessWrites.length"), 0);
  await captureSettings('tasks');
  await clickElement(modeTrigger);
  await waitFor("document.querySelector('[role=listbox] [role=option]')");
  await clickElement("Array.from(document.querySelectorAll('[role=option]')).find(el=>el.textContent.includes('优先并行'))");
  await waitFor("window.__businessWrites.at(-1)?.subagents?.mode === 'parallel'");
  await waitFor("!document.querySelector('[role=listbox]') && getComputedStyle(document.body).pointerEvents !== 'none'");
  await clickElement("document.querySelector('.gs-limit-disclosure')");
  await waitFor("document.querySelector('.gs-subagent-limit [data-stepper] button:last-child')");
  await clickElement("document.querySelector('.gs-subagent-limit [data-stepper] button:last-child')");
  await waitFor("window.__businessWrites.at(-1)?.subagents?.maxParallel === 5");
  assert.deepEqual(await evaluate("window.__businessWrites.at(-1)"), { notifyOnTaskComplete:true, enableAiLogging:false, subagents:{ mode:'parallel', maxParallel:5 } });
  await clickElement("document.querySelector('.gs-shared-limit [role=switch]')");
  await waitFor("window.__businessWrites.at(-1)?.subagents?.sharedMaxParallel === 5");
  await evaluate("(()=>{const el=document.querySelector('.gs-shared-limit input[type=number]'); el.value='36'; el.dispatchEvent(new Event('change',{bubbles:true}))})()");
  await waitFor("window.__businessWrites.at(-1)?.subagents?.sharedMaxParallel === 36");
  assert.equal(await evaluate("window.__businessWrites.at(-1).subagents.maxParallel"), 5);
  await captureSettings('parallel');
  await evaluate("document.querySelector('.settings-root').style.width = '430px'");
  await waitFor("document.querySelector('.settings-root.compact')");
  assert.ok(await evaluate("[...document.querySelectorAll('.gs-subagents,.gs-subagent-limit,.gs-detail')].every(el => el.scrollWidth <= el.clientWidth + 1)"));
  await captureSettings('parallel-compact');
  await clickElement("document.querySelector('.gs-shared-limit [role=switch]')");
  await waitFor("!('sharedMaxParallel' in window.__businessWrites.at(-1).subagents)");
  await evaluate("document.querySelector('.settings-root').style.removeProperty('width')");
  await waitFor("document.querySelector('.settings-root:not(.compact)')");
  await clickElement(modeTrigger);
  await waitFor("document.querySelector('[role=listbox] [role=option]')");
  await clickElement("Array.from(document.querySelectorAll('[role=option]')).find(el=>el.textContent.includes('关闭'))");
  await waitFor("window.__businessWrites.at(-1)?.subagents?.mode === 'off' && !document.querySelector('.gs-limit-disclosure, .gs-subagent-limit')");
  await evaluate("window.__businessWrites.splice(0)");
  await evaluate("(async()=>{const { i18n } = await import('/src/renderer/i18n.ts'); i18n.global.locale.value = 'en-US'})()");
  await waitFor(modeTrigger + "?.textContent.includes('Off')");
  await captureSettings('tasks-en');
  const checkGeneralWidths = async locale => {
    for (const width of [1200, 1132, 1070, 1000, 922, 810, 620, 430]) {
      await evaluate("document.querySelector('.settings-root').style.width = '" + width + "px'");
      await waitForLayout();
      const overflow = await evaluate(`[...document.querySelectorAll('.group-heading .cat-label,.gs-nav-list,.gs-nav-label,.gs-detail,.gs-subagents')]
        .filter(el => el.scrollWidth > el.clientWidth + 1)
        .map(el => [el.className, el.scrollWidth, el.clientWidth])`);
      assert.deepEqual(overflow, [], locale + ' General settings fit at ' + width + 'px');
    }
    await evaluate("document.querySelector('.settings-root').style.removeProperty('width')");
    await waitForLayout();
  };
  await checkGeneralWidths('English');
  await evaluate("(async()=>{const { i18n } = await import('/src/renderer/i18n.ts'); i18n.global.locale.value = 'zh-CN'})()");
  await waitFor(modeTrigger + "?.textContent.includes('关闭')");
  await checkGeneralWidths('Chinese');
  console.log('Subagent preferences in General, global defaults, narrow panes and About navigation passed');
  if (process.argv.includes('--through-about')) break browserTests;
  await clickElement("document.querySelector('.gs-nav-item[data-section=privacy]')");
  await waitForSection('privacy');
  const privacySwitch = "document.querySelector('[data-slot=switch][aria-label=自动脱敏]')";
  await waitFor(`${privacySwitch}?.getAttribute('aria-checked') === 'false'`);
  assert.equal(await evaluate("document.querySelectorAll('.gs-redaction-fields li').length"), 0);
  await clickElement(privacySwitch);
  await waitFor("document.querySelectorAll('.gs-redaction-fields li').length === 8");
  const recent = "document.querySelector('.recent-redactions')";
  const showOriginal = `${recent}.querySelector('li button')`;
  await waitFor(`${recent}.querySelectorAll('li').length === 4`);
  assert.equal(await evaluate(`${recent}.textContent.includes('alice@example.test')`), false);
  assert.equal(await evaluate(`${recent}.textContent.includes('[WB_email_30a061371cc471ff_0]')`), true);
  await captureSettings('privacy');
  await clickElement(showOriginal);
  await waitFor(`${recent}.querySelector('.recent-original')?.textContent === 'alice@example.test'`);
  await clickElement(showOriginal);
  await waitFor(`!${recent}.querySelector('.recent-original')`);
  await clickElement(`${recent}.querySelector(':scope > button')`);
  await waitFor(`${recent}.querySelectorAll('li').length === 5`);
  await clickElement(showOriginal);
  await clickElement(`${recent}.querySelector('header button')`);
  await waitFor(`${recent}.querySelectorAll('li').length === 4 && !${recent}.querySelector('.recent-original')`);
  await clickElement(`${recent}.querySelector('header button:last-child')`);
  await waitFor(`${recent}.querySelector('[role=status]') && !${recent}.querySelector('li')`);
  await clickElement(privacySwitch);
  await waitFor(`!document.querySelector('.gs-redaction-fields') && !${recent}`);
  await clickElement("document.querySelector('.gs-nav-item[data-section=appearance]')");
  await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  assert.ok(await evaluate(`(async () => {
    const heading = ${settingsGroup('intelligence')};
    const panel = document.getElementById(heading.getAttribute('aria-controls'));
    const start = heading.getBoundingClientRect();
    heading.click();
    await Promise.resolve();
    for (const animation of panel.getAnimations()) animation.currentTime = animation.effect.getTiming().duration / 2;
    const mid = heading.getBoundingClientRect();
    return start.top === mid.top && start.height === mid.height
      && panel.offsetHeight > 0 && panel.offsetHeight < panel.querySelector('.nav-items').scrollHeight;
  })()`), 'the submenu opens progressively while its heading stays in place');
  await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await clickElement(settingsGroup('intelligence'));
  assert.equal(await evaluate("document.querySelector('[data-group=intelligence] .nav-pages').offsetHeight"), 0);
  await call('Emulation.setEmulatedMedia', { features: [] });
  await clickElement(allSettingsToggle);
  await waitFor(`${settingsCategories}.length === 17 && [...document.querySelectorAll('.nav-pages')].every(el => el.offsetHeight && !el.getAnimations().length)`);
  assert.equal(new Set(await evaluate(settingsCategories)).size, 17);
  assert.deepEqual(await evaluate(groupHeights), closedHeights, 'expanding keeps all group headings the same height');
  await clickElement(allSettingsToggle);
  await waitFor(`${settingsCategories}.length === 4 && [...document.querySelectorAll('.nav-pages[inert]')].every(el => !el.offsetHeight)`);
  assert.deepEqual(await evaluate(groupHeights), closedHeights);
  const collaborationToggle = settingsGroup('collaboration');
  await evaluate(`${collaborationToggle}.focus()`);
  await pressKey('ArrowRight', 39);
  await waitFor(`!!${settingsLink('group-chats')}`);
  await pressKey('ArrowRight', 39);
  await waitFor(`document.activeElement === ${settingsLink('group-chats')}`);
  await pressKey('ArrowLeft', 37);
  await waitFor(`document.activeElement === ${collaborationToggle}`);
  await pressKey('ArrowLeft', 37);
  await waitFor(`!${settingsLink('group-chats')}`);
  await evaluate("document.querySelector('.cat-item[data-category=group-chats]').focus()");
  assert.ok(await evaluate(`document.activeElement === ${collaborationToggle}`), 'collapsed links cannot take focus');
  await evaluate("window.dispatchEvent(new KeyboardEvent('keydown', {key:'k', ctrlKey:true, cancelable:true}))");
  await waitFor(`document.activeElement === ${settingsSearch}`);
  await call('Input.insertText', { text: 'IM' });
  await waitFor(`${settingsLink('im-bindings')}?.classList.contains('highlighted')`);
  await pressKey('Escape', 27);
  await waitFor(`!${settingsLink('im-bindings')} && !${settingsSearch}.value`);
  await clickElement(collaborationToggle);
  await waitFor(`!!${settingsLink('group-chats')}`);
  await clickElement(settingsSearch);
  await call('Input.insertText', { text: '画图' });
  await waitFor(`${settingsLink('providers')}?.classList.contains('highlighted')`);
  await pressKey('Escape', 27);
  await waitFor(`!!${settingsLink('group-chats')} && !${settingsSearch}.value`);
  await call('Input.insertText', { text: 'no-such-setting' });
  await waitFor("document.querySelector('.nav-scroll .no-results')");
  await clickElement("document.querySelector('.nav-scroll .no-results button')");
  await waitFor(`document.activeElement === ${settingsSearch}`);
  await call('Input.insertText', { text: '屏幕录制' });
  await waitFor("document.querySelector('.cat-item.highlighted')?.dataset.section === 'execution'");
  await captureSettings('search');
  await pressKey('Enter', 13);
  await waitForSection('execution');
  await waitFor("document.activeElement.matches('.cat-content')");
  assert.equal(await evaluate(`${settingsSearch}.value`), '');
  await waitFor("Boolean(document.querySelector('[data-slot=switch]'))");
  await clickElement("document.querySelector('[data-slot=switch]')");
  await waitFor("window.__businessWrites.length === 1");
  assert.equal(
    await evaluate("window.__businessWrites[0].notifyOnTaskComplete"),
    false,
  );
  if (process.argv.includes("--screenshots")) {
    const shot = await call("Page.captureScreenshot", { format: "png" });
    await fs.writeFile(
      "/tmp/worldbase-business-general.png",
      Buffer.from(shot.data, "base64"),
    );
  }
  await evaluate("document.querySelector('.gs-nav-item[data-section=execution]').focus()");
  await pressKey('ArrowRight', 39);
  await waitFor("document.querySelectorAll('.gs-transfer-card').length === 2");
  const transferCards=await evaluate("[...document.querySelectorAll('.gs-transfer-card')].map(e=>({variant:e.dataset.variant,bg:getComputedStyle(e).backgroundColor,align:getComputedStyle(e).alignItems}))");
  assert.ok(transferCards.every(e=>e.variant==='card'&&e.align==='flex-start'));
  assert.equal(transferCards[0].bg,transferCards[1].bg);
  assert.notEqual(transferCards[0].bg,planetBlue[await evaluate("document.documentElement.dataset.theme || 'dark'")].fill);

  await evaluate(`(async () => {
    const { sharedChatPanelState: panel } = await import('/src/renderer/components/chat/panel/shared-state.ts');
    const MB = 1024 ** 2;
    const bytes = {
      projects: 256 * MB, snapshots: 64 * MB, media: 256 * MB, conversations: 128 * MB, other: 32 * MB,
      webCache: 384 * MB, previews: 128 * MB, installers: 192 * MB, hot: 64 * MB, logs: 32 * MB
    };
    const disk = { totalBytes: 512 * 1024 * MB, freeBytes: 128 * 1024 * MB };
    const cleaned = [];
    const removed = [];
    const apps = [{ id: 'smaller', name: '记事本' }, { id: 'demo', name: '书店', runtime: { status: 'running' } }];
    const sizeOf = id => id === 'smaller' ? 64 * MB : bytes.projects - 64 * MB;
    const chats = [
      { id: 'busy', title: '整理数据', historyBytes: 4 * MB, inputTokens: 90246, outputTokens: 2194 },
      { id: 'room', title: '设计讨论', historyBytes: 12 * MB, groupId: 'group' },
      { id: 'regular', title: '书店首页设计', historyBytes: 62 * MB, metadataBytes: 2 * MB, logBytes: 8 * MB, inputTokens: 18075, outputTokens: 536 }
    ];
    const deleted = [], deletedLogs = [], details = [];
    window.__storageTest = { bytes, cleaned, removed, deleted, deletedLogs, details, panel, api: { ...window.electronAPI } };
    panel.streamingConversationIds.add('busy');
    panel.deleteConversationFromStorage.value = async id => {
      const index = chats.findIndex(item => item.id === id);
      if (index < 0) return false;
      deleted.push(id);
      const [item] = chats.splice(index, 1);
      bytes.conversations -= item.historyBytes + (item.metadataBytes || 0);
      return true;
    };
    Object.assign(window.electronAPI, {
      getStorageUsage: async () => {
        const projectSizes = apps.map(({id}) => ({ id, bytes: sizeOf(id) }));
        const largestFolders = [
          ...projectSizes.map(app => ({ name: 'projects/' + app.id, bytes: app.bytes })),
          { name: 'updates', bytes: bytes.installers }, { name: 'hot', bytes: bytes.hot + 128 * MB }
        ].filter(folder => folder.bytes).sort((a, b) => b.bytes - a.bytes);
        const conversationSizes = chats.map(({ id, historyBytes, metadataBytes = 0, logBytes = 0, inputTokens, outputTokens }) =>
          ({ id, historyBytes, metadataBytes, logBytes, inputTokens, outputTokens }));
        return { dataPath: '/tmp/WorldBase', disk: { ...disk }, partial: false, bytes: { ...bytes }, largestFolders, projectSizes, conversationSizes };
      },
      listConversations: async () => chats.map(({id,title,groupId}) => ({id,title,groupId,updatedAt:'2026-12-14T11:45:02Z'})),
      getStorageConversationDetails: async id => {
        details.push(id);
        return { messageCount: 103, attachmentCount: 3, attachmentBytes: 9 * MB };
      },
      deleteAILogConversation: async (id, source) => {
        if (source !== 'storage') throw new Error('Not a storage action');
        deletedLogs.push(id);
        bytes.logs -= 8 * MB;
        return true;
      },
      listProjects: async () => structuredClone(apps),
      deleteProject: async (id, source) => {
        if (source !== 'storage') throw new Error('Not a storage action');
        removed.push(id);
        const index = apps.findIndex(app => app.id === id);
        if (index < 0) throw new Error('Unknown test app');
        const freedBytes = sizeOf(id);
        apps.splice(index, 1);
        bytes.projects -= freedBytes;
        disk.freeBytes += freedBytes;
        return { success: true };
      },
      cleanStorage: async targets => {
        cleaned.push([...targets].sort());
        let freedBytes = 0;
        for (const key of targets) {
          freedBytes += bytes[key];
          bytes[key] = 0;
        }
        disk.freeBytes += freedBytes;
        return { freedBytes, failed: [] };
      },
      openStorageFolder: async folder => { window.__storageTest.folder = folder }
    });
  })()`);
  await clickElement(settingsSearch);
  await call('Input.insertText', { text: '清理空间' });
  await waitFor(`${settingsLink('storage')}?.classList.contains('highlighted')`);
  await clickElement(settingsLink('storage'));
  await waitFor(`${settingsGroup('data')}?.getAttribute('aria-expanded') === 'true' && ${settingsLink('storage')}?.getAttribute('aria-current') === 'page'`);
  const storageTotal = "document.querySelector('.storage-total')?.textContent";
  const storageClean = "document.querySelector('.storage-clean')";
  await waitFor(`${storageTotal}?.includes('1.5 GB')`);
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('.storage-panel input[type=checkbox]:not(:checked)')].map(el => el.value).sort()`),
    ['hot', 'installers', 'logs', 'previews', 'webCache']);
  assert.ok(await evaluate(`${storageClean}.disabled`));
  if (process.argv.includes("--screenshots")) {
    await pause(220);
    const shot = await call("Page.captureScreenshot", { format: "png" });
    await fs.writeFile("/tmp/worldbase-business-storage.png", Buffer.from(shot.data, "base64"));
  }
  await clickElement("document.querySelector('.storage-panel input[value=webCache]')");
  await clickElement("document.querySelector('.storage-panel input[value=previews]')");
  await clickElement(storageClean);
  await waitFor("document.querySelector('.storage-cancel')");
  await clickElement("document.querySelector('.storage-cancel')");
  await waitFor("!document.querySelector('.storage-confirm')");
  assert.deepEqual(await evaluate("window.__storageTest.cleaned"), []);
  await clickElement(storageClean);
  await waitFor("document.querySelector('.storage-confirm')");
  await clickElement("document.querySelector('.storage-confirm')");
  await waitFor(`!document.querySelector('.storage-confirm') && document.querySelector('.storage-result') && ${storageTotal}?.includes('1 GB')`);
  assert.deepEqual(await evaluate("window.__storageTest.cleaned"), [['previews', 'webCache']]);
  assert.ok(await evaluate("document.querySelector('.storage-panel input[value=logs]').closest('label').textContent.includes('32 MB')"), 'unselected logs remain');
  await evaluate("window.__storageTest.bytes.projects += 512 * 1024 ** 2");
  await clickElement("document.querySelector('.storage-refresh')");
  await waitFor(`${storageTotal}?.includes('1.5 GB')`);
  await clickElement("document.querySelector('.storage-panel .folder-toggle')");
  await clickElement("document.querySelector('.storage-panel .folder-row')");
  assert.equal(await evaluate("window.__storageTest.folder"), "projects/demo");
  await evaluate(`document.documentElement.dataset.theme = 'dark';
    document.querySelector('.settings-root').style.width = '800px';
    document.querySelector('.storage-panel').scrollTop = 0`);
  await waitFor("document.querySelector('.settings-menu-trigger')");
  await clickElement("document.querySelector('.settings-menu-trigger')");
  await waitFor(`document.activeElement === ${settingsSearch} && !!${settingsLink('storage')}`);
  await call('Input.insertText', { text: '换模型' });
  await waitFor(`${settingsLink('providers')}?.classList.contains('highlighted')`);
  await pressKey('Escape', 27);
  await waitFor(`!!${settingsLink('storage')} && !${settingsSearch}.value && !!${settingsLink('group-chats')}`);
  await clickElement(settingsLink('storage'));
  await waitFor("!document.querySelector('.settings-popover')");
  assert.ok(await evaluate(`(() => {
    const panel = document.querySelector('.storage-panel');
    return panel.scrollWidth <= panel.clientWidth &&
      getComputedStyle(panel.querySelector('.cleanup h3')).textAlign === 'left';
  })()`), 'Storage fits the minimum window width and keeps section headings aligned');
  if (process.argv.includes("--screenshots")) {
    await pause(220);
    const shot = await call("Page.captureScreenshot", { format: "png" });
    await fs.writeFile("/tmp/worldbase-business-storage-dark.png", Buffer.from(shot.data, "base64"));
  }
  await evaluate(`document.documentElement.dataset.theme = 'light';
    document.querySelector('.settings-root').style.removeProperty('width')`);
  await waitFor("document.querySelector('.settings-root:not(.compact)')");
  await clickElement("document.querySelector('[data-storage-view=apps]')");
  const storageApps = "document.querySelectorAll('.storage-panel .storage-app')";
  await waitFor(`${storageApps}.length === 2`);
  const appRows = await evaluate(`[...${storageApps}].map(row => row.textContent)`);
  assert.ok(appRows[0].includes('书店') && appRows[0].includes('704 MB'), 'largest application comes first');
  assert.ok(appRows[1].includes('记事本') && appRows[1].includes('64 MB'));
  if (process.argv.includes("--screenshots")) {
    await evaluate(`${storageApps}[0].scrollIntoView({ block: 'center' })`);
    await pause(220);
    const shot = await call("Page.captureScreenshot", { format: "png" });
    await fs.writeFile("/tmp/worldbase-storage-apps.png", Buffer.from(shot.data, "base64"));
  }

  await clickElement("document.querySelector('[data-storage-view=clearSpace]')");
  // A folder action must not also clear an unrelated, checked category.
  await clickElement("document.querySelector('.storage-panel input[value=logs]')");
  await clickElement("document.querySelector('[data-clean-target=installers]')");
  await waitFor("document.querySelector('.storage-cancel')");
  await clickElement("document.querySelector('.storage-cancel')");
  await waitFor("!document.querySelector('.storage-confirm')");
  assert.deepEqual(await evaluate("window.__storageTest.cleaned"), [['previews', 'webCache']]);
  for (const target of ['hot', 'installers']) {
    await clickElement(`document.querySelector('[data-clean-target=${target}]')`);
    await waitFor("document.querySelector('.storage-confirm')");
    await clickElement("document.querySelector('.storage-confirm')");
    await waitFor(`!document.querySelector('.storage-confirm') && document.querySelector('.storage-panel input[value=${target}]').closest('label').textContent.includes('0 B')`);
  }
  assert.deepEqual(await evaluate("window.__storageTest.cleaned"), [['previews', 'webCache'], ['hot'], ['installers']]);
  assert.equal(await evaluate("window.__storageTest.bytes.logs"), 32 * 1024 ** 2);

  await clickElement("document.querySelector('[data-storage-view=apps]')");
  const uninstallLargest = `${storageApps}[0].querySelector('.storage-uninstall')`;
  await clickElement(uninstallLargest);
  await waitFor("document.querySelector('.uninstall-cancel')");
  assert.ok(await evaluate("document.querySelector('[role=alertdialog]').textContent.includes('书店')"));
  await clickElement("document.querySelector('.uninstall-cancel')");
  await waitFor("!document.querySelector('.uninstall-confirm')");
  assert.deepEqual(await evaluate("window.__storageTest.removed"), []);
  await clickElement(uninstallLargest);
  await waitFor("document.querySelector('.uninstall-confirm')");
  await clickElement("document.querySelector('.uninstall-confirm')");
  await waitFor(`!document.querySelector('.uninstall-confirm') && ${storageApps}.length === 1 && ${storageTotal}?.includes('576 MB')`);
  assert.deepEqual(await evaluate("window.__storageTest.removed"), ['demo']);
  assert.ok(await evaluate(`${storageApps}[0].textContent.includes('记事本')`));
  await clickElement("document.querySelector('[data-storage-view=chats]')");
  const rows = "document.querySelectorAll('.storage-chat')";
  const regular = "document.querySelector('[data-chat-id=regular]')";
  await waitFor(`${rows}.length === 3`);
  assert.equal(await evaluate(`${rows}[0].dataset.chatId`), 'regular');
  assert.ok(await evaluate(`${regular}.textContent.includes('72 MB') && ${regular}.textContent.includes('18,075')`));
  assert.deepEqual(await evaluate("window.__storageTest.details"), []);
  for (const id of ['busy', 'room']) {
    assert.ok(await evaluate(`document.querySelector('[data-chat-id=${id}] .storage-chat-delete').disabled`));
  }
  await clickElement("document.querySelector('.storage-chat-sort')");
  await waitFor(`${rows}[0].dataset.chatId === 'busy'`);
  await clickElement(`${regular}.querySelector('.storage-chat-toggle')`);
  await waitFor("document.querySelector('.storage-chat-details')?.textContent.includes('103')");
  assert.deepEqual(await evaluate("window.__storageTest.details"), ['regular']);
  assert.ok(await evaluate("['62 MB','2 MB','8 MB','9 MB','18,611'].every(size => document.querySelector('.storage-chat-details').textContent.includes(size))"));
  if (process.argv.includes("--screenshots")) {
    await evaluate("document.querySelector('.storage-panel').scrollTop = 0");
    await pause(220);
    const shot = await call("Page.captureScreenshot", { format: "png" });
    await fs.writeFile("/tmp/worldbase-storage-conversations.png", Buffer.from(shot.data, "base64"));
  }
  await clickElement(`${regular}.querySelector('.storage-chat-delete')`);
  await waitFor("document.querySelector('.storage-chat-cancel')");
  assert.ok(await evaluate("!document.querySelector('.storage-chat-logs').checked && document.querySelector('[role=alertdialog]').textContent.includes('64 MB')"));
  await clickElement("document.querySelector('.storage-chat-cancel')");
  await waitFor("!document.querySelector('.storage-chat-confirm')");
  assert.deepEqual(await evaluate("window.__storageTest.deleted"), []);
  await clickElement(`${regular}.querySelector('.storage-chat-delete')`);
  await waitFor("document.querySelector('.storage-chat-confirm')");
  await clickElement("document.querySelector('.storage-chat-logs')");
  assert.ok(await evaluate("document.querySelector('[role=alertdialog]').textContent.includes('72 MB')"));
  await clickElement("document.querySelector('.storage-chat-confirm')");
  await waitFor(`${rows}.length === 2 && !${regular} && ${storageTotal}?.includes('504 MB')`);
  assert.deepEqual(await evaluate("window.__storageTest.deleted"), ['regular']);
  assert.deepEqual(await evaluate("window.__storageTest.deletedLogs"), ['regular']);
  await evaluate(`(() => {
    const { panel, api } = window.__storageTest;
    panel.streamingConversationIds.delete('busy');
    panel.deleteConversationFromStorage.value = null;
    for (const key of Object.keys(window.electronAPI)) {
      if (!(key in api)) delete window.electronAPI[key];
    }
    Object.assign(window.electronAPI, api);
    delete window.__storageTest;
  })()`);
  console.log('Storage settings: cleanup, app uninstall, chat sizes, token usage, protections and deletion passed');

  await evaluate(`(() => {
    const previous = window.electronAPI.plugins;
    window.__providerPluginTest = { requests: 0, restore: () => {
      if (previous) window.electronAPI.plugins = previous;
      else delete window.electronAPI.plugins;
    } };
    window.electronAPI.plugins = {
      async list() {
        if (++window.__providerPluginTest.requests === 1) throw new Error('Plugin registry temporarily unavailable');
        return { plugins: [{
          id: 'maaswan', name: 'MaaSWan 统一网关', version: '1.0.0', kind: 'provider',
          capabilities: ['provider.chat', 'provider.models'], enabled: true
        }] };
      },
      onChanged: () => () => {},
    };
  })()`);
  await evaluate("window.__businessTest.category('providers')");
  await waitFor("Boolean(document.querySelector('.pp-add-btn'))");
  await waitFor("document.querySelector('.pp-provider-row [role=switch]')?.getAttribute('aria-checked') === 'true'");
  await waitFor("window.__providerPluginTest.requests >= 1");
  assert.equal(await evaluate("document.querySelectorAll('.pp-editor [role=tab]').length"), 0);
  await clickElement("document.querySelector('.pp-add-btn')");
  await waitFor("Boolean(document.querySelector('.pp-field input'))");
  const bridge = "document.querySelector('#pp-chat-protocol[data-enhanced]')";
  const protocolTrigger = "document.querySelector('#pp-chat-protocol-trigger')";
  const pluginOption = "[...document.querySelectorAll('[role=option]')].find(el => el.textContent.includes('MaaSWan 统一网关'))";
  await waitFor(`Boolean(${bridge})`);
  await clickElement(protocolTrigger);
  await waitFor(`Boolean(${pluginOption})`);
  await clickElement(pluginOption);
  await waitFor(`${bridge}.value === 'plugin:maaswan' && !document.querySelector('[role=listbox]')`);
  await clickElement(protocolTrigger);
  await waitFor("Boolean(document.querySelector('[role=option]'))");
  await clickElement(
    "[...document.querySelectorAll('[role=option]')].find(el => el.textContent.includes('Anthropic'))",
  );
  await waitFor(
    `${bridge}.value === 'anthropic' && !document.querySelector('[role=listbox]')`,
  );
  await pause(180);
  assert.equal(await evaluate(`getComputedStyle(${bridge}).display`), "none");
  const field = await evaluate(
    `(() => { const s=getComputedStyle(document.querySelector('.pp-field input')); return {border:s.borderTopWidth, shadow:s.boxShadow,size:s.fontSize,height:s.height} })()`,
  );
  assert.deepEqual(field, {
    border: "0px",
    shadow: "none",
    size: "13px",
    height: "36px",
  });
  await evaluate("document.querySelector('.pp-detail-scroll').scrollTop = 0");
  for (const theme of ["light", "dark"]) {
    await evaluate(`document.documentElement.dataset.theme = '${theme}'`);
    await pause(220);
    assert.equal(
      await evaluate(
        `(() => {const input=document.querySelector('.pp-field input');const marker=document.createElement('span');marker.style.backgroundColor='var(--ui-field)';document.body.append(marker);const matches=getComputedStyle(input).backgroundColor===getComputedStyle(marker).backgroundColor;marker.remove();return matches})()`,
      ),
      true,
      `${theme}: business fields use the correct themed surface`,
    );
    if (process.argv.includes("--screenshots")) {
      const shot = await call("Page.captureScreenshot", { format: "png" });
      await fs.writeFile(
        `/tmp/worldbase-business-provider-${theme}.png`,
        Buffer.from(shot.data, "base64"),
      );
    }
  }
  const manualAdd = "document.querySelector('.pp-manual-add')";
  assert.ok(await evaluate(`${manualAdd}.offsetHeight <= 40`), "Model ID, usage and add controls fit on one line");
  const mediaAdapters = [
    { id: 'pp-video-adapter', label: '视频接入方式', option: 'New API', value: 'new-api' },
    { id: 'pp-audio-adapter', label: '音频接入方式', option: 'OpenAI 兼容语音', value: 'openai-speech' },
  ];
  // Both selectors must work before adding the first model, even with Anthropic chat.
  assert.equal(await evaluate("document.querySelectorAll('.pp-model-row').length"), 0);
  for (const { id, label, option, value } of mediaAdapters) {
    const trigger = `document.querySelector('#${id}-trigger')`;
    await waitFor(`Object.is(${trigger}?.getAttribute('aria-label'), '${label}')`);
    await clickElement(trigger);
    const item = `[...document.querySelectorAll('[role=option]')].find(el => Object.is(el.textContent.trim(), '${option}'))`;
    await waitFor(`Boolean(${item})`);
    await clickElement(item);
    await waitFor(`document.querySelector('#${id}').value === '${value}' && !document.querySelector('[role=listbox]')`);
  }
  for (const model of ['gpt-image-1', 'sora-2', 'chat', 'text-embedding-3-small', 'tts-1']) {
    await clickElement(`${manualAdd}.querySelector('input')`);
    await call('Input.insertText', { text: model });
    await clickElement(`${manualAdd}.querySelector('[data-slot=button]')`);
    await waitFor(`${manualAdd}.querySelector('input').value === ''`);
  }
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('.pp-model-row')].map(row =>
    [...row.querySelectorAll('.pp-capability-chip[aria-pressed=true]')].map(chip => chip.innerText.trim())
  )`), [['图片生成', '图片编辑'], ['视频生成'], ['对话'], ['音频生成'], ['Embedding']]);
  for (const { id, value } of mediaAdapters) {
    assert.equal(await evaluate(`document.querySelector('#${id}').value`), value, 'adding models does not replace the selected adapter');
  }
  const chooseRowAdapter = async (model, kind, label) => {
    const row = `[...document.querySelectorAll('.pp-model-row')].find(row => row.querySelector('.pp-model-name')?.textContent.trim() === '${model}')`;
    const select = `(${row}).querySelector('select[data-media-adapter=${kind}]')`;
    const trigger = `(${row}).querySelector('.pp-model-media-field:has(select[data-media-adapter=${kind}]) [data-native-select-trigger]')`;
    await waitFor(`Boolean(${trigger})`);
    await clickElement(trigger);
    const option = `[...document.querySelectorAll('[role=option]')].find(el => el.textContent.trim().startsWith('${label}'))`;
    await waitFor(`Boolean(${option})`);
    await clickElement(option);
    await waitFor("!document.querySelector('[role=listbox]')");
    return evaluate(`${select}.value`);
  };
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.pp-model-row select[data-media-adapter]')].map(el => el.getAttribute('aria-label'))"), ['sora-2 · 视频接入方式', 'tts-1 · 音频接入方式']);
  assert.equal(await chooseRowAdapter('sora-2', 'video', 'OpenAI 兼容视频'), 'openai-compatible');
  assert.equal(await chooseRowAdapter('tts-1', 'audio', 'New API 语音'), 'new-api');
  assert.equal(await chooseRowAdapter('sora-2', 'video', '继承供应商默认'), '');
  assert.deepEqual(await evaluate("[...document.querySelectorAll('select.pp-models-default-select option')].map(option => option.value)"), ['chat']);
  const parameters = "document.querySelector('.pp-model-details-toggle')";
  assert.equal(await evaluate("document.querySelectorAll('.pp-model-row-fields').length"), 0);
  await evaluate(`${parameters}.focus()`);
  await waitFor(`document.activeElement === ${parameters}`);
  // Native button activation uses Chromium's Enter keypress, including CR.
  await pressKey('Enter', 13, '\r');
  await waitFor(`${parameters}.getAttribute('aria-expanded') === 'true' && document.querySelector('.pp-model-row-fields')`);
  await pressKey('Enter', 13, '\r');
  await waitFor("!document.querySelector('.pp-model-row-fields')");
  await evaluate('window.__oldConfirm = window.confirm; window.confirm = () => { window.__discardAsked = true; return false }');
  await clickElement(settingsLink('general'));
  await waitFor("window.__discardAsked && document.querySelectorAll('.pp-model-row').length === 5");
  await evaluate('window.confirm = window.__oldConfirm');
  if (process.argv.includes("--screenshots")) {
    await evaluate("document.querySelector('.pp-model-table').scrollIntoView({ block: 'center' })");
    await pause(180);
    const shot = await call('Page.captureScreenshot', { format: 'png' });
    await fs.writeFile('/tmp/worldbase-provider-model-list.png', Buffer.from(shot.data, 'base64'));
  }
  await evaluate("window.__providerPluginTest.restore(); delete window.__providerPluginTest");
  if (process.argv.includes('--through-providers')) {
    console.log('Provider settings: installed plugin, media defaults and per-model adapter selections passed');
    break browserTests;
  }
  await evaluate("window.__businessTest.execution()");
  await waitFor(
    "Boolean(document.querySelector('input[data-slot=checkbox]:not(:disabled)'))",
  );
  await clickElement("document.querySelector('input[data-slot=checkbox]')");
  await waitFor("window.__businessWrites.length === 2");
  assert.equal(
    await evaluate("window.__businessWrites[1].notifyOnTaskComplete"),
    false,
  );
  await evaluate("window.__businessTest.confirm()");
  await waitFor("Boolean(document.querySelector('.confirm-box'))");
  const dialog = await evaluate(
    `(() => { const s=getComputedStyle(document.querySelector('.confirm-box'));return {border:s.borderTopWidth,background:s.backgroundColor} })()`,
  );
  assert.equal(dialog.border, "0px");
  await clickElement(
    "document.querySelector('.confirm-box button:last-child')",
  );
  await waitFor("!document.querySelector('.confirm-box')");
  console.log(
    "Business pages: styled navigation, saved Switch/Checkbox state, provider fields and bridged Select, both themes, confirmation dialog passed",
  );
  await evaluate(`(() => {
    const test = window.__agentTest = { api: window.electronAPI, saves: [], requests: [] };
    window.electronAPI = {
      ...test.api,
      listAgents: async () => test.saves.map((agent, index) => ({ ...agent, id: 'agent-' + index })),
      saveAgent: async agent => {
        test.saves.push(structuredClone(agent));
        return { ...agent, id: 'agent-' + (test.saves.length - 1) };
      },
      quickAsk: async request => {
        test.requests.push(request);
        return { ok: true, answer: JSON.stringify({
          name: '会议助手', description: '整理会议记录', systemPrompt: '列出决策、负责人及截止时间。', icon: 'document'
        }) };
      }
    };
    window.__businessTest.category('agent-workspace');
  })()`);
  const agentField = selector => `document.querySelector('.workspace-panel ${selector}')`;
  const assertWorkspaceFits = async selector => {
    for (const target of ['.workspace-panel', selector]) {
      assert.ok(await evaluate(`(() => {
        const el = document.querySelector('${target}');
        return el.clientWidth > 0 && el.scrollWidth <= el.clientWidth + 1;
      })()`), `${target} fits without horizontal scrolling`);
    }
  };
  await waitFor("document.querySelectorAll('.agent-builder .agent-template').length === 6");
  await assertWorkspaceFits('.agent-builder');
  assert.equal(await evaluate("document.querySelectorAll('.workspace-panel .tab-btn,.group-editor,.binding-editor').length"), 0);
  await clickElement(agentField('.agent-template'));
  const agentName = agentField('.agent-name input');
  const agentPrompt = agentField('.agent-prompt textarea');
  await waitFor(`${agentName}?.value === '调研助手' && ${agentPrompt}?.value.length > 0`);
  await assertWorkspaceFits('.agent-editor');
  assert.equal(await evaluate(`${agentField('details.agent-advanced')}.open`), false);
  assert.deepEqual(await evaluate('[window.__agentTest.saves.length, window.__agentTest.requests.length]'), [0, 0]);
  await evaluate(`${agentName}.focus(); ${agentName}.select()`);
  await call('Input.insertText', { text: '竞品调研' });
  await clickElement(agentField('.save-agent-btn'));
  await waitFor("window.__agentTest.saves.length === 1 && !document.querySelector('.builder-back')");
  assert.deepEqual(await evaluate(`window.__agentTest.saves.map(a => [a.name, a.icon, a.providerId, a.modelId])`),
    [['竞品调研', 'svg:globe', 'main', 'gpt-test']]);
  await clickElement(agentField('.new-agent-btn'));
  await waitFor(agentField('.agent-brief textarea'));
  await clickElement(agentField('.agent-brief textarea'));
  await call('Input.insertText', { text: '帮我整理会议记录' });
  await waitFor(agentField('.generate-agent-btn:not(:disabled)'));
  await clickElement(agentField('.generate-agent-btn'));
  await waitFor(`${agentName}?.value === '会议助手' && ${agentPrompt}?.value === '列出决策、负责人及截止时间。'`);
  assert.deepEqual(await evaluate('window.__agentTest.requests.map(r => [r.selection, r.providerId, r.model])'),
    [['帮我整理会议记录', 'main', 'gpt-test']]);
  assert.equal(await evaluate('window.__agentTest.saves.length'), 1, 'AI output stays editable until saved');
  const workspaceSaveButton = "document.querySelector('.workspace-panel .editor-panel button[data-variant=default]')";
  for (const [category, section, label] of [
    ['agent-workspace', 'agents', '保存 Agent'],
    ['group-chats', 'groups', '保存群聊'],
    ['im-bindings', 'bindings', '保存绑定']
  ]) {
    if (section === 'groups') {
      if (!await evaluate(settingsLink(category))) await clickElement(collaborationToggle);
      await waitFor(`!!${settingsLink(category)}`);
      await evaluate('window.__agentTest.confirm = window.confirm; window.confirm = () => false');
      await clickElement(settingsLink(category));
      assert.equal(await evaluate(`${agentName}.value`), '会议助手', 'cancelling navigation retains the draft');
      await evaluate('window.confirm = window.__agentTest.confirm');
      await clickElement(agentField('.save-agent-btn'));
      await waitFor("window.__agentTest.saves.length === 2 && !document.querySelector('.builder-back')");
    }
    await clickElement(settingsLink(category));
    await waitFor(`document.querySelector('.workspace-panel')?.dataset.section === '${section}'`);
    assert.equal(await evaluate(`${settingsLink(category)}.getAttribute('aria-current')`), 'page');
    assert.equal(await evaluate("document.querySelectorAll('.workspace-panel .tab-btn').length"), 0);
    await waitFor(`${workspaceSaveButton}?.textContent.trim() === ${JSON.stringify(label)}`);
    for (const theme of ['light', 'dark']) {
      await evaluate(`document.documentElement.dataset.theme = '${theme}'`);
      const contrast = await evaluate(`(() => {
        const button = ${workspaceSaveButton};
        const style = getComputedStyle(button);
        const luminance = color => {
          const channels = color.match(/\\d+/g).map(channel => Number(channel) / 255);
          return channels.reduce((sum, channel, index) => {
            const linear = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
            return sum + linear * [0.2126, 0.7152, 0.0722][index];
          }, 0);
        };
        const foreground = luminance(style.color), background = luminance(style.backgroundColor);
        return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
      })()`);
      assert.ok(contrast >= 4.5, `${theme}: ${label} contrast ${contrast} must be >= 4.5`);
    }
  }
  await evaluate("window.electronAPI = window.__agentTest.api; delete window.__agentTest");
  console.log('Settings: grouped navigation, search, agent drafts, standalone group and IM pages and save contrast in both themes passed');
  await evaluate('window.__businessTest.suggestions()');
  await waitFor("document.querySelectorAll('.ess-card').length === 9");
  const assertOpaqueCards = async selector => {
    const cards = await evaluate(`Array.from(document.querySelectorAll('${selector}'), element => {
      const style=getComputedStyle(element);
      const canvas=document.createElement('canvas');canvas.width=canvas.height=1;
      const ctx=canvas.getContext('2d');ctx.fillStyle=style.backgroundColor;ctx.fillRect(0,0,1,1);
      return {alpha:ctx.getImageData(0,0,1,1).data[3],opacity:style.opacity,width:element.offsetWidth,height:element.offsetHeight,background:style.backgroundColor};
    })`);
    assert.ok(cards.length > 0);
    for (const card of cards) {
      assert.equal(card.alpha,255,`${selector}: stacked card backgrounds must be opaque`);
      assert.equal(card.opacity,'1');
      if(selector==='.ess-card') assert.deepEqual([card.width,card.height],[208,148]);
    }
    return cards;
  };
  for (const theme of ['light','dark']) {
    await evaluate(`document.documentElement.dataset.theme = '${theme}'`);
    await call('Input.dispatchMouseEvent',{type:'mouseMoved',x:5,y:5});
    await pause(300);
    const restingCards = await assertOpaqueCards('.ess-card');
    const cardPoint = await evaluate(`(() => {const r=document.querySelector('.ess-card').getBoundingClientRect();return {x:r.left+20,y:r.top+r.height/2};})()`);
    await call('Input.dispatchMouseEvent',{type:'mouseMoved',...cardPoint});
    await waitFor("document.querySelector('.ess-card').classList.contains('lifted')");
    await evaluate("document.querySelector('.ess-card').focus()");
    await pause(300);
    const liftedCards = await assertOpaqueCards('.ess-card.lifted');
    assert.equal(liftedCards[0].background, restingCards[0].background, `${theme}: hovering preserves the card surface color`);
    const geometry=await evaluate(`(() => {const card=document.querySelector('.ess-card.lifted');const title=card.querySelector('.ess-card-title'),desc=card.querySelector('.ess-card-desc');return {contentClear:title.offsetTop+title.offsetHeight<=desc.offsetTop,fullCard:card.scrollHeight<=card.clientHeight};})()`);
    assert.deepEqual(geometry,{contentClear:true,fullCard:true});
    if(process.argv.includes('--screenshots')) {
      const shot=await call('Page.captureScreenshot',{format:'png'});
      await fs.writeFile(`/tmp/worldbase-suggestion-cards-${theme}.png`,Buffer.from(shot.data,'base64'));
    }
  }
  await clickElement("document.querySelector('.ess-card')");
  await waitFor("window.__businessTest.picked() === 'regression-0'");
  await clickElement("document.querySelector('.ess-view-all')");
  await waitFor("document.querySelectorAll('.ess-all-card').length === 9");
  await assertOpaqueCards('.ess-all-card');
  console.log('Suggestion cards: opaque surfaces in both themes, fixed card geometry, lifted content layout, pick and expanded cards passed');

  await evaluate("window.__businessTest.polish('components')");
  await waitFor("Boolean(document.querySelector('.polish-components textarea'))");
  const attachmentButton=await evaluate(`(() => {const b=document.querySelector('button.upload-btn');return {size:[b.offsetWidth,b.offsetHeight],label:!!b.getAttribute('aria-label'),tabIndex:b.tabIndex,icon:b.querySelector('svg').getBoundingClientRect().width}})()`);
  assert.deepEqual(attachmentButton,{size:[36,36],label:true,tabIndex:0,icon:18});
  assert.ok(await evaluate("document.querySelector('button.upload-btn .lucide-plus')"));
  await call('Page.enable');
  await call('Page.setInterceptFileChooserDialog',{enabled:true});
  await evaluate("document.querySelector('button.upload-btn').focus()");
  await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',text:'\r',unmodifiedText:'\r',windowsVirtualKeyCode:13});
  await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
  for(let i=0;i<20&&!fileChooserEvents.length;i++) await pause(50);
  assert.equal(fileChooserEvents.length,1,'keyboard activation opens the attachment chooser');
  await call('DOM.setFileInputFiles',{backendNodeId:fileChooserEvents[0].backendNodeId,files:[path.join(root,'tests/ui/fixture.html')]});
  await waitFor("window.__businessTest.attachmentNames()[0] === 'fixture.html'");
  assert.equal(await evaluate("document.querySelector('.polish-components input[type=file]').value"),'');
  await evaluate('window.__businessTest.uploadBusy(true)');
  await waitFor("document.querySelector('button.upload-btn').disabled");
  await evaluate('window.__businessTest.uploadBusy(false)');
  await call('Page.setInterceptFileChooserDialog',{enabled:false});
  await clickElement("document.querySelector('.polish-sidebar .conv-item')");
  const groupBox=await evaluate(`(() => {const g=document.querySelector('.conv-actions'),r=g.getBoundingClientRect();return {height:r.height,buttons:[...g.querySelectorAll('button')].map(b=>{const q=b.getBoundingClientRect();return {width:q.width,height:q.height,padding:getComputedStyle(b).padding}})}})()`);
  assert.equal(groupBox.height,26);
  assert.deepEqual(groupBox.buttons,[{width:20,height:20,padding:'0px'},{width:20,height:20,padding:'0px'}]);
  await clickElement("document.querySelector('.conv-pin')");
  await clickElement("document.querySelector('.conv-delete')");
  // Force the visual state for deterministic CSS assertions; pointer clicks
  // above separately verify the actions (layout/scroll can move the pointer).
  await call('DOM.enable');
  await call('CSS.enable');
  const {root:styleRoot}=await call('DOM.getDocument');
  const {nodeId:deleteNode}=await call('DOM.querySelector',{nodeId:styleRoot.nodeId,selector:'.conv-delete'});
  await call('CSS.forcePseudoState',{nodeId:deleteNode,forcedPseudoClasses:['hover']});
  await pause(320);
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.conv-delete')).backgroundColor"),'rgb(239, 68, 68)');
  if(process.argv.includes('--screenshots')) {const shot=await call('Page.captureScreenshot',{format:'png'});await fs.writeFile('/tmp/worldbase-polish-sidebar-action.png',Buffer.from(shot.data,'base64'));}
  await call('CSS.forcePseudoState',{nodeId:deleteNode,forcedPseudoClasses:[]});
  assert.deepEqual(await evaluate('window.__businessTest.events()'),{pin:1,delete:1,send:0,stop:0});
  assert.equal(await evaluate("Boolean(document.querySelector('.chat-input .workspace-btn'))"),false);
  const transparentHeader=await evaluate(`(() => {const header=document.querySelector('.chat-header');return {background:getComputedStyle(header).backgroundColor,foreground:getComputedStyle(header.querySelector('.header-controls')).filter,layers:[...header.querySelectorAll('.header-backdrop > span')].every(e=>{const s=getComputedStyle(e);return s.backdropFilter!=='none'&&s.maskImage.includes('linear-gradient')&&s.pointerEvents==='none'})}})()`);
  assert.deepEqual(transparentHeader,{background:'rgba(0, 0, 0, 0)',foreground:'none',layers:true});
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.chat-header')).webkitAppRegion"),'drag');
  assert.ok(await evaluate("[...document.querySelectorAll('.chat-header button, .polish-components [data-slot=search-field]')].every(e=>getComputedStyle(e).webkitAppRegion==='no-drag')"));

  const glassComposer=await evaluate(`(() => {const c=document.querySelector('.chat-input'),s=getComputedStyle(c.querySelector('.input-container'));return {padding:getComputedStyle(c).paddingTop,blur:s.backdropFilter,alpha:s.getPropertyValue('--chat-input-surface')}})()`);
  assert.equal(glassComposer.padding,'0px');
  assert.ok(glassComposer.blur.includes('blur(10px)'));
  assert.ok(glassComposer.alpha.includes('94%'));

  await clickElement("document.querySelector('.header-workspace-toggle')");
  await waitFor('window.__businessTest.workspace()');
  assert.equal(await evaluate("document.querySelector('.header-workspace-toggle').getAttribute('aria-pressed')"),'true');
  assert.equal(await evaluate("document.querySelector('.header-workspace-toggle').getAttribute('title')"),'关闭工作区');
  await clickElement("document.querySelector('.polish-components textarea')");
  const composer=await evaluate(`(() => {const input=document.querySelector('.polish-components textarea'),s=getComputedStyle(input),button=document.querySelector('.send-btn'),b=getComputedStyle(button);return {outline:s.outlineStyle,background:s.backgroundColor,buttonSize:[button.offsetWidth,button.offsetHeight],disabled:button.disabled,disabledColor:b.color,disabledBg:b.backgroundColor}})()`);
  assert.equal(composer.outline,'none');assert.equal(composer.background,'rgba(0, 0, 0, 0)');assert.deepEqual(composer.buttonSize,[32,32]);assert.equal(composer.disabled,true);
  await call('Input.insertText',{text:'测试发送'});
  await waitFor("!document.querySelector('.send-btn').disabled");
  // The send button follows the right edge while the compact editor expands.
  await waitFor("document.querySelector('.composer-stage').getAnimations().every(animation => animation.playState !== 'running')");
  await clickElement("document.querySelector('.send-btn')");
  assert.equal(await evaluate('window.__businessTest.events().send'),1);
  const searchGeometry=await evaluate(`(() => {const root=document.querySelector('.polish-components [data-slot=search-field]'),input=root.querySelector('input'),a=root.getBoundingClientRect(),b=input.getBoundingClientRect(),s=getComputedStyle(input);return {height:a.height,within:b.top>=a.top&&b.bottom<=a.bottom,background:s.backgroundColor,border:s.borderTopWidth}})()`);
  assert.deepEqual(searchGeometry,{height:36,within:true,background:'rgba(0, 0, 0, 0)',border:'0px'});
  await capturePolish('composer-and-groups');
  assert.ok(await evaluate("document.querySelector('.skills-pill[data-variant=ghost]').textContent.includes('技能')"));
  await clickElement("document.querySelector('.skills-pill')", false);
  await waitFor("document.querySelector('.composer-skill-dropdown .composer-skill-option[data-variant=ghost]')?.getBoundingClientRect().top > 0");
  assert.ok(await evaluate("document.querySelector('.composer-skill-dropdown').getBoundingClientRect().bottom <= document.querySelector('.chat-input textarea').getBoundingClientRect().top"), 'skill menu leaves the draft visible');
  await clickElement("document.querySelector('.composer-skill-option')", false);
  await waitFor("document.querySelector('.composer-skill-option[aria-pressed=true]')");
  await pressKey('Escape', 27);
  await waitFor("!document.querySelector('.composer-skill-dropdown') && document.activeElement.matches('.chat-input textarea')");
  await clickElement("document.querySelector('.skills-pill')", false);
  await waitFor("document.querySelector('.composer-skill-dropdown')?.contains(document.activeElement)");
  assert.equal(await evaluate("!!document.querySelector('.chat-input .plan-mode-btn')"), false);
  await clickElement("document.querySelector('.computer-use-btn')", false);
  await waitFor("!document.querySelector('.composer-skill-dropdown')");
  assert.ok(await evaluate("window.__businessTest.computerAccessRequested()"), 'missing permissions still allow opening setup');
  const openApprovalPicker = async (selected) => {
    await clickElement("document.querySelector('.auth-mode-btn')", false);
    await waitFor(`document.activeElement.matches('.auth-mode-option[data-mode=${selected}][aria-pressed=true]') &&
      document.querySelector('.composer-auth-dropdown').getAnimations().every(a => a.playState !== 'running')`);
    assert.deepEqual(await evaluate("[...document.querySelectorAll('.auth-mode-option')].map(option => option.dataset.mode)"), ['strict','review','auto']);
    assert.equal(await evaluate("document.querySelectorAll('.auth-mode-option[aria-pressed=true]').length"), 1);
  };
  const checkApprovalMode = async (label) => {
    await waitFor("!document.querySelector('.composer-auth-dropdown') && document.activeElement.matches('.chat-input textarea')");
    assert.equal(await evaluate("document.querySelector('.auth-mode-btn').textContent.trim()"), label);
  };
  await openApprovalPicker('auto');
  assert.equal(await evaluate("document.querySelector('.auth-mode-option[data-mode=review]').textContent.trim()"),
    '帮我审批本地规则放行明确低风险的操作，其他可审查的请求由模型判断。敏感或不确定的操作需要你确认，执行仍受沙箱限制。');
  await pressKey('Escape', 27);
  await checkApprovalMode('自动执行');
  for (const [current, next, label] of [['auto', 'review', '帮我审批'], ['review', 'strict', '手动确认'], ['strict', 'auto', '自动执行']]) {
    await openApprovalPicker(current);
    if (current === 'review') await capturePolish('composer-approval');
    await clickElement(`document.querySelector('.auth-mode-option[data-mode=${next}]')`, false);
    await checkApprovalMode(label);
  }

  // A workspace can leave only 360px for chat, including the composer gutters.
  const checkNarrowTools = async (endButtons) => {
    const selectors = ['.upload-btn', '.skills-pill', '.computer-use-btn', '.auth-mode-btn', '.composer-model .provider-model-trigger', ...endButtons];
    assert.ok(await evaluate(`(() => {
      const status = document.querySelector('.polish-components .computer-use-btn .computer-use-status');
      return status?.textContent.trim() === '需授权' && status.checkVisibility({opacityProperty:true,visibilityProperty:true});
    })()`), 'the narrow composer keeps the permission requirement visible');
    assert.ok(await evaluate(`(() => {
      const card = document.querySelector('.input-container').getBoundingClientRect();
      const boxes = ${JSON.stringify(selectors)}.map(selector => document.querySelector(selector).getBoundingClientRect());
      return card.width === 328 && boxes.every((box, i) => box.width > 0 && box.right <= card.right &&
        box.left >= (i ? boxes[i-1].right : card.left) && box.top < boxes[0].bottom && box.bottom > boxes[0].top);
    })()`), 'composer actions fit in one row without overlapping');
  };
  await evaluate("document.querySelector('.chat-input').style.width = '360px'");
  await waitFor("document.querySelector('.input-container').clientWidth === 328");
  await checkNarrowTools(['.send-btn']);
  await evaluate("window.__businessTest.setDraft('');window.__businessTest.loading(true)");
  await waitFor("document.querySelector('.composer-stop') && document.querySelector('.chat-input textarea').placeholder.includes('补充')");
  await evaluate("document.querySelector('.chat-input textarea').focus()");
  await call('Input.insertText', {text:'改用中文'});
  await waitFor("document.querySelector('.steer-btn:not(:disabled)')");
  await pause(740);
  await checkNarrowTools(['.steer-btn', '.composer-stop']);
  assert.equal(await evaluate(`(() => {
    const send = document.querySelector('.steer-btn').getBoundingClientRect();
    const stop = document.querySelector('.composer-stop').getBoundingClientRect();
    return send.right < stop.left && stop.top === send.top && send.width === 32;
  })()`), true);
  await capturePolish('composer-steering');
  await clickElement("document.querySelector('.steer-btn')", false);
  await waitFor("!document.querySelector('.steer-btn') && !document.querySelector('.chat-input textarea').value");
  assert.deepEqual(await evaluate("window.__businessWrites.pop()"), {sessionId:'live-chat',text:'改用中文'});
  await call('Input.insertText', {text:'只写一段'});
  await call('Input.dispatchKeyEvent', {type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
  await call('Input.dispatchKeyEvent', {type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
  await waitFor("!document.querySelector('.chat-input textarea').value && document.querySelector('.composer-stop')");
  assert.deepEqual(await evaluate("window.__businessWrites.pop()"), {sessionId:'live-chat',text:'只写一段'});
  assert.deepEqual(await evaluate('window.__businessTest.events()'), {pin:1,delete:1,send:1,stop:0});
  await waitFor("document.querySelector('.queue-state.queued') && document.querySelector('.queue-count')?.textContent.includes('2')");
  assert.equal(await evaluate("document.querySelector('.queue-preview').textContent"), '改用中文');
  await clickElement("document.querySelector('.queue-toggle')", false);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.queue-content')].map(item => item.textContent)"), ['改用中文', '只写一段']);
  assert.ok(await evaluate("!document.querySelector('.queue-restore')"), 'accepted entries cannot be silently cancelled');
  await evaluate("window.__businessTest.confirmClarification('改用中文')");
  await waitFor("document.querySelectorAll('.queue-content').length === 1 && document.querySelector('.queue-content').textContent === '只写一段'");
  await evaluate("window.__businessTest.setDraft('保留草稿');window.__businessTest.finishClarifications()");
  await waitFor("document.querySelector('.queue-state.failed') && document.querySelector('.queue-restore')");
  await clickElement("document.querySelector('.queue-restore')", false);
  await waitFor("!document.querySelector('.steering-queue') && document.querySelector('.chat-input textarea').value === '保留草稿\\n只写一段'");
  await evaluate("window.__businessTest.setDraft('');window.__businessTest.loading(false)");
  console.log('Live chat: queued clarifications stay visible until confirmed and undelivered text can be restored');

  await evaluate(`(() => {
    localStorage.setItem('conversation-sidebar-layout', JSON.stringify({
      folders: [{ id: 'ui-folder', name: 'A long folder name for the sidebar', conversationIds: ['ui-conversation-0'], collapsed: true }],
      topLevelOrder: ['folder:ui-folder'],
      pinnedIds: ['ui-folder']
    }));
    window.__businessTest.polish('sidebar');
  })()`);
  await waitFor("document.querySelectorAll('.conv-section-toggle-shell').length === 1");
  await (await import('../tests/ui/sidebar-notifications.mjs')).verifySidebarNotifications({ call, evaluate, waitFor, clickElement, capturePolish });
  await clickElement("document.querySelector('.conv-toolbar-title')");
  await waitFor("document.querySelector('.conv-customize')");
  for (const key of ['agents', 'groups', 'longTermGoals']) {
    await clickElement("document.querySelector('[data-toggle-common=" + key + "]')");
  }
  await clickElement("document.querySelector('[data-open-view=all]')");
  await waitFor("document.querySelectorAll('.conv-section-toggle-shell').length === 4 && !document.querySelector('.conv-customize')");
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.conv-toolbar')).webkitAppRegion"), 'drag');
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.conv-list')).webkitAppRegion"), 'no-drag');
  assert.ok(await evaluate("[...document.querySelectorAll('.conv-sidebar .conv-item, .conv-sidebar button, .conv-sidebar [data-slot=search-field]')].every(e=>getComputedStyle(e).webkitAppRegion==='no-drag')"));
  const sidebarScrollPoint = await evaluate(`(() => {
    const list = document.querySelector('.conv-list');
    const rect = list.getBoundingClientRect();
    return { point: { x: rect.left + 2, y: rect.top + rect.height / 2 }, overflows: list.scrollHeight > list.clientHeight };
  })()`);
  assert.ok(sidebarScrollPoint.overflows, 'the conversation list has enough items to scroll');
  await call('Input.dispatchMouseEvent', { type: 'mouseWheel', ...sidebarScrollPoint.point, deltaX: 0, deltaY: 320 });
  await waitFor("document.querySelector('.conv-list').scrollTop > 0");
  await call('Input.dispatchMouseEvent', { type: 'mouseWheel', ...sidebarScrollPoint.point, deltaX: 0, deltaY: -640 });
  await waitFor("document.querySelector('.conv-list').scrollTop === 0");

  for(let index=0;index<3;index++) {
    const point=await evaluate(`(() => {const r=document.querySelectorAll('.conv-section-toggle-embedded')[${index}].getBoundingClientRect();return {x:r.left+12,y:r.top+r.height/2}})()`);
    await call('Input.dispatchMouseEvent',{type:'mouseMoved',...point});await pause(200);
    const bg=await evaluate(`(() => {const label=document.querySelectorAll('.conv-section-toggle-embedded')[${index}];return [getComputedStyle(label.parentElement).backgroundColor,getComputedStyle(label).backgroundColor]})()`);
    assert.deepEqual(bg,['rgba(0, 0, 0, 0)','rgba(0, 0, 0, 0)']);
  }
  await capturePolish('sidebar-flat-hover');
  const activityLabels = "[...document.querySelectorAll('.conv-history .conv-status')].map(e=>e.textContent.trim().replace(/\\s+/g,''))";
  assert.deepEqual(await evaluate(activityLabels), ['待回答2','待审核','已完成·未读','生成中','AI审核中','失败','已停止','待输入密码']);
  // The compact header exposes the original in-list filters through the bell.
  await clickElement("document.querySelector('.sidebar-bell')");
  await waitFor("document.querySelector('.notification-filter')");
  await clickElement("document.querySelector('.notification-filter')");
  await waitFor("document.querySelectorAll('.conv-history .conv-item').length === 3");
  const activityButtons = "document.querySelector('.conv-activity-filters')";
  const pendingFilter = `(${activityButtons}).querySelector('.attention')`;
  assert.deepEqual(await evaluate(`[...(${activityButtons}).querySelectorAll('button')].map(e=>e.textContent.trim().replace(/\\s+/g,''))`), ['待处理3','进行中2','未读2']);
  const captureSidebar = async name => {
    if (!process.argv.includes('--screenshots')) return;
    const clip = await evaluate(`(() => {
      const { x, y, width, height } = document.querySelector('.conv-sidebar').getBoundingClientRect();
      return { x, y, width, height, scale: 1 };
    })()`);
    const shot = await call('Page.captureScreenshot', { format:'png', clip });
    await fs.writeFile(`/tmp/worldbase-polish-sidebar-${name}.png`, Buffer.from(shot.data,'base64'));
  };
  const assertActivityFits = async selector => {
    const row = `document.querySelector('.conv-history .conv-status.${selector}').closest('.conv-item')`;
    await hoverElement(row, false);
    await pause(180);
    assert.ok(await evaluate(`(() => {
      const row = ${row};
      const label = row.querySelector('.conv-status');
      return label.scrollWidth <= label.clientWidth && label.getBoundingClientRect().right <= row.querySelector('.conv-actions').getBoundingClientRect().left
        && row.querySelector('.conv-title').clientWidth > 30 && row.scrollWidth <= row.clientWidth;
    })()`), `status ${selector}, title and actions fit side by side on hover`);
  };
  const originalTheme = await evaluate("document.documentElement.dataset.theme");
  for (const theme of ['dark','light']) {
    await evaluate(`document.documentElement.dataset.theme = '${theme}'`);
    await pause(240);
    await captureSidebar(theme);
  }
  assert.equal(await evaluate(`(${pendingFilter}).getAttribute('aria-pressed')`), 'true');
  await waitFor("document.querySelectorAll('.conv-history .conv-item').length === 3");
  assert.deepEqual(await evaluate(activityLabels), ['待回答2','待审核','待输入密码']);
  await assertActivityFits('ask');
  await captureSidebar('pending');
  await clickElement(`(${activityButtons}).querySelector('.running')`, false);
  await waitFor("document.querySelectorAll('.conv-history .conv-item').length === 2");
  assert.deepEqual(await evaluate(activityLabels), ['生成中','AI审核中']);
  const unreadFilter = `(${activityButtons}).querySelector('.unread')`;
  await clickElement(unreadFilter, false);
  await waitFor("document.querySelector('.conv-history .conv-status.unread')");
  assert.deepEqual(await evaluate(activityLabels), ['已完成·未读','失败']);
  await evaluate("(async () => (await import('/src/renderer/i18n.ts')).setLocale('en-US'))()");
  await waitFor("document.querySelector('.conv-status.unread')?.textContent.includes('Unread')");
  await assertActivityFits('unread');
  await captureSidebar('unread-en');
  await clickElement(unreadFilter, false);
  await evaluate(`document.documentElement.dataset.theme = '${originalTheme}'`);
  await evaluate("(async () => (await import('/src/renderer/i18n.ts')).setLocale('zh-CN'))()");
  await waitFor("document.querySelectorAll('.conv-history .conv-item').length === 60");
  console.log('Conversation activity: decisions, live runs and unseen results filter independently, status labels fit alongside actions');
  const groupingSelect = "document.querySelector('.conv-mode-select')";
  const groupingOptions = "[...document.querySelectorAll('[data-slot=select-content] [role=option]')]";
  assert.equal(await evaluate(`(${groupingSelect}).textContent.trim()`), '时间');
  const selectGrouping = async label => {
    await clickElement(groupingSelect);
    await waitFor(`${groupingOptions}.length === 3`);
    assert.deepEqual(await evaluate(`${groupingOptions}.map(option => option.textContent.trim())`), ['时间', '项目', '文件夹']);
    await clickElement(`${groupingOptions}.find(option => option.textContent.trim() === ${JSON.stringify(label)})`, false);
    await waitFor(`(${groupingSelect}).textContent.trim() === ${JSON.stringify(label)} && !document.querySelector('[data-slot=select-content]')`);
  };
  const groupRowBounds = row => evaluate(`(() => {
    const bounds = (${row}).getBoundingClientRect();
    return { top: bounds.top, height: bounds.height };
  })()`);
  const verifyGroupActions = async (row, selector) => {
    const buttons = await evaluate(`Array.from((${row}).querySelectorAll('${selector}'), button => {
      const row = button.closest('.conv-group-head, .conv-folder-shell').getBoundingClientRect();
      const bounds = button.getBoundingClientRect();
      const style = getComputedStyle(button);
      return { opacity: Number(style.opacity), withinRow: bounds.top >= row.top && bounds.bottom <= row.bottom, background: style.backgroundColor };
    })`);
    assert.ok(buttons.length > 0);
    for (const button of buttons) {
      assert.deepEqual(button, { opacity: 1, withinRow: true, background: 'rgba(0, 0, 0, 0)' }, `${selector} are visible and fit the row with transparent backgrounds`);
    }
  };
  await selectGrouping('项目');
  const projectRow = "document.querySelector('.conv-group-head-project')";
  const workspaceEdit = "document.querySelector('.conv-workspace-edit')";
  const workspaceRow = `(${workspaceEdit})?.closest('.conv-group-head')`;
  const verifyProjectActions = async (row, secondaryAction) => {
    const inspect = () => evaluate(`(() => {
      const row = (${row});
      const add = row.querySelector('.conv-group-add-btn');
      const count = row.querySelector('.conv-group-count');
      const code = count.querySelector('.conv-group-code');
      const secondary = row.querySelector('${secondaryAction}');
      const bounds = element => {
        const { left, right, top, bottom } = element.getBoundingClientRect();
        return { left, right, top, bottom };
      };
      return {
        position: { row: bounds(row), add: bounds(add), count: bounds(count), code: bounds(code), secondary: bounds(secondary) },
        add: Number(getComputedStyle(add).opacity),
        code: Number(getComputedStyle(code).opacity),
        count: Number(getComputedStyle(count.querySelector('span')).opacity),
        secondary: Number(getComputedStyle(secondary).opacity),
        clickable: getComputedStyle(add).pointerEvents !== 'none',
      };
    })()`);
    await waitFor(row);
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
    await evaluate('document.activeElement?.blur()');
    const before = await inspect();
    await hoverElement(row, false);
    await waitFor(`getComputedStyle((${row}).querySelector('.conv-group-code')).opacity === '1'`);
    const after = await inspect();
    assert.deepEqual(after.position, before.position, 'project and workspace actions keep their positions on hover');
    assert.deepEqual([before.add, after.add, before.clickable, after.clickable], [1, 1, true, true]);
    assert.deepEqual([before.secondary, after.secondary], [0, 1]);
    assert.deepEqual([before.count, before.code, after.count, after.code], [1, 0, 0, 1]);
    const { add, count, code, secondary } = after.position;
    assert.ok(count.right <= secondary.left && secondary.right <= add.left, 'the changing actions precede the persistent add button');
    assert.ok(code.left < count.right && code.right > count.left && code.right <= secondary.left, 'browse code replaces the count without covering the next action');
    await verifyGroupActions(row, '.conv-group-btn');
  };
  await verifyProjectActions(projectRow, '.conv-group-open');
  await verifyProjectActions(workspaceRow, '.conv-workspace-edit');

  const projectChat = `(${projectRow}).closest('.conv-group').querySelector('.conv-item')`;
  const renameInput = `(${projectChat}).querySelector('.conv-title-rename-input')`;
  const renameAction = "[...document.querySelectorAll('.conv-ctx-item')].find(button => button.textContent.trim() === '重命名')";
  const editChatTitle = async text => {
    await clickElement(projectChat, true, 'right');
    await waitFor(renameAction);
    await clickElement(renameAction, false);
    await waitFor(`document.activeElement === ${renameInput}`);
    await call('Input.insertText', { text });
  };
  await editChatTitle('  项目讨论  ');
  await evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }))");
  assert.equal(await evaluate(`(${renameInput})?.value`), '  项目讨论  ');
  await pressKey('Enter', 13);
  await waitFor(`(${projectChat}).querySelector('.conv-title')?.textContent === '项目讨论'`);
  await editChatTitle('取消改名');
  await pressKey('Escape', 27);
  await waitFor(`(${projectChat}).querySelector('.conv-title')?.textContent === '项目讨论'`);
  await editChatTitle('版本计划');
  await evaluate('document.activeElement.blur()');
  await waitFor(`(${projectChat}).querySelector('.conv-title')?.textContent === '版本计划'`);
  assert.equal(await evaluate(`(${projectRow}).querySelector('.conv-group-name').textContent`), 'Sidebar project');
  console.log('Project conversations: inline rename supports IME, Enter, Escape and blur without renaming the project');

  const folderGroup = `(${workspaceEdit}).closest('.conv-group')`;
  const folderEditor = "document.querySelector('.workspace-folders-dialog')";
  const folderPaths = `[...(${folderEditor}).querySelectorAll('.folder-path')].map(el => el.textContent)`;
  const removeFolder = `(${folderEditor}).querySelector('.workspace-folders-list button')`;
  assert.equal(await evaluate(`!!(${projectRow}).querySelector('.conv-workspace-edit')`), false);
  await hoverElement(`(${folderGroup}).querySelector('.conv-item')`);
  await clickElement(`(${folderGroup}).querySelector('.conv-delete')`, false);
  await waitFor(`(${folderGroup}).querySelector('.conv-group-count').textContent === '0'`);
  await clickElement(`(${folderGroup}).querySelector('.conv-group-head')`, true, 'right');
  const editMenuItem = "[...document.querySelectorAll('.conv-ctx-item')].find(button => button.textContent.trim() === '编辑工作区')";
  await waitFor(editMenuItem);
  await clickElement(editMenuItem, false);
  await waitFor(folderEditor);
  assert.deepEqual(await evaluate(folderPaths), ['/tmp/frontend']);
  assert.equal(await evaluate(`!!${removeFolder}`), false);
  await evaluate(`(() => {
    const pick = window.electronAPI.pickFolderWorkspace;
    window.electronAPI.pickFolderWorkspace = async (options) => {
      window.electronAPI.pickFolderWorkspace = pick;
      return options?.multiple ? { canceled: false, rootPaths: ['/tmp/frontend', '/tmp/api', '/tmp/docs', '/tmp/api/'] } : { canceled: true };
    };
    const name = (${folderEditor}).querySelector('input');
    name.focus();
    name.select();
  })()`);
  await call('Input.insertText', { text: '协作项目' });
  await clickElement(`(${folderEditor}).querySelector('.workspace-add-folders')`);
  await waitFor(`${folderPaths}.length === 3`);
  assert.deepEqual(await evaluate(folderPaths), ['/tmp/frontend', '/tmp/api', '/tmp/docs']);
  await capturePolish('workspace-folders');
  await clickElement(removeFolder);
  await clickElement(`(${folderEditor}).querySelector('button[type=submit]')`);
  await waitFor(`!${folderEditor} && (${workspaceEdit}).textContent.trim() === '2'`);
  assert.equal(await evaluate(`(${folderGroup}).querySelector('.conv-group-name').textContent`), '协作项目');
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
  await evaluate('document.activeElement?.blur()');
  assert.equal(await evaluate(`getComputedStyle(${workspaceEdit}).opacity`), '1', 'the folder count keeps its settings button visible without hover');
  await clickElement(workspaceEdit);
  await waitFor(folderEditor);
  assert.deepEqual(await evaluate(folderPaths), ['/tmp/frontend', '/tmp/docs']);
  await clickElement(removeFolder);
  await pressKey('Escape', 27);
  await waitFor(`!${folderEditor} && (${workspaceEdit}).textContent.trim() === '2'`);
  await clickElement(`(${folderGroup}).querySelector('.conv-group-head')`, true, 'right');
  await waitFor("document.querySelector('.conv-ctx-danger')");
  await clickElement("document.querySelector('.conv-ctx-danger')", false);
  await waitFor(`!${workspaceEdit}`);
  console.log('Workspace folders: the last chat can be deleted before editing, deduplicating, saving, canceling and removing a workspace');

  await selectGrouping('文件夹');
  const folderRow = "document.querySelector('.conv-folder-shell')";
  await waitFor(folderRow);
  const folderBounds = await groupRowBounds(folderRow);
  assert.ok(await evaluate(`(() => {
    const pin = (${folderRow}).querySelector('.conv-folder-pin-btn[aria-pressed="true"]');
    const caret = (${folderRow}).querySelector('.conv-folder-caret-btn');
    return getComputedStyle(pin).opacity === '1' && Math.abs(pin.getBoundingClientRect().right - caret.getBoundingClientRect().left) < 1;
  })()`), 'the pinned marker sits next to the expand and collapse button');
  await hoverElement(folderRow, false);
  await waitFor(`getComputedStyle((${folderRow}).querySelector('.conv-folder-ungroup-btn')).opacity === '1'`);
  assert.deepEqual(await groupRowBounds(folderRow), folderBounds, 'hovering a folder keeps the row in place');
  await hoverElement(`(${folderRow}).querySelector('.conv-folder-ungroup-btn')`, false);
  await verifyGroupActions(folderRow, '.conv-folder-action-btn, .conv-folder-caret-btn');
  await evaluate("(async () => (await import('/src/renderer/i18n.ts')).setLocale('en-US'))()");
  await waitFor(`(${groupingSelect}).textContent.trim() === 'Folders'`);
  await evaluate("(async () => (await import('/src/renderer/i18n.ts')).setLocale('zh-CN'))()");
  await waitFor(`(${groupingSelect}).textContent.trim() === '文件夹'`);
  console.log('Conversation grouping: the dropdown names all three modes, and persistent actions and folder rows stay stable on hover');
  await evaluate("localStorage.removeItem('conversation-sidebar-layout');localStorage.removeItem('conversation-sidebar-views-v1')");
  if (process.argv.includes('--through-sidebar')) break browserTests;

  await evaluate(`(() => {
    localStorage.setItem('studio:maxConcurrentTasks', '2');
    localStorage.removeItem('worldbase.creative-canvas.projects.v1');
    const thumb = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#5262b3"/></svg>');
    const src = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="256" height="2048"><rect width="256" height="2048" fill="#5262b3"/><rect y="2000" width="256" height="48" fill="#ef8300"/></svg>');
    const image = {
      id: 'ui-studio-material', prompt: '画布测试素材：' + '竖版构图，保留光线、背景和远处的景物。'.repeat(8), createdAt: new Date().toISOString(), mode: 'generate',
      providerId: 'main', model: 'image-test', aspectRatio: '2:3', size: '1152x1728', quality: 'medium', outputFormat: 'webp',
      negativePrompt: '不要镜头炫光', thumbUrl: thumb, fullUrl: src,
    };
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6iQAAAAASUVORK5CYII=';
    const legacyAudio = { id: 'legacy-audio', title: '旧版配音', src: 'creative-audio://asset/legacy-audio' };
    const folderName = '画布测试文件夹';
    let folders = [{ name: folderName, count: 1, coverThumbUrls: [thumb] }];
    const media = window.__quickMedia = { requests: {}, counts: { image: 0, video: 0, audio: 0 }, images: [{ ...image, folder: folderName }], videos: [], audio: [legacyAudio] };
    window.electronAPI.queryImageLibrary = async () => ({ nextOffset: null, items: media.images });
    window.electronAPI.listImageLibraryFolders = async () => folders;
    window.electronAPI.deleteImageLibraryFolder = async name => {
      if (name !== folderName) return { updated: 0 };
      folders = [];
      media.images = [image];
      return { updated: 1 };
    };
    window.electronAPI.getImageLibraryData = async id => id === image.id ? { dataUrl: png } : null;
    window.electronAPI.generateStudioImage = async request => {
      media.counts.image++;
      media.requests.image = request;
      const entry = { ...image, ...request, id: 'ui-quick-image', fileName: 'generated.png' };
      media.images.push(entry);
      return { ok: true, entries: [entry] };
    };
    window.electronAPI.submitCreativeCanvasVideo = async request => {
      media.counts.video++;
      media.requests.video = request;
      const { id, projectId, nodeId, title, providerId, model, prompt, duration, ratio, resolution } = request;
      const job = { id, projectId, nodeId, title, providerId, model, status: 'queued', generation: {
        prompt, settings: { mode: request.sourceDataUrl ? 'frames' : 'text', duration, ratio, resolution },
      } };
      media.videos.push(job);
      return job;
    };
    window.electronAPI.listCreativeCanvasVideos = async () => media.videos;
    window.electronAPI.retryCreativeCanvasVideo = async (id, field) => {
      (media.repairs ??= []).push({ id, field });
      return { id: 'repaired-clip', status: 'queued', title: '修正后的镜头' };
    };
    window.electronAPI.generateCreativeCanvasAudio = async request => {
      media.counts.audio++;
      media.requests.audio = request;
      const { id, title, providerId, model, text, voice } = request;
      const asset = { id, title, src: 'creative-audio://asset/' + id, generation: { providerId, model, text, voice } };
      media.audio.push(asset);
      return asset;
    };
    window.electronAPI.listCreativeCanvasAudio = async () => ({ assets: media.audio, runningIds: [], jobs: media.audio.filter(asset => asset.generation).map(({ id, title }) => ({ id, title, status: 'success' })) });
    window.electronAPI.optimizeImagePrompt = async ({ prompt, isNegative }) => {
      media.requests.optimize = { prompt, isNegative };
      return { ok: true, optimizedPrompt: '晨光下的蓝色纸船' };
    };
    window.electronAPI.requestCanvasText = async ({ instruction, input, frame }) => {
      media.requests.text = input;
      if (instruction.startsWith('Review only the attached still')) {
        media.requests.review = { jpeg: frame?.startsWith('data:image/jpeg;base64,'), ...JSON.parse(input) };
        return { ok: true, text: '建议给列车前方保留空间。' };
      }
      if (instruction.startsWith('Help a media creator troubleshoot')) return { ok: true, text: '建议先核对视频模型允许的分辨率。' };
      if (instruction.startsWith('You are a video editor.')) {
        const { assets } = JSON.parse(input);
        const id = assets.find(a => a.kind === 'image').id;
        return { ok: true, text: JSON.stringify({ clips: [
          { id, track: 0, offset: 0, start: 0, end: 1 },
          { id, track: 1, offset: 0, start: 0, end: 0.7, scale: 0.4, x: 1, y: 1 },
          { id, track: 0, offset: 1, start: 0, end: 0.5 },
        ] }) };
      }
      const shots = instruction.includes('Refine only') ? [
        { title: '窗边', prompt: '逆光下窗帘轻摆，列车越过石桥。', motion: '缓慢推近', duration: 4 }
      ] : [
        { title: '出发', prompt: '晨光里，橘红列车驶出车站。', motion: '横移', duration: 5 },
        { title: '海岸', prompt: '近景，阳光掠过临海的车厢。', motion: '跟拍', duration: 6 }
      ];
      return { ok: true, text: JSON.stringify({ shots }) };
    };
    window.electronAPI.runCreativeCanvasAgent = async (_request, dispatch) => {
      const tool = (name, args) => dispatch({ type: 'tool', call: { id: crypto.randomUUID(), name, args } });
      const director = await tool('canvas_create_node', { kind: 'director', title: '导演测试场景' });
      await new Promise(resolve => { window.__finishCanvasDraft = resolve });
      const story = await tool('canvas_create_node', { kind: 'sequence', title: '分镜测试序列' });
      const shot = await tool('canvas_create_node', { kind: 'video', title: '测试镜头', video: { mode: 'frames', duration: 7 } });
      await tool('canvas_connect', { from: shot.nodeId, to: story.nodeId, role: 'sequence' });
      return { ok: true, answer: director.nodeId ? '**分镜已安排**' : '未创建导演节点' };
    };
    const getProviders = window.electronAPI.getProviders;
    window.electronAPI.onProvidersChanged = listener => {
      media.updateProviders = listener;
      return () => { delete media.updateProviders };
    };
    window.electronAPI.getProviders = async () => {
      const config = await getProviders();
      const ark = { id: 'ark', name: 'Ark', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', activeModel: 'doubao-seedance-2-0', models: ['doubao-seedance-2-0'] };
      return { ...config, enabledProviderIds: ['main', 'ark'], providers: [...config.providers.map(provider => provider.id === 'main' ? {
        ...provider, models: [...provider.models, 'image-test', 'tts-1'], modelCapabilities: {
          ...provider.modelCapabilities, 'image-test': { imageGeneration: true, imageEditing: true },
        },
      } : provider), ark] };
    };
    window.__businessTest.polish('studio');
  })()`);
  await waitFor("Boolean(document.querySelector('.studio-tabs[data-slot=button-group]'))");
  assert.ok(await evaluate(`(() => {
    const root = document.querySelector('.studio-home');
    const tabs = root.querySelector('.studio-navigation .studio-tabs').getBoundingClientRect();
    const task = root.querySelector('.task-trigger').getBoundingClientRect();
    return !root.querySelector('.task-concurrency') && tabs.left < root.clientWidth * .35 && task.left > tabs.right;
  })()`), 'library switch sits by the studio title and queue settings stay out of the header');
  await capturePolish('studio-projects');
  if (process.argv.includes('--screenshots')) {
    await call('Emulation.setDeviceMetricsOverride', { width: 1200, height: 820, deviceScaleFactor: 1, mobile: false });
    for (const theme of ['light', 'dark']) {
      await evaluate(`document.documentElement.dataset.theme='${theme}'`);
      await capturePolish('studio-home-' + theme);
    }
    await call('Emulation.clearDeviceMetricsOverride');
  }
  await clickElement("document.querySelector('.task-trigger')");
  await waitFor("document.querySelector('.task-trigger').getAttribute('aria-expanded') === 'true' && document.querySelector('.task-panel .task-concurrency-stepper')");
  await clickElement("document.querySelector('.task-concurrency-stepper button:last-child')");
  assert.equal(await evaluate("document.querySelector('.task-concurrency-stepper [data-slot=button-group-value]').textContent.trim()"),'3');
  await waitFor("document.querySelector('.task-panel').getAnimations().every(animation => animation.playState !== 'running')");
  for(const theme of ['light','dark']) {
    await evaluate(`document.documentElement.dataset.theme='${theme}'`);
    const stepper=await evaluate(`(() => {const root=document.querySelector('.task-panel [data-stepper]'),value=root.querySelector('output'),r=root.getBoundingClientRect(),v=value.getBoundingClientRect();return {size:[r.width,r.height],buttons:[...root.querySelectorAll('button')].map(b=>[b.offsetWidth,b.offsetHeight]),centered:Math.abs((v.left+v.right-r.left-r.right)/2)<1,valueBackground:getComputedStyle(value).backgroundColor}})()`);
    assert.deepEqual(stepper,{size:[92,32],buttons:[[26,26],[26,26]],centered:true,valueBackground:'rgba(0, 0, 0, 0)'});
    await capturePolish(`stepper-${theme}`);
  }
  for(let i=0;i<2;i++) await clickElement("document.querySelector('.task-panel [data-stepper] button:first-child')");
  assert.equal(await evaluate("document.querySelector('.task-panel [data-stepper] button:first-child').disabled"),true);
  for(let i=0;i<7;i++) await clickElement("document.querySelector('.task-panel [data-stepper] button:last-child')");
  assert.equal(await evaluate("document.querySelector('.task-panel [data-stepper] button:last-child').disabled"),true);
  assert.equal(await evaluate("document.querySelector('.task-panel [data-stepper] output').textContent.trim()"),'8');
  for(let i=0;i<5;i++) await clickElement("document.querySelector('.task-panel [data-stepper] button:first-child')");
  await pressKey('Escape', 27);
  await waitFor("!document.querySelector('.task-panel') && document.activeElement.matches('.task-trigger')");
  await call('Emulation.setDeviceMetricsOverride', { width: 360, height: 660, deviceScaleFactor: 1, mobile: false });
  await waitFor("document.querySelector('.studio-home').clientWidth <= 360");
  assert.ok(await evaluate(`(() => {
    const header = document.querySelector('.studio-home .canvas-header');
    const tabs = header.querySelector('.studio-tabs').getBoundingClientRect();
    const queue = header.querySelector('.task-trigger').getBoundingClientRect();
    return header.scrollWidth <= header.clientWidth && tabs.right < queue.left && queue.right <= innerWidth;
  })()`), 'the compact library switch and queue share one row on a narrow window');
  await capturePolish('studio-home-small');
  await clickElement("document.querySelector('.task-trigger')");
  await waitFor("document.querySelector('.task-panel')?.getBoundingClientRect().width > 250 && document.querySelector('.task-panel').getBoundingClientRect().right <= innerWidth");
  await capturePolish('studio-queue-small');
  await clickElement("document.querySelector('.queue-close')");
  await waitFor("!document.querySelector('.task-panel')");
  await call('Emulation.clearDeviceMetricsOverride');
  await clickElement("document.querySelector('.studio-tabs [data-view=materials]')");
  await waitFor("document.querySelector('.studio-tabs [data-view=materials]').getAttribute('aria-pressed') === 'true'");
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.studio-tabs [data-view]')].map(tab => tab.dataset.view)"), ['projects', 'materials']);
  const studioFolder = "document.querySelector('.canvas-assets .lib-folder-card')";
  const deleteStudioFolder = "[...document.querySelectorAll('.lib-menu button')].find(button => button.textContent.trim() === '删除文件夹')";
  await waitFor(studioFolder);
  await clickElement(studioFolder);
  await waitFor("document.querySelector('.canvas-assets .lib-crumb-current')?.textContent.includes('画布测试文件夹')");
  await clickElement("document.querySelector('.canvas-assets .asset-filters [data-kind=image]')");
  await clickElement("document.querySelector('.studio-tabs [data-view=projects]')");
  await pressKey('ArrowRight', 39);
  await waitFor("document.activeElement.matches('.studio-tabs [data-view=materials]') && document.querySelector('.canvas-assets .lib-crumb-current')?.textContent.includes('画布测试文件夹') && document.querySelector('.canvas-assets [data-kind=image][aria-pressed=true]')");
  await clickElement("document.querySelector('.canvas-assets .lib-crumb')");
  await clickElement("document.querySelector('.canvas-assets .asset-filters [data-kind=all]')");
  await waitFor(studioFolder);
  await clickElement(studioFolder, true, "right");
  await waitFor(deleteStudioFolder);
  await evaluate(`(() => {
    const confirm = window.confirm;
    window.confirm = message => {
      window.confirm = confirm;
      return message.includes('画布测试文件夹');
    };
  })()`);
  await clickElement(deleteStudioFolder);
  await waitFor(`!${studioFolder}`);
  await waitFor("Boolean(document.querySelector('.canvas-assets .lib-card img') && document.querySelector('.canvas-assets .lib-breadcrumb [aria-pressed=true]'))");
  assert.equal(await evaluate("Boolean(document.querySelector('.canvas-assets .lib-import') && document.querySelector('.canvas-assets .lib-project-action'))"), true);
  assert.equal(await evaluate("Boolean(document.querySelector('.canvas-assets .lib-add-canvas'))"), false);
  await clickElement("document.querySelector('.canvas-assets .lib-card')");
  await waitFor("Boolean(document.querySelector('.lib-lightbox'))");
  assert.equal(await evaluate("Boolean(document.querySelector('.lib-lightbox-actions .lib-send-project') && document.querySelector('.lib-lightbox-actions .lib-reference'))"), true);
  await clickElement("document.querySelector('.lib-lightbox-close')");
  const studioContrast=await evaluate(`(() => {const b=document.querySelector('.studio-tabs button.view-active'),s=getComputedStyle(b);return {color:s.color,background:s.backgroundColor,border:getComputedStyle(b.parentElement).borderTopWidth}})()`);
  assert.notEqual(studioContrast.color,'rgb(255, 255, 255)');assert.equal(studioContrast.border,'0px');
  const studioGroup=await evaluate("getComputedStyle(document.querySelector('.studio-tabs')).backgroundColor");
  assert.notEqual(studioGroup,'rgba(0, 0, 0, 0)');
  await capturePolish('studio');
  await clickElement("document.querySelector('.studio-tabs [data-view=projects]')");
  for (const kind of ['video', 'audio', 'image']) {
    if (kind !== 'video') await clickElement("document.querySelector('.quick-back')");
    await clickElement(`document.querySelector('[data-quick=${kind}]')`);
    await waitFor(`document.querySelector('.quick-kind[data-kind=${kind}]').getAttribute('aria-pressed') === 'true' && document.activeElement.matches('.quick-prompt')`);
  }
  await waitFor("!document.querySelector('.studio-tabs') && document.querySelector('.quick-back')?.textContent.includes('返回项目库') && document.querySelector('.canvas-header-tools [data-view=materials]')");
  assert.equal(await evaluate("document.querySelector('.studio-tabs [data-view=quick]')"), null);
  assert.equal(await evaluate("Boolean(document.querySelector('.canvas-stage'))"), false);
  const quickPrompt = "document.querySelector('.quick-form textarea')";
  const quickSubmit = "document.querySelector('.quick-submit')";
  const quickThumb = text => `[...document.querySelectorAll('.quick-preview-thumb')].find(button => button.title.startsWith(${JSON.stringify(text)}))`;
  const setQuickPrompt = value => evaluate(`(() => { const input = ${quickPrompt}; input.value = ${JSON.stringify(value)}; input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  const readQuickOptions = () => evaluate("[...document.querySelectorAll('.quick-parameters select')].map(input => input.value)");
  await waitFor(`Boolean(${quickThumb('画布测试素材')})`);
  assert.equal(await evaluate(`${quickPrompt}.value`), '', 'the default preview does not load a draft');
  await clickElement(quickThumb('画布测试素材'));
  await waitFor(`${quickPrompt}.value === window.__quickMedia.images[0].prompt`);
  assert.deepEqual(await readQuickOptions(), ['main::image-test', '2:3', '1152x1728', 'medium', 'webp']);
  assert.equal(await evaluate("document.querySelector('.quick-parameters textarea').value"), '不要镜头炫光');
  assert.equal(await evaluate('window.__quickMedia.counts.image'), 0, 'loading a thumb does not send a generation request');
  await setQuickPrompt('未提交的编辑');
  // Publish a live provider change with overlapping capabilities while the form is open.
  await evaluate(`(async () => {
    const config = await window.electronAPI.getProviders();
    const replacement = { id: 'replacement', name: '换用的供应商', models: ['gpt-image-1', 'qwen-image-edit', 'sora-2', 'tts-1', 'chat'], activeModel: 'chat' };
    window.__quickMedia.updateProviders({ activeProviderId: replacement.id, enabledProviderIds: [replacement.id], providers: [...config.providers, replacement] });
  })()`);
  const quickModel = "document.querySelector('.quick-parameters select')";
  await waitFor(`${quickModel}.value === 'replacement::gpt-image-1'`);
  assert.deepEqual(await evaluate(`Array.from(${quickModel}.options, option => option.value)`), ['replacement::gpt-image-1']);
  await evaluate("(async () => window.__quickMedia.updateProviders(await window.electronAPI.getProviders()))()");
  await waitFor(`${quickModel}.value === 'main::image-test'`);
  assert.equal(await evaluate(`${quickPrompt}.value`), '未提交的编辑', 'provider changes preserve the open draft');
  await clickElement("document.querySelector('.quick-pick-assets')");
  await waitFor("Boolean(document.querySelector('.canvas-quick-picker .lib-card:not(.lib-extra-asset)'))");
  await clickElement("document.querySelector('.canvas-quick-picker .lib-card:not(.lib-extra-asset)')");
  await waitFor(`${quickPrompt}.value === window.__quickMedia.images[0].prompt && !document.querySelector('.canvas-quick-picker')`);
  assert.equal(await evaluate("document.querySelector('.quick-reference-list')"), null, 'loading library parameters does not attach the result as input');
  assert.equal(await evaluate('window.__quickMedia.counts.image'), 0);
  await setQuickPrompt('');
  await clickElement("document.querySelector('.quick-pick-assets')");
  await waitFor("Boolean(document.querySelector('.canvas-quick-picker .lib-add-canvas'))");
  await clickElement("document.querySelector('.canvas-quick-picker .lib-add-canvas')");
  await waitFor("document.querySelector('.quick-reference-label')?.textContent.includes('画布测试素材')");
  assert.equal(await evaluate(`${quickPrompt}.value`), '', 'the plus button only attaches a reference');
  await clickElement("document.querySelector('.canvas-quick-picker .lib-picker-close')");
  await waitFor("document.querySelector('.quick-preview-image')?.naturalHeight === 2048 && document.querySelector('.quick-zoom-reset')?.textContent.trim() === '100%'");
  const quickMediaFit = async selector => evaluate(`(() => {
    const media = document.querySelector(${JSON.stringify(selector)});
    const stage = media.parentElement.getBoundingClientRect();
    const preview = media.closest('.quick-preview').getBoundingClientRect();
    const strip = document.querySelector('.quick-preview-strip').getBoundingClientRect();
    const bounds = media.getBoundingClientRect();
    const contains = (outer, inner) => inner.left >= outer.left - 1 && inner.top >= outer.top - 1 && inner.right <= outer.right + 1 && inner.bottom <= outer.bottom + 1;
    return {
      fitted: getComputedStyle(media).objectFit === 'contain',
      visible: bounds.width > 0 && bounds.height > 0 && contains(stage, bounds) && contains(preview, stage),
      fillsPreview: Math.abs(stage.left - preview.left) < 1 && Math.abs(stage.right - preview.right) < 1 && Math.abs(stage.top - preview.top) < 1 && Math.abs(stage.bottom - strip.top) < 1 && Math.abs(strip.bottom - preview.bottom) < 1,
      height: bounds.height,
    };
  })()`);
  const fittedImage = await quickMediaFit('.quick-preview-image');
  assert.equal(fittedImage.fitted && fittedImage.visible && fittedImage.fillsPreview, true, 'the full portrait image uses all the space above the thumbnail strip');
  assert.equal(await evaluate(`(() => {
    const stage = document.querySelector('.quick-preview-stage');
    const controls = stage.querySelector('.quick-zoom-controls');
    return !document.querySelector('.quick-preview-header') && controls.offsetHeight <= 32 && controls.offsetWidth <= 100 && getComputedStyle(controls).backdropFilter !== 'none';
  })()`), true, 'zoom floats in a compact translucent overlay without a header');
  assert.equal(await evaluate("document.querySelector('.quick-zoom-controls button[aria-label=\"缩小预览\"]')?.disabled"), true);
  assert.equal(await evaluate("(() => { const stage = document.querySelector('.quick-preview-stage'); const bounds = stage.getBoundingClientRect(); return stage.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, clientX: bounds.left + bounds.width / 2, clientY: bounds.top + bounds.height / 2, bubbles: true, cancelable: true })) })()"), false);
  assert.equal(await evaluate("document.querySelector('.quick-zoom-reset')?.textContent.trim()"), '125%');
  await clickElement("document.querySelector('.quick-zoom-controls button[aria-label=\"放大预览\"]')");
  assert.equal(await evaluate("document.querySelector('.quick-zoom-reset')?.textContent.trim()"), '150%');
  assert.equal(await evaluate("document.querySelector('.quick-preview-stage').classList.contains('is-zoomed')"), true);
  assert.ok(Math.abs((await quickMediaFit('.quick-preview-image')).height / fittedImage.height - 1.5) < 0.01, 'zoom scales the fitted image');
  await clickElement("document.querySelector('.quick-zoom-controls button[aria-label=\"缩小预览\"]')");
  assert.equal(await evaluate("document.querySelector('.quick-zoom-reset')?.textContent.trim()"), '125%');
  await clickElement("document.querySelector('.quick-zoom-reset')");
  assert.equal(await evaluate("document.querySelector('.quick-zoom-reset')?.textContent.trim()"), '100%');
  assert.equal(await evaluate("document.querySelector('.quick-preview-stage').classList.contains('is-zoomed')"), false);
  assert.deepEqual(await quickMediaFit('.quick-preview-image'), fittedImage, 'reset returns to the full fitted image');
  await call('Emulation.setDeviceMetricsOverride', { width: 900, height: 480, deviceScaleFactor: 1, mobile: false });
  const resizedImage = await quickMediaFit('.quick-preview-image');
  assert.equal(resizedImage.fitted && resizedImage.visible && resizedImage.fillsPreview && resizedImage.height < fittedImage.height, true, 'the full image still fits when the window gets shorter');
  await call('Emulation.clearDeviceMetricsOverride');
  await clickElement(quickPrompt);
  await call('Input.insertText', { text: '快速修图测试' });
  await clickElement(quickSubmit);
  await waitFor("window.__quickMedia.requests.image?.inputImages.length === 1");
  assert.equal(await evaluate("window.__quickMedia.requests.image.mode"), 'edit');
  await waitFor(`Boolean(${quickThumb('快速修图测试')})`);
  await setQuickPrompt('另一个提示词');
  await clickElement(quickThumb('快速修图测试'));
  await waitFor(`${quickPrompt}.value === '快速修图测试' && document.querySelector('.quick-reference-label')?.textContent.includes('原参考图 1')`);
  assert.equal(await evaluate('window.__quickMedia.counts.image'), 1, 'restoring a completed edit keeps the original reference without submitting');
  await clickElement("document.querySelector('.quick-kind[data-kind=video]')");
  await clickElement("document.querySelector('.quick-video-mode input[value=frames]')");
  await clickElement(quickPrompt);
  await call('Input.insertText', { text: '快速运镜测试' });
  await evaluate(`(() => {
    const [model, ratio, resolution] = document.querySelectorAll('.quick-parameters select');
    ratio.value = '9:16';
    resolution.value = '1080p';
    for (const input of [ratio, resolution]) input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await clickElement(quickSubmit);
  await waitFor("Boolean(window.__quickMedia.requests.video)");
  assert.equal(await evaluate("window.__quickMedia.requests.video.projectId"), 'quick');
  assert.match(await evaluate("window.__quickMedia.requests.video.sourceDataUrl"), /^data:image\/png;base64,/);
  await clickElement("document.querySelector('.quick-kind[data-kind=audio]')");
  await clickElement(quickPrompt);
  await call('Input.insertText', { text: '这里是快速旁白。' });
  await clickElement(quickSubmit);
  await waitFor("window.__quickMedia.requests.audio?.text === '这里是快速旁白。'");
  await waitFor(`Boolean(${quickThumb('这里是快速旁白。')})`);
  await setQuickPrompt('音频草稿');
  await clickElement(quickThumb('旧版配音'));
  assert.equal(await evaluate(`${quickPrompt}.value`), '音频草稿', 'title-only assets change the preview without replacing the form');
  await clickElement(quickThumb('这里是快速旁白。'));
  await waitFor(`${quickPrompt}.value === '这里是快速旁白。'`);
  assert.deepEqual(await readQuickOptions(), ['main::tts-1']);
  assert.equal(await evaluate("document.querySelector('.quick-voice').value"), 'alloy');
  await clickElement("document.querySelector('.voice-presets button:nth-child(2)')");
  assert.equal(await evaluate("document.querySelector('.quick-voice').value"), 'nova');
  assert.equal(await evaluate('window.__quickMedia.counts.audio'), 1);
  await clickElement("document.querySelector('.task-trigger')");
  await waitFor("['image','audio','video'].every(kind => document.querySelector('.task-panel .queue-item[data-kind=' + kind + ']'))");
  assert.ok(await evaluate("Boolean(document.querySelector('.task-panel .queue-item[data-kind=video].is-queued') && document.querySelector('.task-panel .queue-item[data-kind=audio].is-success'))"));
  assert.ok(await evaluate("Number(document.querySelector('.task-trigger-badge')?.textContent) >= 1"));
  if (process.argv.includes('--screenshots')) {
    await call('Emulation.setDeviceMetricsOverride', { width: 1200, height: 820, deviceScaleFactor: 1, mobile: false });
    await capturePolish('studio-queue');
    await call('Emulation.clearDeviceMetricsOverride');
  }
  await clickElement("document.querySelector('.queue-filter button[data-filter=active]')");
  await waitFor("document.querySelector('.queue-item.is-queued') && !document.querySelector('.queue-item.is-success')");
  await clickElement("document.querySelector('.queue-filter button[data-filter=all]')");
  await waitFor("document.querySelector('.queue-item.is-success')");
  await evaluate(`(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 120;
    canvas.height = 480;
    const context = canvas.getContext('2d');
    const draw = () => {
      context.fillStyle = '#5262b3';
      context.fillRect(0, 0, 120, 480);
      context.fillStyle = '#ef8300';
      context.fillRect(0, 440, 120, 40);
    };
    draw();
    const stream = canvas.captureStream(10);
    try {
      const recorder = new MediaRecorder(stream, { mimeType: 'video/webm' });
      const clip = await new Promise((resolve, reject) => {
        // The first chunk can contain only a WebM header under load. Collect
        // through stop and give the encoder several distinct frames to write.
        const chunks = [];
        recorder.addEventListener('dataavailable', event => { if (event.data.size) chunks.push(event.data) });
        recorder.addEventListener('stop', () => resolve(new Blob(chunks, { type: recorder.mimeType })), { once: true });
        recorder.addEventListener('error', event => reject(event.error), { once: true });
        recorder.start();
        let count = 0;
        const frames = setInterval(() => {
          draw();
          context.fillStyle = '#5062b3';
          context.fillRect(count, 0, 1, 1);
          stream.getVideoTracks()[0]?.requestFrame?.();
          if (++count >= 16) {
            clearInterval(frames);
            if (recorder.state === 'recording') recorder.stop();
          }
        }, 75);
      });
      if (!clip.size) throw new Error('Quick Generate test recording did not produce a WebM frame');
      const jobs = window.__quickMedia.videos;
      jobs[0] = { ...jobs[0], status: 'success', src: URL.createObjectURL(clip) };
    } finally {
      stream.getTracks().forEach(track => track.stop());
    }
  })()`);
  await clickElement("document.querySelector('.task-trigger')");
  await waitFor("!document.querySelector('.task-panel') && document.querySelector('.task-trigger').getAttribute('aria-expanded') === 'false'");
  await clickElement("document.querySelector('.quick-kind[data-kind=video]')");
  const quickVideo = "document.querySelector('.quick-preview-stage > video')";
  await waitFor(`${quickVideo}?.videoHeight === 480 && document.querySelector('.quick-zoom-reset')?.textContent.trim() === '100%'`).catch(async error => {
    console.error('Quick Generate video readiness', await evaluate(`(() => {
      const video = ${quickVideo};
      return { source: video?.currentSrc?.split(':')[0], height: video?.videoHeight, error: video?.error?.message, ready: video?.readyState,
        preview: document.querySelector('.quick-preview-thumb.selected')?.title, jobs: window.__quickMedia.videos.map(job => job.status) };
    })()`));
    throw error;
  });
  await setQuickPrompt('视频草稿');
  await clickElement(quickThumb('快速运镜测试'));
  await waitFor(`${quickPrompt}.value === '快速运镜测试' && document.querySelector('.quick-video-mode input[value=frames]').checked`);
  assert.deepEqual((await readQuickOptions()).slice(0, 3), ['ark::doubao-seedance-2-0', '9:16', '1080p']);
  assert.equal(await evaluate('window.__quickMedia.counts.video'), 1);
  const fittedVideo = await quickMediaFit('.quick-preview-stage > video');
  assert.equal(fittedVideo.fitted && fittedVideo.visible && fittedVideo.fillsPreview, true, 'the full portrait video fits the whole preview by default');
  assert.equal(await evaluate(`getComputedStyle(${quickVideo}).objectViewBox`), 'none');
  await clickElement("document.querySelector('.quick-zoom-controls button[aria-label=\"放大预览\"]')");
  const videoCrop = await evaluate(`getComputedStyle(${quickVideo}).objectViewBox`);
  assert.match(videoCrop, /^inset\(/);
  assert.ok(Math.abs(Number.parseFloat(videoCrop.slice(6)) - 10) < 0.05, '125% video zoom crops 10% of each vertical edge of the fitted frame');
  assert.deepEqual(await quickMediaFit('.quick-preview-stage > video'), fittedVideo, 'zoom leaves the video player within the preview');
  assert.equal(await evaluate(`${quickVideo}.controls`), true);
  await clickElement("document.querySelector('.quick-zoom-controls button[aria-label=\"缩小预览\"]')");
  assert.equal(await evaluate(`getComputedStyle(${quickVideo}).objectViewBox`), 'none', 'zooming back to 100% restores the whole video');
  await capturePolish('studio-quick');
  await setQuickPrompt('待继续的镜头草稿');
  await clickElement("document.querySelector('.quick-back')");
  await waitFor("document.querySelector('[data-quick=video]').offsetHeight > 0");
  await clickElement("document.querySelector('[data-quick=video]')");
  assert.equal(await evaluate(`${quickPrompt}.value`), '待继续的镜头草稿');
  assert.equal(await evaluate('window.__quickMedia.counts.video'), 1);
  console.log('Quick Generate: edge-to-edge fit and compact zoom; media selection reloads recorded settings without submitting');
  await clickElement("document.querySelector('.quick-back')");
  await clickElement("document.querySelector('[data-start=script]')");
  await waitFor("Boolean(document.querySelector('.agent-main[data-scope=task] .agent-composer textarea'))");
  const settleAssistant = () => evaluate(`(async () => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    await frame();
    const root = document.querySelector('.agent-main');
    await Promise.allSettled(root.getAnimations({ subtree: true }).filter(a => a instanceof CSSTransition).map(a => a.finished));
    await frame();
    await frame();
  })()`);
  await settleAssistant();
  await clickElement("document.querySelector('.composer .modes button:nth-child(2)')");
  await waitFor("document.activeElement.matches('.agent-main[data-scope=task] .agent-composer textarea')");
  await call('Input.insertText', { text: '开场远景\n\n近景' });
  await waitFor("document.querySelector('.assistant-action').textContent.includes('2')");
  await clickElement("document.querySelector('.canvas-back')");
  await waitFor("!document.querySelector('.story')");
  await clickElement("document.querySelector('.canvas-back')");
  await waitFor("Boolean(document.querySelector('[data-start=canvas]'))");
  await clickElement("document.querySelector('[data-start=canvas]')");
  await waitFor("Boolean(document.querySelector('.canvas-stage .cc-viewport'))");
  assert.equal(await evaluate("document.querySelector('.canvas-undo').disabled && document.querySelector('.canvas-redo').disabled"), true);
  await clickElement("document.querySelector('.canvas-back')");
  assert.equal(await evaluate("JSON.parse(localStorage.getItem('worldbase.creative-canvas.projects.v1'))?.projects.length ?? 0"), 0, 'leaving an untouched canvas creates no project');
  await clickElement("document.querySelector('[data-start=canvas]')");
  await waitFor("Boolean(document.querySelector('.canvas-stage .cc-viewport'))");
  assert.equal(await evaluate("Boolean(document.querySelector('.studio-tabs'))"), false);
  await clickElement("document.querySelector('.project-title')");
  await waitFor("document.activeElement.matches('.project-title-input')");
  await call('Input.insertText', { text: '画布测试项目' });
  await pressKey('Enter', 13);
  await waitFor("document.querySelector('.project-title strong')?.textContent === '画布测试项目'");
  for (const theme of ['light', 'dark']) {
    await evaluate(`document.documentElement.dataset.theme='${theme}'`);
    await waitFor(`getComputedStyle(document.querySelector('.cc-viewport')).backgroundColor === '${theme === 'light' ? 'rgb(247, 248, 250)' : 'rgb(17, 18, 20)'}'`);
    await waitFor(`getComputedStyle(document.querySelector('.new-shot')).backgroundColor === '${planetBlue[theme].fill}'`);
  }
  await evaluate("window.__studioTestStage = document.querySelector('.canvas-stage')");
  const agentBox = "document.querySelector('.creative-canvas-agent')";
  const assistantInput = agentBox + ".querySelector('textarea')";
  await waitFor(`${agentBox}.offsetHeight > 60`);
  await evaluate(`window.__canvasField = ${assistantInput}; void 0`);
  await settleAssistant();
  const handlePoint = await evaluate(`(() => {
    const grip = ${agentBox}.querySelector('.assistant-handle').getBoundingClientRect();
    return { x: grip.left + 10, y: grip.top + 10 };
  })()`);
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', ...handlePoint, button: 'left', buttons: 1, clickCount: 1 });
  const moved = { x: handlePoint.x + 90, y: handlePoint.y - 125 };
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...moved, button: 'left', buttons: 1 });
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...moved, button: 'left', clickCount: 1 });
  await waitFor(`${agentBox}.dataset.pinned === 'true' && Math.abs(${agentBox}.querySelector('.assistant-handle').getBoundingClientRect().top + 10 - ${moved.y}) < 2`);
  await clickElement(`${agentBox}.querySelector('.assistant-toggle')`);
  await waitFor(`${agentBox}.dataset.collapsed === 'true' && !${assistantInput}.offsetHeight`);
  const requestQuestion = `(async (show) => {
    const { sharedChatPanelState: panel } = await import('/src/renderer/components/chat/panel/shared-state.ts');
    const project = JSON.parse(localStorage.getItem('worldbase.creative-canvas.projects.v1')).projects[0];
    const key = 'creative-canvas:' + project.id;
    if (show) panel.pendingAskUserRequestsByConversation.set(key, [{
      requestId: 'canvas-direction', questions: [{ id: 'tone', question: '画面采用什么色调？', options: ['冷色', '暖色'] }],
    }]);
    else panel.pendingAskUserRequestsByConversation.delete(key);
  })`;
  await evaluate(requestQuestion + '(true)');
  await waitFor(`${agentBox}.dataset.collapsed === 'false' && ${agentBox}.innerText.includes('画面采用什么色调？')`);
  await evaluate(requestQuestion + '(false)');
  await waitFor(`!${agentBox}.querySelector('.canvas-agent-attention')`);
  await settleAssistant();
  await clickElement(`${agentBox}.querySelector('.assistant-toggle')`);
  await waitFor(`${agentBox}.dataset.collapsed === 'true'`);
  await clickElement(`${agentBox}.querySelector('.assistant-handle')`);
  await waitFor(`document.activeElement === window.__canvasField`);
  await settleAssistant();
  await clickElement(`${agentBox}.querySelector('.assistant-pin')`);
  await waitFor(`${agentBox}.dataset.pinned === 'false'`);
  assert.deepEqual(await evaluate(`Array.from(${agentBox}.querySelectorAll('[data-assist]'), el => el.dataset.assist)`), ['chat', 'board', 'director', 'cut']);
  await capturePolish('canvas-assistant');
  await evaluate("document.querySelector('.cc-viewport').focus()");
  const stageBounds = "document.querySelector('.canvas-stage').getBoundingClientRect().toJSON()";
  const fullStage = await evaluate(stageBounds);
  const readCamera = `(() => {
    const view = document.querySelector('.cc-viewport');
    return { zoom: parseInt(view.querySelector('.cc-zoom-value').textContent, 10), grid: view.style.backgroundPosition };
  })()`;
  await waitFor("Boolean(document.querySelector('.cc-viewport').style.backgroundPosition)");
  const emptyCamera = await evaluate(readCamera);
  const blankPoint = { x: fullStage.right - 34, y: fullStage.top + 130 };
  const clickBlank = async () => {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await call('Input.dispatchMouseEvent', { type, ...blankPoint, button: 'left', clickCount: 1 });
    }
  };
  await clickBlank();
  await waitFor("document.querySelectorAll('.next-node-option .node-kind-icon svg').length === 6");
  assert.equal(await evaluate("!!document.querySelector('.canvas-next-menu header, .next-node-link')"), false);
  const menuBounds = await evaluate("document.querySelector('.canvas-next-menu').getBoundingClientRect().toJSON()");
  assert.ok(menuBounds.left >= fullStage.left && menuBounds.right < blankPoint.x && menuBounds.bottom <= fullStage.bottom);
  await capturePolish('canvas-create-at-pointer');
  await clickBlank();
  await waitFor("!document.querySelector('.canvas-next-menu')");
  await clickBlank();
  await pressKey('Escape', 27);
  await waitFor("!document.querySelector('.canvas-next-menu') && document.activeElement.matches('.cc-viewport')");
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', ...blankPoint, button: 'left', buttons: 1, clickCount: 1 });
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: blankPoint.x - 30, y: blankPoint.y + 40, button: 'left', buttons: 1 });
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: blankPoint.x - 30, y: blankPoint.y + 40, button: 'left', clickCount: 1 });
  assert.equal(await evaluate("!!document.querySelector('.canvas-next-menu')"), false, 'a marquee drag is not a click');
  await clickElement("document.querySelector('.cc-hud [aria-label=\"Zoom in\"]')");
  await clickBlank();
  await clickElement("document.querySelector('.next-node-option[data-kind=image]')");
  const placedProject = await evaluate("JSON.parse(localStorage.getItem('worldbase.creative-canvas.projects.v1')).projects[0]");
  assert.equal(placedProject.edges.length, 0);
  const placedImage = placedProject.nodes[0];
  assert.equal(placedImage.kind, 'image');
  assert.ok(Math.abs((placedImage.x + placedImage.width / 2) * 1.25 + fullStage.left + fullStage.width / 2 - blankPoint.x) < 2);
  assert.ok(Math.abs((placedImage.y + placedImage.height / 2) * 1.25 + fullStage.top + fullStage.height / 2 - blankPoint.y) < 2);
  assert.equal((await evaluate(readCamera)).zoom, 125);
  await clickElement("document.querySelector('.canvas-undo')");
  await clickElement("document.querySelector('.cc-hud .cc-fit-button')");
  await waitFor(`${readCamera}.zoom === 100`);
  console.log('Canvas: click to add at zoom, escape, outside click and marquee passed');
  assert.equal(await evaluate("document.querySelector('.create-trigger').closest('.canvas-actions') === document.querySelector('.canvas-materials-button').closest('.canvas-actions')"), true);
  await clickElement("document.querySelector('.canvas-materials-button')");
  await waitFor("Boolean(document.querySelector('.canvas-asset-picker .lib-import') && document.querySelector('.canvas-asset-picker .lib-add-canvas'))");
  assert.deepEqual(await evaluate(stageBounds), fullStage);
  assert.deepEqual(await evaluate(readCamera), emptyCamera);
  assert.equal(await evaluate(`(() => {
    const picker = document.querySelector('.canvas-asset-picker').getBoundingClientRect();
    const stage = window.__studioTestStage.getBoundingClientRect();
    return picker.left >= stage.left && picker.right < stage.left + stage.width / 2 && picker.top > stage.top;
  })()`), true);
  await clickElement("[...document.querySelectorAll('.canvas-asset-picker .lib-add-canvas')].find(button => button.getAttribute('aria-label').includes('画布测试素材'))");
  assert.deepEqual(await evaluate("JSON.parse(localStorage.getItem('worldbase.creative-canvas.projects.v1')).projects.map(project => project.nodes.map(node => node.assetId))"), [['ui-studio-material']]);
  assert.equal(await evaluate("document.querySelector('.canvas-materials-button').getAttribute('aria-expanded')"), 'true');
  await evaluate(`(() => {
    const input = document.querySelector('.canvas-layout > input[type=file]');
    const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6iQAAAAASUVORK5CYII='), char => char.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], 'imported.png', { type: 'image/png' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const importedAsset = "[...document.querySelectorAll('.canvas-asset-picker .lib-extra-asset .lib-extra-actions button')].find(button => button.getAttribute('aria-label').includes('imported.png'))";
  await waitFor(`Boolean(${importedAsset})`);
  await clickElement(importedAsset);
  assert.equal(await evaluate("JSON.parse(localStorage.getItem('worldbase.creative-canvas.projects.v1')).projects[0].nodes[1].title"), 'imported.png');
  await clickElement("document.querySelector('.lib-picker-close')");
  assert.equal(await evaluate("Boolean(document.querySelector('.canvas-asset-picker'))"), false);
  assert.equal(await evaluate("document.querySelector('.canvas-stage') === window.__studioTestStage"), true);
  await waitFor("document.querySelectorAll('.cc-port').length === 2");
  const focusedZoom = (await evaluate(readCamera)).zoom;
  for (let step = 0; step < 3; step++) await clickElement("document.querySelector('.cc-hud [aria-label=\"Zoom out\"]')");
  await waitFor(`${readCamera}.zoom < ${focusedZoom}`);
  await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  const cameraBeforeProperties = await evaluate(readCamera);
  await clickElement("document.querySelector('.canvas-actions [aria-label=节点参数]')");
  await waitFor("Boolean(document.querySelector('.studio-image-settings .generate-btn'))");
  assert.deepEqual(await evaluate(stageBounds), fullStage);
  assert.deepEqual(await evaluate(readCamera), cameraBeforeProperties);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.canvas-undo, .canvas-redo, .delete-action')].map(button => [button.textContent.trim(), button.getAttribute('aria-label')])"), [['', '删除'], ['', '撤销'], ['', '前进']]);
  assert.equal(await evaluate("document.querySelector('.canvas-actions').textContent.includes('连接到')"), false);
  assert.equal(await evaluate("Boolean(document.querySelector('.studio-image-modes, .studio-image-settings-head strong'))"), false);
  assert.equal(await evaluate(`(() => {
    const inspector = document.querySelector('.canvas-inspector');
    return inspector.scrollHeight <= inspector.clientHeight + 1;
  })()`), true, 'the image edit inspector fits the default window');
  await clickElement("document.querySelector('.studio-image-settings-close')");
  await clickElement("document.querySelector('.cc-port-out')");
  await waitFor("Boolean(document.querySelector('.next-node-link'))");
  assert.equal(await evaluate("document.querySelectorAll('.next-node-option .node-kind-icon svg').length"), 6);
  assert.equal(await evaluate("!!document.querySelector('.canvas-next-menu header')"), false);
  await capturePolish('canvas-port-menu');
  await clickElement("document.querySelector('.next-node-link')");
  await waitFor("document.activeElement === document.querySelector('.next-node-search input')");
  await call('Input.insertText', { text: '不匹配的节点' });
  await waitFor("document.querySelector('.next-node-empty')?.textContent.trim() === '没有匹配的节点'");
  await evaluate(`(() => {
    const search = document.querySelector('.next-node-search input');
    search.value = '测试素材';
    search.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor("document.querySelectorAll('.next-node-target').length === 1");
  assert.match(await evaluate("document.querySelector('.next-node-target').textContent"), /画布测试素材/);
  await clickElement("document.querySelector('.next-node-target')");
  const savedEdges = "JSON.parse(localStorage.getItem('worldbase.creative-canvas.projects.v1')).projects[0].edges";
  assert.equal(await evaluate(`${savedEdges}[0].role`), 'image-reference');
  await clickElement("document.querySelector('.canvas-undo')");
  assert.equal(await evaluate(`${savedEdges}.length`), 0);
  const doubleClickPoint = await evaluate(`(() => {
    const first = document.querySelector('.cc-port-in').getBoundingClientRect();
    const last = document.querySelector('.cc-port-out').getBoundingClientRect();
    return { x: (first.left + last.right) / 2, y: (first.top + first.bottom) / 2 };
  })()`);
  for (const clickCount of [1, 2]) {
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', ...doubleClickPoint, button: 'left', clickCount });
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...doubleClickPoint, button: 'left', clickCount });
    if (clickCount === 1) assert.deepEqual(await evaluate(readCamera), cameraBeforeProperties);
  }
  await waitFor(`Boolean(document.querySelector('.canvas-inspector .studio-image-settings')) && ${readCamera}.zoom > ${cameraBeforeProperties.zoom}`);
  assert.deepEqual(await evaluate(stageBounds), fullStage);
  const savedNodeCount = "JSON.parse(localStorage.getItem('worldbase.creative-canvas.projects.v1')).projects[0].nodes.length";
  await clickElement("document.querySelector('.canvas-undo')");
  assert.equal(await evaluate(savedNodeCount), 1);
  await clickElement("document.querySelector('.canvas-redo')");
  assert.equal(await evaluate(savedNodeCount), 2);
  assert.equal(await evaluate(`${savedEdges}.length`), 0);
  await clickElement("document.querySelector('.canvas-redo')");
  assert.equal(await evaluate(`${savedEdges}[0].role`), 'image-reference');
  assert.equal(await evaluate("document.querySelector('.canvas-redo').disabled"), true);
  await clickElement("document.querySelector('.canvas-undo')");
  await clickElement("document.querySelector('.canvas-undo')");
  await clickElement("document.querySelector('.canvas-materials-button')");
  await waitFor("Boolean(document.querySelector('.canvas-asset-picker .lib-add-canvas'))");
  await clickElement("document.querySelector('.canvas-asset-picker .lib-add-canvas')");
  assert.equal(await evaluate(savedNodeCount), 2);
  assert.equal(await evaluate("document.querySelector('.canvas-redo').disabled"), true);
  await clickElement("document.querySelector('.lib-picker-close')");
  assert.equal(await evaluate("document.querySelector('.agent-main .auth-mode-btn').textContent.trim()"), '手动确认');
  const canvasComposerState = "document.querySelector('.agent-main .chat-input').dataset.composerState";
  const canvasComposerHeight = "document.querySelector('.agent-main .chat-input').getBoundingClientRect().height";
  assert.equal(await evaluate(canvasComposerState), 'compact');
  assert.equal(await evaluate("Boolean(document.querySelector('.composer-collapse, .composer-expand'))"), false);
  const compactCanvasHeight = await evaluate(canvasComposerHeight);
  await capturePolish('canvas-composer-compact');
  const canvasInput = "document.querySelector('.agent-main .chat-input textarea')";
  assert.ok(await evaluate("document.querySelector('.agent-main .upload-btn')?.offsetWidth > 0"));
  await evaluate(`(() => {
    const input = document.querySelector('.agent-main .chat-input input[type=file]');
    const transfer = new DataTransfer();
    transfer.items.add(new File(['sound'], 'draft.wav', { type: 'audio/wav' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor("document.querySelector('.agent-main .file-preview-name')?.textContent === 'draft.wav' && !document.querySelector('.agent-main .send-btn').disabled");
  await settleAssistant();
  await clickElement("document.querySelector('.agent-main .file-remove')");
  await waitFor(`!document.querySelector('.agent-main .file-preview-item') && ${canvasComposerHeight} === ${compactCanvasHeight}`);
  assert.equal(await evaluate(savedNodeCount), 2, 'removed attachments are not added to the project');
  await clickElement(canvasInput);
  await waitFor(`${canvasComposerState} === 'focused' && ${canvasComposerHeight} > ${compactCanvasHeight} + 42`);
  await settleAssistant();
  assert.ok(await evaluate(`(() => {
    const model = document.querySelector('.agent-main .composer-model .provider-model-trigger').getBoundingClientRect();
    const permission = document.querySelector('.agent-main .auth-mode-btn').getBoundingClientRect();
    return permission.right < model.left && model.width > 0 && model.right < document.querySelector('.agent-main .send-btn').getBoundingClientRect().left;
  })()`));
  await clickElement("document.querySelector('.agent-main .composer-model .provider-model-trigger')", false);
  await waitFor("document.querySelector('.provider-model-tuning')");
  assert.ok(await evaluate(`Math.abs(document.querySelector('.agent-main .composer-model .provider-model-trigger').getBoundingClientRect().top -
    document.querySelector('.provider-model-panel').getBoundingClientRect().bottom - 6) < 1`));
  await clickElement("document.querySelector('.temperature-value input')", false);
  await clickElement("document.querySelector('.agent-main .auth-mode-btn')", false);
  await waitFor("!document.querySelector('.provider-model-panel') && document.querySelector('.generation-permission [data-generation=auto][aria-pressed=true]')");
  await waitFor("document.querySelector('.composer-auth-dropdown').getAnimations().length === 0");
  await capturePolish('canvas-approvals');
  await clickElement("document.querySelector('.auth-mode-option[data-mode=review]')", false);
  await waitFor(`!document.querySelector('.composer-auth-dropdown') && document.activeElement === ${canvasInput} && document.querySelector('.agent-main .auth-mode-btn').textContent.includes('帮我审批')`);
  await settleAssistant();
  assert.ok(await evaluate(`window.__canvasField === ${canvasInput} && document.querySelectorAll('.creative-canvas-agent').length === 1 && ${agentBox}.dataset.scope === 'node'`));
  await clickElement("document.querySelector('.agent-main .clear-selection')");
  await waitFor("document.querySelector('.agent-main[data-scope=project]')");
  assert.ok(await evaluate(`window.__canvasField === ${canvasInput}`), 'clearing the selection retains the same editor');
  // The tool row slides up after the focused editor starts expanding.
  await waitFor(`(() => {
    const tool = document.querySelector('.agent-main .mention-trigger');
    const box = tool.getBoundingClientRect();
    return !tool.closest('.composer-tools').getAnimations().length &&
      tool.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  })()`);
  await clickElement("document.querySelector('.agent-main .mention-trigger')", false);
  await waitFor("document.querySelector('.agent-main .mention-option[data-active=true]')");
  await pressKey('Enter', 13, '\r');
  await waitFor("document.querySelector('.agent-main .context-chip.referenced') && !document.querySelector('.mention-popover')");
  await clickElement("document.querySelector('.agent-main .chip-remove')");
  await clickElement(canvasInput);
  await call('Input.insertText', { text: '**安排一个镜头**' });
  await evaluate("document.querySelector('.cc-viewport').focus()");
  await waitFor(`${canvasComposerState} === 'compact' && ${canvasComposerHeight} === ${compactCanvasHeight}`);
  assert.equal(await evaluate(`${canvasInput}.value`), '**安排一个镜头**');
  await clickElement(canvasInput);
  await clickElement("document.querySelector('.agent-main .chat-input .send-btn')");
  await waitFor("typeof window.__finishCanvasDraft === 'function' && Boolean(document.querySelector('.conversation-turn .tool-group.running'))");
  assert.equal(await evaluate(savedNodeCount), 3, 'a node appears before the Harness turn completes');
  await evaluate("window.__finishCanvasDraft(); delete window.__finishCanvasDraft");
  await waitFor("document.querySelector('.conversation-reply.markdown-body strong')?.textContent === '分镜已安排'");
  assert.equal(await evaluate("document.querySelector('.conversation-user.markdown-body strong')?.textContent"), '安排一个镜头');
  assert.equal(await evaluate("Boolean(document.querySelector('.workflow-panel'))"), false);
  await clickElement("document.querySelector('.agent-main .history-trigger')");
  await waitFor("document.querySelector('.project-conversation').dataset.history === 'all'");
  assert.ok(await evaluate(`(() => {
    const hud = document.querySelector('.cc-hud').getBoundingClientRect();
    const composer = document.querySelector('.agent-main .chat-input').getBoundingClientRect();
    const stage = document.querySelector('.canvas-stage').getBoundingClientRect();
    return composer.bottom <= stage.bottom && (hud.top >= composer.bottom || hud.right < composer.left);
  })()`), 'opening assistant history keeps the zoom controls accessible');
  assert.ok(await evaluate(`(() => {
    const history = document.querySelector('.project-conversation').getBoundingClientRect();
    const stage = document.querySelector('.canvas-stage').getBoundingClientRect();
    return history.height > stage.height * .40 && history.height < stage.height * .53;
  })()`));
  await capturePolish('canvas-transcript');
  await clickElement("document.querySelector('.agent-main .history-trigger')");
  assert.equal(await evaluate("Boolean(document.querySelector('.conversation-history'))"), false);
  const focusCanvasTool = async (index) => {
    await settleAssistant();
    await clickElement("document.querySelector('.agent-main .history-trigger')");
    await settleAssistant();
    await clickElement("document.querySelector('.conversation-turn .tool-group > .execution-summary')");
    await waitFor("document.querySelectorAll('.conversation-turn .tool-run.completed').length === 4");
    await clickElement(`document.querySelectorAll('.conversation-turn .canvas-tool-focus')[${index}]`);
    await clickElement("document.querySelector('.agent-main .history-trigger')");
  };
  await focusCanvasTool(0);
  await waitFor("document.querySelectorAll('.cc-port').length === 2");
  await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const directorPoint = await evaluate(`(() => {
    const portIn = document.querySelector('.cc-port-in').getBoundingClientRect();
    const portOut = document.querySelector('.cc-port-out').getBoundingClientRect();
    return { x: (portIn.left + portOut.right) / 2, y: (portIn.top + portIn.bottom) / 2 };
  })()`);
  for (const clickCount of [1, 2]) {
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', ...directorPoint, button: 'left', clickCount });
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...directorPoint, button: 'left', clickCount });
  }
  await waitFor("Boolean(document.querySelector('.director-dialog[role=dialog][data-state=open]'))");
  await waitFor("Boolean(document.querySelector('.director-viewport canvas, .director-viewport [role=alert]'))");
  if (await evaluate("Boolean(document.querySelector('.director-viewport canvas'))")) {
    await clickElement("document.querySelector('.director-capture-button')");
    const savedNodes = "JSON.parse(localStorage.getItem('worldbase.creative-canvas.projects.v1')).projects[0].nodes";
    await waitFor(`${savedNodes}.some(node => node.mime === 'image/png' && node.title.includes('导演测试场景'))`);
    if (await evaluate("typeof MediaRecorder === 'function' && MediaRecorder.isTypeSupported('video/webm')")) {
      await evaluate(`(() => {
        const duration = document.querySelector('.director-duration input');
        duration.value = '0.5';
        duration.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      const directorButton = text => `[...document.querySelectorAll('.director-dialog button')].find(button => button.textContent.trim() === '${text}')`;
      await clickElement(directorButton('记录关键帧'));
      await evaluate(`(() => {
        const time = document.querySelector('.director-timeline-track input');
        time.value = '0.5';
        time.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await clickElement(directorButton('记录关键帧'));
      await clickElement(directorButton('导出动画视频到画布'));
      await waitFor(`${savedNodes}.some(node => node.mime === 'video/webm' && node.title.includes('导演测试场景'))`);
      assert.equal(await evaluate(`${savedEdges}.filter(edge => edge.role === 'camera-capture').length`), 2);
    }
  }
  await clickElement("document.querySelector('.director-dialog header button')");
  await focusCanvasTool(1);
  await clickElement("document.querySelector('.canvas-actions [aria-label=节点参数]')");
  await waitFor("document.querySelector('.shot-card .shot-info strong')?.textContent.includes('测试镜头')");
  await clickElement("document.querySelector('.shot-commands button:last-child')");
  await waitFor("Boolean(document.querySelector('.video-settings'))");
  assert.equal(await evaluate("document.querySelector('.video-settings input[type=radio]:checked')?.value"), 'frames');
  await clickElement("document.querySelector('.canvas-back')");
  await waitFor("Boolean(document.querySelector('.canvas-reel .still')) && !document.querySelector('.story')");
  await clickElement("document.querySelector('.canvas-back')");
  await waitFor("Boolean(document.querySelector('.studio-tabs [data-view=projects][aria-pressed=true]'))");
  assert.equal(await evaluate("Boolean(document.querySelector('.canvas-stage, .canvas-asset-picker'))"), false);
  await clickElement("document.querySelector('.project-open')");
  await waitFor("Boolean(document.querySelector('.agent-main .history-trigger'))");
  await clickElement("document.querySelector('.agent-main .history-trigger')");
  await waitFor("Boolean(document.querySelector('.conversation-turn .tool-group.completed'))");
  await clickElement("document.querySelector('.canvas-back')");
  await evaluate("delete window.__studioTestStage");
  // Start projects from the library using the same buttons as the desktop UI.
  const studioClick = selector => clickElement(`document.querySelector(${JSON.stringify(selector)})`);
  const projectList = "JSON.parse(localStorage.getItem('worldbase.creative-canvas.projects.v1')).projects";
  const countsBeforeStarts = await evaluate('window.__quickMedia.counts');
  await waitFor("document.querySelector('.toggle-samples')?.offsetWidth > 0");
  await call('Emulation.setDeviceMetricsOverride', { width: 1200, height: 800, deviceScaleFactor: 1, mobile: false });
  await evaluate("document.documentElement.dataset.theme = 'light'");
  await studioClick('[data-start=director]');
  await waitFor("Boolean(document.querySelector('.director-dialog header button'))");
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.director-dialog')).backgroundColor"), 'rgb(255, 255, 255)');
  await studioClick('.director-dialog header button');
  await waitFor("document.querySelector('.toggle-samples')?.offsetWidth > 0");
  assert.equal(await evaluate(`${projectList}.length`), 1, 'cancelling a new stage does not leave a project');
  await studioClick('.toggle-samples');
  await studioClick('[data-example=train]');
  await waitFor("document.querySelector('.sample-copy img')?.naturalWidth > 0");
  await capturePolish('studio-template');
  await studioClick('.confirm-project');
  await waitFor("document.querySelectorAll('.shot-card').length === 3 && document.querySelector('.frames img')?.naturalWidth > 0");
  assert.equal(await evaluate(`${projectList}[0].title`), '开往盛夏');
  await capturePolish('studio-template-board');
  await studioClick('[data-view=canvas]');
  await waitFor("document.querySelectorAll('.canvas-reel .still').length === 3");
  await pause(320);
  await capturePolish('studio-template-canvas');
  await evaluate("document.documentElement.dataset.theme = 'dark'");
  await waitFor("getComputedStyle(document.querySelector('.cc-viewport')).getPropertyValue('--cc-edge').trim() === '#61646e'");
  await capturePolish('studio-draft-dark');
  await evaluate("document.documentElement.dataset.theme = 'light'");
  await waitFor("getComputedStyle(document.querySelector('.cc-viewport')).getPropertyValue('--cc-edge').trim() === '#9199aa'");
  await studioClick('.canvas-back');
  await studioClick('[data-start=edit]');
  await waitFor("Boolean(document.querySelector('.video-drop'))");
  await evaluate(`(async () => {
    const input = document.querySelector('.project-dialog input[type=file]');
    const clip = await (await fetch(window.__quickMedia.videos[0].src)).blob();
    const list = new DataTransfer();
    for (const name of ['片尾.webm', '开场.webm']) list.items.add(new File([clip], name, {type: 'video/webm'}));
    input.files = list.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await studioClick('.video-order li:first-child button:nth-of-type(2)');
  await waitFor("document.querySelector('.video-order li span')?.title === '开场.webm'");
  await capturePolish('studio-import');
  await studioClick('.confirm-project');
  await waitFor("document.querySelectorAll('.segment').length === 2 && document.querySelector('.screen video')?.videoHeight === 480");
  assert.equal(await evaluate(`${projectList}[0].title`), '开场');
  assert.deepEqual(await evaluate(`${projectList}[0].nodes.filter(node => node.kind === 'video').map(node => node.title)`), ['开场.webm', '片尾.webm']);
  await studioClick('[data-view=canvas]');
  await studioClick('.canvas-back');
  await waitFor("document.querySelectorAll('.project-open').length === 3");
  assert.equal(await evaluate("document.querySelectorAll('.project-shortcuts [title=打开剪辑]').length"), 3);
  await capturePolish('studio-project-grid');
  await studioClick('.project-view button:last-child');
  await waitFor("Boolean(document.querySelector('.rows .project-open'))");
  await capturePolish('studio-project-rows');
  await studioClick('.project-view button:first-child');
  await studioClick('[data-view=materials]');
  const localPoster = "[...document.querySelectorAll('.lib-extra-preview')].find(b => b.title === '开往盛夏.jpg')";
  await waitFor(`Boolean(${localPoster})`);
  await capturePolish('studio-materials');
  await studioClick('.canvas-assets .lib-search');
  await call('Input.insertText', {text: '开往盛夏'});
  await studioClick('.studio-tabs [data-view=projects]');
  await studioClick('.studio-tabs [data-view=materials]');
  await waitFor(`document.querySelector('.canvas-assets .lib-search').value === '开往盛夏' && Boolean(${localPoster})`);
  await clickElement(localPoster);
  await studioClick('.lib-media-commands .lib-reference');
  await waitFor("document.querySelector('.quick-back')?.textContent.includes('返回素材库') && document.querySelector('.quick-to-project')?.offsetWidth > 0");
  assert.equal(await evaluate("document.querySelector('.quick-preview-image').alt"), '开往盛夏.jpg');
  await studioClick('.quick-result-video');
  await waitFor("document.querySelector('.quick-video-mode input[value=frames]')?.checked && document.querySelector('.quick-references select')?.selectedOptions[0]?.textContent === '开往盛夏.jpg'");
  await capturePolish('studio-first-frame');
  await studioClick('.quick-to-project');
  await studioClick('.target-list button:nth-child(2)');
  await studioClick('.confirm-project');
  await waitFor("document.querySelector('.canvas-stage .cc-viewport')?.offsetWidth > 0");
  assert.equal(await evaluate(`${projectList}[0].nodes.length`), 4);
  await studioClick('.canvas-undo');
  assert.equal(await evaluate(`${projectList}[0].nodes.length`), 3);
  await studioClick('.task-trigger');
  await waitFor("document.querySelector('.queue-item[data-kind=video].is-success')");
  await studioClick('.queue-item[data-kind=video] .queue-details');
  await waitFor("document.querySelector('.queue-item video')?.videoHeight === 480 && document.querySelector('.queue-add')?.textContent.includes('添加到画布')");
  await studioClick('.queue-add');
  await waitFor(`!document.querySelector('.task-panel') && ${projectList}[0].nodes.length === 4`);
  assert.equal(await evaluate(`${projectList}[0].nodes.at(-1).kind`), 'video');
  await settleAssistant();
  await studioClick('.agent-composer textarea');
  await waitFor("!!document.querySelector('[data-assist=check]')");
  await settleAssistant();
  await studioClick('[data-assist=check]');
  const checkVideo = "document.querySelector('.cc-video-playback video')";
  await waitFor(`${checkVideo}?.paused && document.querySelector('.frame-review img')?.naturalHeight === 480`);
  assert.equal(await evaluate(`${checkVideo}.currentTime`), 0, 'unplayed clip opens paused at frame zero');
  assert.equal(await evaluate("document.querySelector('.agent-composer .send-btn').disabled"), true, 'review requires vision support');
  await evaluate(`${checkVideo}.currentTime = .3`);
  await waitFor(`!${checkVideo}.seeking`);
  await settleAssistant();
  await studioClick('.frame-review button');
  await waitFor(`${checkVideo}.paused && ${checkVideo}.currentTime >= .29 && document.querySelector('.frame-review img')?.naturalHeight === 480`);
  await studioClick('[data-assist=chat]');
  await waitFor("!document.querySelector('.frame-review')");
  await studioClick('.canvas-undo');
  assert.equal(await evaluate(`${projectList}[0].nodes.length`), 3);
  await studioClick('.canvas-back');
  await studioClick('.task-trigger');
  await waitFor("document.querySelector('.queue-item[data-kind=image].is-success')");
  await studioClick('.queue-item[data-kind=image] .queue-details');
  await waitFor("document.querySelector('.detail-send')?.textContent.includes('加入项目') && !document.querySelector('.task-panel')");
  await capturePolish('studio-queue-result');
  await studioClick('.detail-send');
  await waitFor("document.querySelector('.project-dialog .target-list') && !document.querySelector('.detail-overlay')");
  await pressKey('Escape', 27);
  await waitFor("!document.querySelector('.project-dialog')");
  await evaluate("window.__quickMedia.videos.push({id:'failed-clip', title:'上次未生成的镜头', status:'error', error:'任务已中断'})");
  await studioClick('.task-trigger');
  await waitFor("document.querySelector('.task-panel .queue-item.is-error') && document.querySelector('.queue-clear')");
  await capturePolish('studio-queue-light');
  await studioClick('.queue-clear');
  await waitFor("!document.querySelector('.task-panel .queue-item.is-success') && !!document.querySelector('.task-panel .queue-item.is-error')");
  await studioClick('.queue-filter button[data-filter=failed]');
  assert.equal(await evaluate("document.querySelectorAll('.queue-item.is-error').length"), 1);
  assert.ok(await evaluate("Boolean(document.querySelector('.queue-retry-all'))"));
  await evaluate("window.__quickMedia.videos.push({id:'bad-resolution', title:'海边日落原始提示词', status:'error', error:'HTTP 400 invalid resolution. sk-private-123', repair:'resolution'})");
  await waitFor("document.querySelector('.queue-error[data-cause=parameters] .recovery-ai')");
  await studioClick('.queue-error[data-cause=parameters] .recovery-ai');
  await waitFor("document.querySelector('.queue-error .recovery-advice')?.textContent.includes('分辨率')");
  assert.doesNotMatch(await evaluate("window.__quickMedia.requests.text"), /sk-private|海边日落|bad-resolution/);
  assert.equal(await evaluate("window.__quickMedia.repairs?.length || 0"), 0, 'advice never submits a media request');
  await capturePolish('studio-repair');
  await studioClick('.queue-error[data-cause=parameters] .recovery-retry');
  await waitFor("!document.querySelector('.queue-error[data-cause=parameters]')");
  assert.deepEqual(await evaluate("window.__quickMedia.repairs"), [{ id: 'bad-resolution', field: 'resolution' }]);
  await studioClick('.queue-item.is-error .queue-icon-btn');
  await waitFor("!document.querySelector('.queue-item.is-error')");
  await pressKey('Escape', 27);
  await waitFor("!document.querySelector('.task-panel')");
  assert.equal(await evaluate(`${projectList}.length`), 3);
  console.log('Studio queue: keyboard navigation, status filters, preview, sending to a project, undo and failure retention passed');
  assert.deepEqual(await evaluate('window.__quickMedia.counts'), countsBeforeStarts, 'preview, references and project starts never submit jobs');
  await studioClick('[data-start=script]');
  await waitFor("document.querySelector('.composer .example img')?.naturalWidth > 0");
  await evaluate(`window.__canvasField = ${assistantInput}; void 0`);
  await capturePolish('studio-ai-brief');
  await waitFor("document.activeElement.matches('.agent-main[data-scope=task] .agent-composer textarea')");
  await studioClick('[data-assist=chat]');
  await waitFor(`${agentBox}.dataset.collapsed === 'false' && !${agentBox}.querySelector('.composer')`);
  await waitFor(`document.activeElement === window.__canvasField`);
  await call('Input.insertText', { text: '拍一趟夏天的海边列车' });
  await studioClick('[data-assist=board]');
  await waitFor(`${agentBox}.querySelector('.composer') && ${assistantInput}.value === ''`);
  await studioClick('.reuse-draft');
  await waitFor(`${assistantInput}.value === '拍一趟夏天的海边列车'`);
  await studioClick('[data-assist=chat]');
  await waitFor(`${agentBox}.dataset.collapsed === 'false' && ${assistantInput}.value === '拍一趟夏天的海边列车'`);
  await waitFor(`document.activeElement === window.__canvasField`);
  await studioClick('[data-assist=board]');
  await waitFor(`${agentBox}.querySelector('.composer') && ${assistantInput}.value === '拍一趟夏天的海边列车'`);
  await settleAssistant();
  await studioClick('.agent-composer .send-btn');
  await waitFor("document.querySelectorAll('.composer li').length === 2");
  assert.equal(await evaluate("window.__quickMedia.requests.text"), '拍一趟夏天的海边列车');
  await waitFor(`${agentBox}.querySelector('.conversation-history .composer') && window.__canvasField === ${assistantInput} && ${assistantInput}.offsetHeight > 0`);
  await capturePolish('studio-ai-plan');
  await studioClick('.apply-shots');
  await waitFor("document.querySelectorAll('.shot-card').length === 2");
  await studioClick('.refine');
  await waitFor("document.querySelector('.suggestion p')?.textContent.includes('窗帘')");
  await studioClick('.suggestion button');
  await waitFor("document.querySelector('.shot-form textarea')?.value.includes('窗帘')");
  await capturePolish('studio-ai-shot');
  await settleAssistant();
  await studioClick('.draw-frame');
  await waitFor("!document.querySelector('.confirm-frames')?.disabled && !!document.querySelector('.confirm-frames')");
  assert.deepEqual(await evaluate('window.__quickMedia.counts'), countsBeforeStarts, 'a text plan and image preview never submit media');
  await studioClick('.confirm-frames');
  await waitFor("document.querySelector('.monitor img')?.naturalWidth > 0 && document.querySelector('.frames img')?.naturalWidth > 0");
  assert.equal(await evaluate('window.__quickMedia.counts.image'), countsBeforeStarts.image + 1);
  assert.equal(await evaluate('window.__quickMedia.requests.image.prompt'), '逆光下窗帘轻摆，列车越过石桥。');
  await studioClick('.shot-commands button:first-child');
  await waitFor("document.querySelector('.director-dialog .agent-composer textarea')?.value.includes('缓慢推近')");
  assert.ok(await evaluate(`document.querySelectorAll('.creative-canvas-agent').length === 1 && ${assistantInput} === window.__canvasField`), 'director moves the same composer into its focus trap');
  await waitFor(`${agentBox}.querySelector('.conversation-history .director-ai') && ${agentBox}.querySelector('[data-assist=director]').getAttribute('aria-pressed') === 'true'`);
  await studioClick('[data-assist=chat]');
  await waitFor(`window.__canvasField === ${assistantInput} && ${assistantInput}.value === '拍一趟夏天的海边列车' && ${assistantInput}.offsetHeight > 0`);
  await studioClick('[data-assist=director]');
  await waitFor(`${assistantInput}.value.includes('缓慢推近') && ${assistantInput}.offsetHeight > 0`);
  await settleAssistant();
  await capturePolish('studio-ai-director');
  assert.ok(await evaluate(`(() => {
    const shot = document.querySelector('.director-viewport canvas').getBoundingClientRect();
    const box = ${agentBox}.getBoundingClientRect();
    return box.left > shot.x + shot.width / 2 && box.right > shot.right;
  })()`), 'assistant clears the center of the shot and can extend beyond the viewport');
  await studioClick('.assistant-toggle');
  await waitFor("!!document.querySelector('.director-starters button:last-child')");
  await studioClick('.director-starters button:last-child');
  await waitFor("document.querySelectorAll('.director-object-tools select option').length === 6");
  await capturePolish('studio-director-street');
  await studioClick('.assistant-handle');
  await waitFor(`${assistantInput} === window.__canvasField && ${assistantInput}.offsetHeight > 0`);
  await studioClick('.director-dialog header button');
  await studioClick('[data-view=cut]');
  await waitFor("document.querySelector('.cut-asset[data-kind=image]') && !document.querySelector('.segment')");
  await studioClick('.cut-asset[data-kind=image]');
  await waitFor("document.querySelectorAll('.segment').length === 1 && document.querySelector('.screen img')?.naturalWidth > 0");
  assert.ok(await evaluate(`${assistantInput} === window.__canvasField && ${projectList}[0].conversation.length >= 4`), 'timeline and storyboard share one field and project history');
  await capturePolish('studio-ai-cut');
  await studioClick('.canvas-back');
  await waitFor("!document.querySelector('.story, .cut-room') && document.querySelectorAll('.canvas-reel .still').length === 2");
  console.log('AI storyboard: preview, refinement, explicit image generation, director handoff and independent edit passed');
  await studioClick('.canvas-back');
  await studioClick('[data-start=canvas]');
  await waitFor("!!document.querySelector('.canvas-empty')");
  const checkCanvasDock = async (width, panel = '') => {
    await waitFor(`Math.abs(document.querySelector('.canvas-stage').offsetWidth - ${width}) < 2`);
    await pause(180);
    const issues = await evaluate(`(() => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect();
      const stage = rect('.canvas-stage');
      const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
      const controls = ['.cc-hud', '.agent-main .chat-input', '.canvas-actions', ${JSON.stringify(panel)}].filter(Boolean);
      const issues = [];
      controls.forEach((selector, index) => {
        const a = rect(selector);
        if (!a.width || !a.height || a.left < stage.left || a.top < stage.top || a.right > stage.right + 1 || a.bottom > stage.bottom + 1) issues.push([selector, 'outside', a.toJSON()]);
        for (const other of controls.slice(index+1)) {
          if (overlaps(a, rect(other))) issues.push([selector, other, a.toJSON(), rect(other).toJSON()]);
        }
      });
      for (const s of ['.cc-zoom-value', '.agent-main .chat-input textarea', '.agent-main .chat-input .send-btn', '.canvas-materials-button']) {
        const a = rect(s);
        if (!document.elementFromPoint(a.x + a.width / 2, a.y + a.height / 2)?.closest(s)) issues.push([s, 'covered']);
      }
      return issues;
    })()`);
    assert.deepEqual(issues, [], `Canvas controls at ${width}px: ${JSON.stringify(issues)}`);
  };
  await checkCanvasDock(1200, '.canvas-empty');
  await studioClick('.test-canvas-workspace');
  await checkCanvasDock(840, '.canvas-empty');
  await capturePolish('canvas-workspace');
  await evaluate("document.querySelector('.workspace-resize-handle').focus()");
  await pressKey('End', 35);
  await checkCanvasDock(360, '.canvas-empty');
  await studioClick('.agent-main .chat-input textarea');
  await checkCanvasDock(360, '.canvas-empty');
  await capturePolish('canvas-workspace-narrow');
  await call('Emulation.setDeviceMetricsOverride', { width: 920, height: 480, deviceScaleFactor: 1, mobile: false });
  await checkCanvasDock(360, '.canvas-empty');
  await call('Emulation.setDeviceMetricsOverride', { width: 1200, height: 800, deviceScaleFactor: 1, mobile: false });
  await checkCanvasDock(360, '.canvas-empty');
  await studioClick('.cc-hud [aria-label="Zoom in"]');
  await waitFor(`${readCamera}.zoom === 125`);
  await studioClick('.canvas-materials-button');
  await waitFor("!!document.querySelector('.canvas-asset-picker .lib-add-canvas')");
  await checkCanvasDock(360, '.canvas-asset-picker');
  await studioClick('.canvas-asset-picker .lib-search');
  await call('Input.insertText', { text: '开往盛夏.jpg' });
  const localFrame = ".canvas-asset-picker .lib-extra-asset .lib-extra-actions button[aria-label*='开往盛夏.jpg']";
  await waitFor(`!!document.querySelector(${JSON.stringify(localFrame)})`);
  await studioClick(localFrame);
  await studioClick('.lib-picker-close');
  await waitFor("document.querySelectorAll('.cc-port').length === 2");
  await checkCanvasDock(360);
  const nodeCenter = `(() => {
    const a = document.querySelector('.cc-port-in').getBoundingClientRect();
    const b = document.querySelector('.cc-port-out').getBoundingClientRect();
    return { x: (a.left+b.right)/2, y: (a.top+a.bottom)/2 };
  })()`;
  const smallCenter = await evaluate(nodeCenter);
  const smallZoom = (await evaluate(readCamera)).zoom;
  await studioClick('.test-canvas-workspace');
  await checkCanvasDock(1200);
  const sourcePoint = await evaluate(nodeCenter);
  assert.ok(Math.abs(sourcePoint.x - smallCenter.x - 420) < 2, 'workspace close preserves the world center');
  assert.equal((await evaluate(readCamera)).zoom, smallZoom);
  const originalPosition = await evaluate(`${projectList}[0].nodes.map(n => [n.id, n.x, n.y])`);
  await studioClick('.canvas-actions [aria-label=节点参数]');
  await waitFor("!!document.querySelector('.studio-image-settings .generate-btn')");
  await evaluate(`(() => {
    window.__canvasField = ${assistantInput};
    const prompt = document.querySelector('#studio-prompt');
    prompt.value = '蓝色纸船';
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await studioClick('.studio-image-settings .optimize-btn');
  await waitFor(`document.querySelector('.agent-main .optimize-task') && ${assistantInput}.value === '晨光下的蓝色纸船'`);
  assert.equal(await evaluate("document.querySelector('#studio-prompt').value"), '蓝色纸船', 'optimization waits for confirmation');
  assert.ok(await evaluate(`window.__canvasField === ${assistantInput} && ${agentBox}.querySelectorAll('textarea').length === 1`));
  await settleAssistant();
  await studioClick('.agent-composer .send-btn');
  await waitFor("document.querySelector('#studio-prompt').value === '晨光下的蓝色纸船' && !document.querySelector('.optimize-task')");
  assert.ok(await evaluate(`window.__canvasField === ${assistantInput} && ${agentBox}.dataset.scope === 'node'`));
  await studioClick('.studio-image-settings-close');
  await settleAssistant();
  await evaluate(`(async () => {
    const config = await window.electronAPI.getProviders();
    config.providers.find(p => p.id === 'main').modelCapabilities['gpt-test'] = { visionUnderstanding: true };
    window.__quickMedia.updateProviders(config);
  })()`);
  await studioClick('.agent-composer textarea');
  await waitFor("!!document.querySelector('[data-assist=check]')");
  await settleAssistant();
  await studioClick('[data-assist=check]');
  await waitFor("document.querySelector('.frame-review img')?.naturalWidth > 0 && !document.querySelector('.agent-composer .send-btn').disabled");
  assert.ok(await evaluate('!window.__quickMedia.requests.review'), 'review waits for explicit submission');
  await settleAssistant();
  await studioClick('.agent-composer .send-btn');
  await waitFor("document.querySelector('.conversation-history')?.innerText.includes('建议给列车前方保留空间')");
  assert.equal(await evaluate('window.__quickMedia.requests.review.jpeg'), true);
  assert.ok(await evaluate(`window.__canvasField === ${assistantInput} && ${assistantInput}.offsetHeight > 0`));
  await settleAssistant();
  await capturePolish('canvas-frame-review');
  await studioClick('.agent-composer textarea');
  await call('Input.insertText', { text: '左边还要多留一点吗？' });
  await studioClick('.agent-composer .send-btn');
  await waitFor("window.__quickMedia.requests.review.previous === '建议给列车前方保留空间。'");
  await studioClick('[data-assist=chat]');
  await settleAssistant();
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', ...sourcePoint, button: 'left', buttons: 1, clickCount: 1 });
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sourcePoint.x + 12, y: sourcePoint.y, button: 'left', buttons: 1 });
  await waitFor("!!document.querySelector('.editor-drop.dragging')");
  const dropPoint = await evaluate("(() => { const r = document.querySelector('.editor-drop').getBoundingClientRect(); return { x: r.x + r.width/2, y: r.y + r.height/2 }; })()");
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...dropPoint, button: 'left', buttons: 1 });
  await waitFor("!!document.querySelector('.editor-drop.over')");
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...dropPoint, button: 'left', clickCount: 1 });
  await waitFor("document.querySelectorAll('.cut-room .segment').length === 1");
  assert.deepEqual(await evaluate(`${projectList}[0].nodes.filter(n => n.kind !== 'sequence').map(n => [n.id, n.x, n.y])`), originalPosition);
  assert.equal(await evaluate(`${projectList}[0].nodes.some(n => n.kind === 'sequence' && !n.timeline)`), false);
  await waitFor("document.querySelector('.cut-room .screen img')?.naturalWidth > 0");
  await evaluate(`(() => {
    const seconds = document.querySelector('.trim-panel input[type=number]');
    seconds.value = '0.5';
    seconds.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor(`${projectList}[0].edges.some(e => e.cut?.end === 0.5)`);
  await studioClick('.cut-header .line button');
  await waitFor(`document.querySelector('.cut-header a[download]') && ${projectList}[0].edges.some(e => e.role === 'render')`);
  await capturePolish('canvas-export');
  await studioClick('.canvas-back');
  await studioClick('.canvas-back');
  await waitFor("!!document.querySelector('.project-shortcuts [title=打开剪辑]')");
  await studioClick('.project-shortcuts [title=打开剪辑]');
  await waitFor("document.querySelectorAll('.cut-room .segment').length === 1 && document.querySelector('.trim-panel input[type=number]')?.value === '0.5'");
  await studioClick('[data-new-track=video]');
  await studioClick('[data-new-track=audio]');
  await waitFor("document.querySelector('[data-lane=V2]') && document.querySelector('[data-lane=A2]')");
  const dragToLane = async (source, lane, ratio) => evaluate(`(async () => {
    const from = document.querySelector(${JSON.stringify(source)});
    const to = document.querySelector('[data-lane=${lane}]');
    const dataTransfer = new DataTransfer();
    const box = to.getBoundingClientRect();
    const send = (el, type, x) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true,
      dataTransfer, clientX: x, clientY: box.y + 12 }));
    send(from, 'dragstart', from.getBoundingClientRect().left);
    await Promise.resolve();
    send(to, 'dragover', box.x + box.width * ${ratio});
    send(to, 'drop', box.x + box.width * ${ratio});
    send(from, 'dragend', box.x);
  })()`);
  await dragToLane('.cut-asset[data-kind=image]', 'V2', .2);
  await waitFor("document.querySelector('[data-lane=V2] .segment') && document.querySelectorAll('.cut-room .screen img').length === 2");
  await studioClick('.inset-preset');
  await waitFor("document.querySelectorAll('.cut-room .screen img')[1]?.style.width === '36%'");
  const beforeZoom = await evaluate("document.querySelector('.track-scroll .tracks').clientWidth");
  await studioClick('.zoom-tools [aria-label=放大]');
  await waitFor(`document.querySelector('.track-scroll .tracks').clientWidth >= ${beforeZoom * 1.9}`);
  await evaluate(`(() => {
    const el = document.querySelector('.track-scroll');
    const b = el.getBoundingClientRect();
    el.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, clientX: b.x + b.width / 2, deltaY: -55, cancelable: true }));
  })()`);
  await waitFor(`document.querySelector('.track-scroll .tracks').clientWidth > ${beforeZoom * 3} && document.querySelector('.track-scroll').scrollLeft > 0`);
  await studioClick('.zoom-tools .zoom');
  await waitFor(`Math.abs(document.querySelector('.track-scroll .tracks').clientWidth - ${beforeZoom}) <= 1`);
  await studioClick('[data-toggle-track=V2]');
  await waitFor("document.querySelectorAll('.screen img').length === 1");
  await studioClick('[data-toggle-track=V2]');
  await waitFor("document.querySelectorAll('.screen img').length === 2");
  await capturePolish('canvas-multitrack');
  const beforePlan = await evaluate(`${projectList}[0].edges.filter(e => e.role === 'sequence')`);
  await evaluate(`window.__canvasField = ${assistantInput}; void 0`);
  await studioClick('.ai-edit');
  await waitFor("!!document.querySelector('.agent-main[data-scope=task] .agent-composer textarea')");
  await waitFor("document.activeElement.matches('.agent-main[data-scope=task] .agent-composer textarea')");
  await call('Input.insertText', { text: '剪成一秒半，开头右下角放画中画' });
  await waitFor("!!document.querySelector('.agent-composer .send-btn:enabled')");
  await studioClick('.agent-composer .send-btn');
  await waitFor("document.querySelectorAll('.cut-ai-preview li').length === 3");
  assert.deepEqual(await evaluate(`${projectList}[0].edges.filter(e => e.role === 'sequence')`), beforePlan);
  assert.equal(await evaluate("JSON.parse(window.__quickMedia.requests.text).current.length"), 2);
  await waitFor("document.querySelectorAll('.review-player .frame img').length === 2");
  await waitFor(`window.__canvasField === ${assistantInput} && ${assistantInput}.offsetHeight > 0 && ${agentBox}.querySelector('.conversation-history .cut-ai-preview')`);
  await settleAssistant();
  await capturePolish('canvas-ai-edit');
  await studioClick('.review-play');
  await waitFor("document.querySelectorAll('.review-player .frame img').length === 1 && document.querySelectorAll('.cut-room .timeline .segment').length === 2");
  await studioClick('.cut-ai-apply');
  await waitFor("!document.querySelector('.cut-ai-panel') && document.querySelectorAll('[data-lane=V1] .segment').length === 2 && document.querySelectorAll('.screen img').length === 2");
  await studioClick('.cut-header [aria-label=撤销]');
  await waitFor("document.querySelectorAll('.timeline .segment').length === 2");
  assert.deepEqual(await evaluate(`${projectList}[0].edges.filter(e => e.role === 'sequence')`), beforePlan);
  await studioClick('.cut-header [aria-label=重做]');
  await waitFor("document.querySelectorAll('.timeline .segment').length === 3");
  // Import one second of silent PCM and reuse it on a second audio lane.
  await evaluate(`(() => {
    const input = document.querySelector('.canvas-layout > input[type=file][accept^="video/mp4"]');
    const wav = new DataView(new ArrayBuffer(16044));
    for (const [at, word] of [[0, 'RIFF'], [8, 'WAVEfmt '], [36, 'data']]) {
      [...word].forEach((c, i) => wav.setUint8(at + i, c.charCodeAt(0)));
    }
    for (const [at, value] of [[4, 16036], [16, 16], [24, 8000], [28, 16000], [40, 16000]]) wav.setUint32(at, value, true);
    for (const [at, value] of [[20, 1], [22, 1], [32, 2], [34, 16]]) wav.setUint16(at, value, true);
    const files = new DataTransfer();
    files.items.add(new File([wav.buffer], '列车环境音.wav', { type: 'audio/wav' }));
    input.files = files.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor("document.querySelector('[data-lane=A1] .segment') && document.querySelector('.screen audio')?.readyState > 0");
  await dragToLane('[data-lane=A1] .segment', 'A2', .2);
  await waitFor("!document.querySelector('[data-lane=A1] .segment') && !!document.querySelector('[data-lane=A2] .segment')");
  await studioClick('.cut-asset[data-kind=audio]');
  await waitFor("document.querySelector('[data-lane=A1] .segment') && document.querySelectorAll('.timeline .segment').length === 5");
  await studioClick('[data-lane=V2] .segment');
  await waitFor("document.querySelectorAll('.screen audio').length === 2 && document.querySelectorAll('.screen img').length === 2");
  await studioClick('[data-toggle-track=A2]');
  await waitFor("document.querySelectorAll('.screen audio').length === 1");
  await studioClick('[data-toggle-track=A2]');
  await waitFor("document.querySelectorAll('.screen audio').length === 2");
  await capturePolish('canvas-audio-mix');
  await studioClick('.transform-trigger');
  await waitFor("!!document.querySelector('[data-transform=scale]')");
  await evaluate(`(() => {
    const scale = document.querySelector('[data-transform=scale]');
    scale.value = '2.25';
    scale.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitFor("document.querySelectorAll('.screen img')[1]?.style.width === '225%'");
  assert.equal(await evaluate(`${projectList}[0].edges.some(e => e.cut?.scale === 2.25)`), false);
  await evaluate("document.querySelector('[data-transform=scale]').dispatchEvent(new Event('change', { bubbles: true }))");
  await waitFor(`${projectList}[0].edges.some(e => e.cut?.scale === 2.25)`);
  await studioClick('.cut-header [aria-label=撤销]');
  await waitFor(`!${projectList}[0].edges.some(e => e.cut?.scale === 2.25) && document.querySelectorAll('.screen img')[1]?.style.width === '40%'`);
  await studioClick('.transport button:nth-child(2)');
  await waitFor("document.querySelectorAll('.screen img').length === 1 && document.querySelector('.transport [aria-label=暂停]')");
  await waitFor("document.querySelector('.transport [aria-label=连播]')");
  await studioClick('.cut-header .line button');
  await waitFor("!!document.querySelector('.cut-header a[download]')");
  console.log('Video and audio tracks, drag placement, zoom, layering, AI proposal, undo/redo, playback and export passed');
  console.log('Canvas workspace resize, compact/focused prompts, tool access and direct media drag into edit passed');
  await evaluate("document.documentElement.dataset.theme = 'dark'");
  await call('Emulation.clearDeviceMetricsOverride');
  console.log('Studio starts: template, local edit ordering, asset to first frame, adding to a project and undo passed');
  console.log('Creative Canvas: single-line composer, Markdown transcript, persisted tool cards, director, storyboard, materials, and canvas editing passed');
  await studioClick('.canvas-back');
  await studioClick('.canvas-back');
  await evaluate("window.__businessTest.polish('scheduled')");
  await waitFor("document.querySelectorAll('.st-report-item').length === 4");
  for(const theme of ['light','dark']) {
    await evaluate(`document.documentElement.dataset.theme='${theme}'`);await pause(220);
    const scheduled=await evaluate(`(() => {const search=document.querySelector('.st-search'),input=search.querySelector('input'),s=getComputedStyle(input),count=getComputedStyle(document.querySelector('.st-list-count'));return {searchBg:s.backgroundColor,searchHeight:search.offsetHeight,inputHeight:input.offsetHeight,countFont:count.fontFamily,countBorder:count.borderTopWidth}})()`);
    assert.equal(scheduled.searchBg,'rgba(0, 0, 0, 0)');assert.equal(scheduled.searchHeight,36);assert.equal(scheduled.inputHeight,36);assert.ok(!scheduled.countFont.includes('mono'));assert.equal(scheduled.countBorder,'0px');
    await clickElement("document.querySelector('.st-search input')");await call('Input.insertText',{text:'回归搜索'});
    await waitFor("Boolean(document.querySelector('.st-search-clear'))");await clickElement("document.querySelector('.st-search-clear')");await waitFor("document.querySelector('.st-search input').value === ''");
    const inset=await evaluate(`(() => {const main=document.querySelector('.st-main'),body=document.querySelector('.st-body'),r=main.getBoundingClientRect(),b=body.getBoundingClientRect(),s=getComputedStyle(main);return {top:r.top-b.top,bottom:b.bottom-r.bottom,right:b.right-r.right,left:parseFloat(s.marginLeft),radius:s.borderRadius,background:s.backgroundColor,outer:getComputedStyle(body).backgroundColor}})()`);
    assert.deepEqual([inset.top,inset.bottom,inset.right,inset.left],[16,16,16,0]);
    assert.equal(await evaluate("document.querySelector('.st-sidebar .st-hero') !== null && !document.querySelector('.st-hero-model,.st-hero-create,.st-list-empty')"),true);
    const cells=await evaluate(`(() => {const l=document.querySelector('.st-sidebar'),r=document.querySelector('.st-main'),a=l.getBoundingClientRect(),b=r.getBoundingClientRect();return {gap:b.left-a.right,top:Math.abs(a.top-b.top),bottom:Math.abs(a.bottom-b.bottom),radius:getComputedStyle(l).borderRadius}})()`);
    assert.deepEqual(cells,{gap:12,top:0,bottom:0,radius:'22px'});
    assert.equal(await evaluate("getComputedStyle(document.querySelector('.st-sidebar')).backgroundColor === getComputedStyle(document.querySelector('.st-main')).backgroundColor"),true);
    assert.equal(inset.radius,'22px');
    assert.equal(await evaluate("getComputedStyle(document.querySelector('.st-main')).cornerShape"),'superellipse(1.5)');

    assert.equal(inset.background,theme==='light'?'rgb(233, 238, 246)':'rgb(32, 45, 64)');
    const logRows = await evaluate(`Array.from(document.querySelectorAll('.st-report-item'), row => {
      const bounds = row.getBoundingClientRect();
      const content = row.querySelector('.st-report-item-content').getBoundingClientRect();
      const summary = row.querySelector('.st-report-preview');
      const action = row.querySelector('.st-report-open').getBoundingClientRect();
      return {
        icon: row.querySelector('.st-report-status-icon svg').dataset.icon,
        summary: summary.textContent,
        clamp: getComputedStyle(summary).webkitLineClamp,
        aligned: row.querySelector('.st-report-item-top strong').getBoundingClientRect().left === content.left
          && Math.abs(content.right - action.right) < 1,
        fits: row.scrollWidth <= row.clientWidth && action.right < bounds.right,
      };
    })`);
    assert.deepEqual(logRows.map(row => row.icon), ['success', 'error', 'refresh', 'clock']);
    assert.equal(logRows[0].summary, '工作进展 已完成部署，详见变更清单。');
    assert.ok(logRows.every(row => row.clamp === '2' && row.aligned && row.fits));
    await capturePolish(`scheduled-${theme}`);
  }
  await clickElement("document.querySelectorAll('.st-report-item')[1].querySelector('.st-report-open')");
  await waitFor("document.querySelector('.task-report-panel') && document.querySelector('.st-report-item.is-selected.is-failed')");
  assert.equal(await evaluate("document.querySelector('.st-report-item.is-selected').getAttribute('aria-pressed')"), 'true');
  await capturePolish('scheduled-report-selected');
  await clickElement("document.querySelector('.task-report-panel .trp-close')");
  await waitFor("!document.querySelector('.task-report-panel') && !document.querySelector('.st-report-item.is-selected')");
  console.log('Scheduled run history: status icons, plain-text previews, row alignment in both themes, and report selection passed');
  await evaluate("window.__businessTest.polish('online')");
  await waitFor("Boolean(document.querySelector('.online-discover-grid'))");
  for(const theme of ['light','dark']) {
    await evaluate(`document.documentElement.dataset.theme='${theme}'`);await pause(220);
    const modal=await evaluate(`(() => {const el=document.querySelector('.online-groups-dialog'),r=el.getBoundingClientRect(),identity=getComputedStyle(el.querySelector('.identity-card'));return {fits:r.x>=0&&r.y>=0&&r.right<=innerWidth&&r.bottom<=innerHeight,gradient:identity.backgroundImage,identityBorder:identity.borderTopWidth,panels:[...el.querySelectorAll('.online-panel')].map(p=>getComputedStyle(p).borderTopWidth)}})()`);
    assert.deepEqual(modal,{fits:true,gradient:'none',identityBorder:'0px',panels:['0px']});
    const peerCard=await evaluate(`(()=>{const row=document.querySelector('.online-peer-select'),identity=row.querySelector('.identity-card'),meta=row.nextElementSibling;return {row:row.getBoundingClientRect().toJSON(),identity:identity.getBoundingClientRect().toJSON(),meta:meta.getBoundingClientRect().toJSON()}})()`);
    assert.ok(peerCard.identity.top>=peerCard.row.top&&peerCard.identity.bottom<=peerCard.row.bottom,'identity fits discovery card header');
    assert.ok(peerCard.meta.top>=peerCard.row.bottom,'peer address stays below its identity');
    const discoveryLayout=await evaluate("(()=>{const root=document.querySelector('.online-groups-dialog'),body=root.querySelector('.online-discover'),list=root.querySelector('.online-peer-list'),status=root.querySelector('.online-status-card');return {pinned:!body.contains(status),listOverflow:getComputedStyle(list).overflowY,scrollers:[...root.querySelectorAll('*')].filter(e=>['auto','scroll'].includes(getComputedStyle(e).overflowY)&&e.scrollHeight>e.clientHeight+1).length,formVisible:Boolean(root.querySelector('input[placeholder]'))}})()");
    assert.deepEqual(discoveryLayout,{pinned:true,listOverflow:'visible',scrollers:1,formVisible:false});
    await capturePolish(`online-${theme}`);
  }
  await clickElement("document.querySelector('.online-peer-select')");
  await clickElement("document.querySelector('.online-create-trigger')");
  await waitFor("Boolean(document.querySelector('.online-create-dialog'))");
  assert.ok(await evaluate("document.querySelector('.online-create-dialog').textContent.includes('已选择 1 个世界')"));
  assert.equal(await evaluate("document.querySelector('.online-create-dialog .primary').disabled"),true);
  await evaluate("(()=>{const field=document.querySelector('.online-create-dialog input[maxlength=\"80\"]');field.value='测试创建表单';field.dispatchEvent(new Event('input',{bubbles:true}))})()");
  await pause(60);
  assert.equal(await evaluate("document.querySelector('.online-create-dialog .primary').disabled"),false);
  await capturePolish('online-create-dialog');
  await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await waitFor("!document.querySelector('.online-create-dialog')");
  assert.equal(await evaluate("Boolean(document.querySelector('.online-groups-dialog')) && Boolean(document.querySelector('.online-selection-actions'))"),true);
  await clickElement("document.querySelector('.online-groups-close')");await waitFor("!document.querySelector('.online-groups-dialog')");
  await evaluate("window.__businessTest.polish('icons')");
  await waitFor("Boolean(document.querySelector('.legacy-icon svg'))");
  for(const theme of ['light','dark']) {
    await evaluate(`document.documentElement.dataset.theme='${theme}'`);
    const glyphs=await evaluate(`(() => {const root=document.querySelector('.icon-regression'),legacy=[...root.querySelectorAll('.legacy-icon')];return {choices:root.querySelectorAll('.svg-choice svg').length,legacy:legacy.every(e=>e.querySelector('svg[data-icon]')&&!/\\p{Extended_Pictographic}/u.test(e.textContent)),sized:[...root.querySelectorAll('svg')].every(e=>e.getBoundingClientRect().width>0),content:root.querySelector('.icon-user-content').textContent}})()`);
    assert.equal(glyphs.choices,20);assert.equal(glyphs.legacy,true);assert.equal(glyphs.sized,true);assert.equal(glyphs.content,'用户消息 👋 不转换');
    await capturePolish(`svg-icons-${theme}`);
  }
  await clickElement("document.querySelector('.ui-icon-picker-trigger')");
  await waitFor("Boolean(document.querySelector('.ui-icon-picker-content'))");
  await clickElement("document.querySelector('.ui-icon-picker-content button[aria-label=flower]')");
  await waitFor("window.__businessTest.pickerIcon() === 'svg:flower'");
  assert.equal(await evaluate("Boolean(document.querySelector('.ui-icon-picker-trigger svg[data-icon=flower]'))"),true);
  await evaluate("window.__businessTest.polish('icon-picker')");
  await waitFor("Boolean(document.querySelector('.appearance-icon-grid button'))");
  assert.equal(await evaluate("Boolean(document.querySelector('emoji-picker'))"),false);
  await clickElement("document.querySelector('.appearance-icon-grid button[aria-label=rocket]')");
  await waitFor("Boolean(document.querySelector('.appearance-preview-icon svg[data-icon=rocket]'))");
  await capturePolish('svg-picker');
  await clickElement("document.querySelector('.appearance-btn-primary')");
  await waitFor("window.__businessTest.savedProjectIcon() === 'svg:rocket'");
  console.log('SVG icons: legacy mappings and SVG IDs in both themes, valid glyph sizes, project picker/save, unchanged message text passed');
  const controlButtons = "[...document.querySelectorAll('.titlebar-control')]";
  const controlDots = `${controlButtons}.map(button => getComputedStyle(button, '::before'))`;
  const controlColors = `${controlDots}.map(dot => dot.backgroundColor)`;
  const controlGlyphs = `${controlButtons}.map(button => getComputedStyle(button.querySelector('svg')).opacity)`;
  const controlsIdle = `${controlGlyphs}.every(opacity => opacity === '0')`;
  const controlsVisible = `${controlGlyphs}.every(opacity => opacity === '1')`;
  const dotColors = { close: 'rgb(255, 95, 87)', minimize: 'rgb(254, 188, 46)', maximize: 'rgb(40, 200, 64)' };
  for (const [platform, actions] of [
    ['Windows', ['minimize', 'maximize', 'close']],
    ['macOS', ['close', 'minimize', 'maximize']],
  ]) {
    await evaluate(`(() => {
      Object.defineProperty(navigator, 'userAgentData', { configurable: true, value: { platform: '${platform}' } });
      window.__businessTest.polish('island');
    })()`);
    await waitFor(`${controlButtons}.length === 3`);
    assert.deepEqual(await evaluate(`${controlButtons}.map(button => button.querySelector('svg').dataset.glyph)`), actions.map(action =>
      action === 'maximize' && platform === 'macOS' ? 'restore' : action));
    assert.ok(await evaluate(`(() => {
      const dock = document.querySelector('.island-regression .dock-bar');
      const rail = dock.getBoundingClientRect();
      const navigation = dock.querySelector('.dock-companion').getBoundingClientRect();
      const bar = document.querySelector('.titlebar.floating');
      const strip = bar.querySelector('.titlebar-drag');
      const controls = bar.querySelector('.titlebar-controls').getBoundingClientRect();
      const buttons = ${controlButtons};
      const bounds = buttons.map(button => button.getBoundingClientRect());
      const drag = dock.querySelector('.dock-drag-surface');
      return controls.top === rail.top && controls.left === rail.left && controls.right === rail.right
        && controls.height === 32 && controls.bottom < navigation.top
        && bounds.every((rect, index) => rect.top === bounds[0].top && rect.left >= rail.left
          && rect.right <= rail.right && (index === 0 || rect.left === bounds[index - 1].right))
        && ${controlDots}.every(dot => dot.width === '13px' && dot.height === '13px' && dot.cornerShape === 'round')
        && !bar.querySelector('.titlebar-island') && bar.offsetHeight === 0 && getComputedStyle(bar).pointerEvents === 'none'
        && strip.offsetHeight === 8 && getComputedStyle(strip).webkitAppRegion === 'drag'
        && strip.getBoundingClientRect().left >= controls.right
        && getComputedStyle(drag).webkitAppRegion === 'drag' && drag.getBoundingClientRect().top >= controls.bottom
        && buttons.every(button => button.type === 'button' && button.getAttribute('aria-label') && getComputedStyle(button).webkitAppRegion === 'no-drag');
    })()`), `${platform} controls fit in one row above the dock, without blocking drag regions`);
    const expectedColors = actions.map(action => dotColors[action]);
    for (const theme of ['light', 'dark']) {
      await evaluate(`document.documentElement.dataset.theme = '${theme}'`);
      await hoverElement("document.querySelector('.island-underlay')", false);
      await waitFor(controlsIdle);
      assert.deepEqual(await evaluate(controlColors), expectedColors);
      await hoverElement("document.querySelector('.titlebar-controls')", false);
      await waitFor(controlsVisible);
      assert.deepEqual(await evaluate(controlColors), expectedColors);
      await hoverElement("document.querySelector('.island-underlay')", false);
      await waitFor(controlsIdle);
      assert.deepEqual(await evaluate(controlColors), expectedColors);
    }
    if (platform === 'Windows') {
      await evaluate("document.querySelector('.island-underlay').focus()");
      await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: 8 });
      await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: 8 });
      await waitFor("document.querySelector('.titlebar-control:focus-visible')");
      await waitFor(controlsVisible);
      for (const action of actions) await clickElement(`document.querySelector('.titlebar-control.${action}')`);
      await waitFor("document.querySelector('.windows-controls [data-glyph=restore]')");
      await clickElement("document.querySelector('.island-underlay')");
      assert.deepEqual(await evaluate('window.__businessTest.windowEvents()'), { close: 1, minimize: 1, maximize: 1, underlay: 1 });
    }
    await evaluate("window.__businessTest.polish('outline')");
    await waitFor("!document.querySelector('.titlebar.floating')");
  }
  await evaluate('delete navigator.userAgentData');
  console.log('Window controls: compact rows, persistent color, hover and keyboard glyphs, restore, and pointer pass-through passed');
  await waitFor("document.querySelectorAll('.question-outline-item').length === 8");
  const outlineGeometry=await evaluate(`(()=>{const rail=document.querySelector('.question-outline'),list=rail.querySelector('.question-outline-list'),item=rail.querySelector('.question-outline-item'),line=item.querySelector('.question-outline-line'),r=rail.getBoundingClientRect(),i=item.getBoundingClientRect(),l=line.getBoundingClientRect();return {rail:r.width,item:i.width,line:l.width,row:i.height,railPointer:getComputedStyle(rail).pointerEvents,listPointer:getComputedStyle(list).pointerEvents,itemPointer:getComputedStyle(item).pointerEvents}})()`);
  assert.equal(outlineGeometry.rail,84);
  assert.ok(outlineGeometry.item<52&&outlineGeometry.line<34,'only the mark and annotation area is interactive');
  assert.equal(outlineGeometry.row,16);
  assert.deepEqual([outlineGeometry.railPointer,outlineGeometry.listPointer,outlineGeometry.itemPointer],['none','none','auto']);
  const firstMark=await evaluate(`(()=>{const r=document.querySelector('.question-outline-line').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
  await call('Input.dispatchMouseEvent',{type:'mouseMoved',...firstMark});
  await waitFor("document.querySelector('.question-outline-item.hovered') === document.querySelector('.question-outline-item')");
  assert.ok(await evaluate("parseFloat(document.querySelector('.question-outline-line').style.transform.match(/[0-9.]+/)[0]) > 1"));
  await clickElement("document.querySelector('.question-outline-item')", false);
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: firstMark.x, y: firstMark.y + 16 });
  await waitFor("document.querySelector('.question-outline-item.hovered') === document.querySelectorAll('.question-outline-item')[1]");
  assert.equal(await evaluate("document.querySelector('.question-outline-item.selected')"), null);
  const outlineCopyPoint = await evaluate(`(() => {
    const text = document.querySelector('.polish-outline-copy').getBoundingClientRect();
    const rail = document.querySelector('.question-outline').getBoundingClientRect();
    return { x: rail.left + 10, y: text.top + text.height / 2 };
  })()`);
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...outlineCopyPoint });
  await waitFor("!document.querySelector('.question-outline-item.hovered') && document.querySelector('.question-outline-item.selected')");
  assert.ok(await evaluate(`(() => {
    const text = document.querySelector('.polish-outline-copy');
    const right = document.caretRangeFromPoint(${outlineCopyPoint.x}, ${outlineCopyPoint.y});
    const left = document.caretRangeFromPoint(${outlineCopyPoint.x - 55}, ${outlineCopyPoint.y});
    return document.elementFromPoint(${outlineCopyPoint.x}, ${outlineCopyPoint.y}) === text
      && text.contains(right?.startContainer) && text.contains(left?.startContainer)
      && right.startOffset > left.startOffset;
  })()`), 'the outline margin passes text selection hit testing through to the message');
  console.log('Question outline: line-following highlight with narrow click targets passed');
  await evaluate("window.__businessTest.polish('tool-options')");
  await clickElement("document.querySelector('.multi-select-trigger')");
  await waitFor("document.querySelectorAll('.multi-select-option').length === 91");
  const toolOptionsLayout = await evaluate(`(() => {
    const list = document.querySelector('.multi-select-options');
    const rows = [...list.querySelectorAll('.multi-select-option')];
    return {
      scrollable: list.scrollHeight > list.clientHeight,
      contained: rows.every(row => {
        const bounds = row.getBoundingClientRect();
        const text = row.querySelector('.multi-select-option-copy');
        const range = document.createRange();
        range.selectNodeContents(text);
        return [...range.getClientRects()].every(rect => rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1
          && rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1);
      })
    };
  })()`);
  assert.deepEqual(toolOptionsLayout, { scrollable: true, contained: true });
  await clickElement("document.querySelector('.multi-select-option:last-child .multi-select-option-label')");
  await waitFor("document.querySelector('.multi-select-option:last-child input')?.checked && document.querySelector('.multi-select-summary-count')?.textContent === '1/91'");
  console.log('Tool options: wrapped labels and descriptions stay within rows and scroll to the last option');
  await evaluate("window.__businessTest.polish('report-output')");
  const reportRow = "document.querySelector('[data-message-id=report-message]')";
  const reportOutput = `${reportRow}?.querySelector('.message-flow > .message-content-line > .message-output[data-block-index="1"]')`;
  await waitFor(`${reportOutput}?.matches('.streaming') && ${reportOutput}.querySelector('table')`);
  for (const width of [1440, 740]) {
    await call('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false });
    const layout = await evaluate(`(() => {
      const viewport = ${reportRow}.closest('.chat-messages');
      const viewportBounds = viewport.getBoundingClientRect();
      const row = ${reportRow}.querySelector('.message-row').getBoundingClientRect();
      const body = ${reportOutput}.querySelector('.message-content-body').getBoundingClientRect();
      return {
        width: body.width,
        centered: Math.abs((row.left - viewportBounds.left) - (viewportBounds.right - row.right)) < 1,
        fillsRow: Math.abs(body.left - row.left) < 1 && Math.abs(body.right - row.right) < 1,
        fitsViewport: viewport.scrollWidth <= viewport.clientWidth
      };
    })()`);
    assert.ok(layout.centered && layout.fillsRow && layout.fitsViewport, `direct chat fits and centers its full reply at ${width}px`);
    if (width === 1440) assert.ok(layout.width > 1000, 'direct chat uses more of a wide window');
  }
  await call('Emulation.clearDeviceMetricsOverride');
  await evaluate(`window.__reportOutput = ${reportOutput}; window.__businessTest.addReportTool()`);
  await waitFor(`${reportRow}.querySelectorAll('.message-flow > .tool-group').length === 2`);
  assert.ok(await evaluate(`${reportOutput} === window.__reportOutput && !window.__reportOutput.matches('.streaming') && window.__reportOutput.querySelector('.message-export-bar')`));
  await evaluate('window.__businessTest.finishReport()');
  await waitFor(`${reportRow}.querySelector('.message-flow > .tool-group .file-preview-link:not(:disabled)')`);
  assert.deepEqual(await evaluate(`Array.from(${reportRow}.querySelector('.message-flow').children, element => element.matches('.tool-group')
    ? element.querySelector('.execution-summary').getAttribute('aria-expanded')
    : element.querySelector('h2')?.textContent || element.dataset.filePath)`), ['false', '调查结果', 'false', '任务小结']);
  await clickElement(`${reportRow}.querySelector('.file-preview-link')`);
  assert.equal(await evaluate('window.__businessTest.openedReportFile()'), '/tmp/report.md');
  await clickElement(`${reportRow}.querySelector('.tool-group > .execution-summary')`);
  await waitFor(`${reportRow}.querySelector('.tool-group .execution-body') && ${reportOutput} === window.__reportOutput`);
  console.log('Chat output: streamed report, collapsed tools, clickable file and final summary passed');
  await verifyToolActivity({ call, evaluate, waitFor, clickElement, capturePolish });
  await evaluate("window.__businessTest.polish('local-worker-invite')");
  const inviteWorkerButton = "document.querySelector('.local-group-settings-drawer button[data-variant=default]')";
  await waitFor(`${inviteWorkerButton} && !${inviteWorkerButton}.disabled`);
  await clickElement(inviteWorkerButton);
  const modal = "document.querySelector('.cli-invite-dialog')";
  const modelTrigger = `${modal}.querySelector('.cli-model-trigger')`;
  const effortTrigger = `${modal}.querySelector('.cli-model-fields label [data-slot=select-trigger]')`;
  const chooseInviteOption = async (trigger, label, waitForLabel = label) => {
    await clickElement(trigger);
    const option = `Array.from(document.querySelectorAll('[role=option]')).find(option => option.textContent.trim() === ${JSON.stringify(label)})`;
    await waitFor(option);
    await evaluate(`(${option}).focus()`);
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await waitFor(`${trigger}.textContent.trim() === ${JSON.stringify(waitForLabel)} && !document.querySelector('[role=listbox]')`);
  };
  await waitFor(`${modelTrigger}?.textContent.trim() === 'Room Default'`);
  assert.equal(await evaluate(`${modal}.querySelector('button[type=submit]').disabled`), true);
  await clickElement(`${modal}.querySelector('.local-group-settings-section-head button[data-variant=secondary]')`);
  await waitFor(`!${modal}.querySelector('.local-group-settings-section-head button[data-variant=secondary]')`);
  await clickElement(`${modal}.querySelector('.local-group-settings-field input')`);
  await call('Input.insertText', { text: '测试员' });
  assert.equal(await evaluate(`${modal}.querySelector('.local-group-settings-field input').value`), '测试员');
  await clickElement(`${modal}.querySelector('input[value=local_cli_claude]')`);
  await waitFor(`${modelTrigger}.textContent.trim() === 'Claude Default'`);
  await chooseInviteOption(modelTrigger, 'Claude Test');
  await clickElement(`${modal}.querySelector('input[value=local_cli_codex]')`);
  await waitFor(`${modelTrigger}.textContent.trim() === 'Room Default'`);
  await chooseInviteOption(modelTrigger, 'Room Test');
  await chooseInviteOption(effortTrigger, 'high');
  const joinWorkerButton = `${modal}.querySelector('button[type=submit]')`;
  await waitFor(`!${joinWorkerButton}.disabled`);
  await clickElement(joinWorkerButton, false);
  await waitFor(`!${modal} && document.querySelector('.local-group-settings-worker')?.textContent.includes('test-model · high')`);
  assert.deepEqual(await evaluate('window.__businessWrites.at(-1)'), {
    agentId: 'local_cli_codex', groupId: 'header-group', role: '测试员', instructions: '', exitAfterTask: false,
    modelId: 'test-model', reasoningEffort: 'high'
  });
  console.log('Local group CLI invite: modal model and effort controls apply to the new Worker');

  await evaluate("window.__businessTest.polish('online-worker-invite')");
  await waitFor("document.querySelector('.add-agent-list .add-agent-add')");
  assert.equal(await evaluate("document.querySelector('.add-agent-list').textContent.includes('Registered Codex')"), false);
  await clickElement("document.querySelector('.add-agent-list .add-agent-add')");
  await waitFor(`(${modal})?.querySelector('.cli-model-trigger')?.textContent.trim() === 'CLI Default'`);
  for (const [selector, text] of [['.cli-agent-input', '线上测试员'], ['.cli-agent-description', '测试在线 Agent']]) {
    await clickElement(`${modal}.querySelector('${selector}')`);
    await call('Input.insertText', { text });
  }
  await chooseInviteOption(modelTrigger, 'Online Test');
  await chooseInviteOption(modelTrigger, '手动输入模型 ID');
  await clickElement(`${modal}.querySelector('.cli-model-custom-input')`);
  await evaluate(`${modal}.querySelector('.cli-model-custom-input').select()`);
  await call('Input.insertText', { text: 'online-manual-model' });
  await chooseInviteOption(effortTrigger, 'high');
  await clickElement(joinWorkerButton, false);
  await waitFor(`!${modal} && document.querySelector('.add-agent-list .add-agent-add:not(:disabled)')`);
  assert.deepEqual(await evaluate('window.__businessWrites.at(-1)'), {
    groupId: 'ui-policy', agentId: 'local_cli_codex', description: '测试在线 Agent', name: '线上测试员',
    options: { modelId: 'online-manual-model', reasoningEffort: 'high' }
  });

  await evaluate("window.__businessTest.polish('group-policy')");
  await waitFor("document.querySelectorAll('.group-settings-radio input').length === 3");
  for(const theme of ['light','dark']) {
    await evaluate(`document.documentElement.dataset.theme='${theme}'`);
    const radios=await evaluate("[...document.querySelectorAll('.group-settings-radio input')].map(e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return {width:r.width,height:r.height,opacity:s.opacity,position:s.position}})");
    assert.ok(radios.every(e=>e.width===18&&e.height===18&&e.opacity==='1'&&e.position==='static'));
    assert.ok(await evaluate("[...document.querySelectorAll('.group-settings-radio input')].every(e=>getComputedStyle(e).cornerShape==='round')"));

    await capturePolish(`group-policy-${theme}`);
  }
  await clickElement("document.querySelectorAll('.group-settings-radio')[1]");
  await waitFor("document.querySelectorAll('.group-settings-radio input')[1].checked");
  assert.ok(await evaluate("window.__businessWrites.some(e=>e.groupId==='ui-policy'&&e.joinPolicy==='approval')"));
  const remindersSwitch = "document.querySelector('.group-settings-reminders [role=switch]')";
  await waitFor(`${remindersSwitch}?.getAttribute('aria-checked') === 'true' && !${remindersSwitch}.disabled`);
  await clickElement(remindersSwitch);
  await waitFor(`${remindersSwitch}?.getAttribute('aria-checked') === 'false'`);
  await evaluate("window.__businessTest.polish('group-policy-member')");
  await waitFor(`${remindersSwitch}?.getAttribute('aria-checked') === 'false' && !${remindersSwitch}.disabled`);
  await clickElement(remindersSwitch);
  await waitFor(`${remindersSwitch}?.getAttribute('aria-checked') === 'true'`);
  await evaluate("window.__businessTest.polish('group-layering')");
  await waitFor("document.querySelector('.fixture-settings-slot .group-settings-drawer')");
  const coveredMembers=await evaluate("['.group-section-heading h4','.group-add-agent-toggle'].every(selector=>{const r=document.querySelector('.fixture-members '+selector).getBoundingClientRect();return !!document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('.group-settings-drawer')})");
  assert.equal(coveredMembers,true,'settings drawer covers the underlying member heading and add button');
  const fieldAlignment=await evaluate("(()=>{const root=document.querySelector('.fixture-settings-slot'),icon=root.querySelector('.ui-icon-picker-trigger').getBoundingClientRect(),input=root.querySelector('.group-settings-row input').getBoundingClientRect();return {top:Math.abs(icon.top-input.top),bottom:Math.abs(icon.bottom-input.bottom),iconHeight:icon.height,inputHeight:input.height}})()");
  assert.deepEqual(fieldAlignment,{top:0,bottom:0,iconHeight:36,inputHeight:36});
  await capturePolish('group-settings-layering');
  await evaluate("window.__businessTest.polish('model-tuning');window.__businessTest.setDraft('[[project:disk|磁盘管家 DiskCare]] ')");
  await waitFor("document.querySelector('.conversation-title') && document.querySelector('.composer-tools[inert] .provider-model-trigger')");
  assert.equal(await evaluate("!!document.querySelector('.chat-header .provider-model-trigger')"), false);
  await hoverElement("document.querySelector('.conversation-title')", false);
  await waitFor(`(() => {
    const style = getComputedStyle(document.querySelector('.conversation-title'), '::before');
    return style.opacity === '0.65' && style.boxShadow !== 'none' && style.backdropFilter.includes('blur');
  })()`);
  await clickElement("document.querySelector('.conversation-title')");
  await waitFor("document.querySelector('.conversation-actions')?.closest('.conversation-menu').getAnimations().length === 0");
  await capturePolish('conversation-actions');
  await clickElement("document.querySelector('.conversation-actions button')");
  await waitFor("document.activeElement.matches('form input')");
  await call('Input.insertText', {text:'整理模型接入文档'});
  await pressKey('Enter', 13, '\r');
  await waitFor("document.querySelector('.conversation-title').textContent.trim() === '整理模型接入文档'");
  await clickElement("document.querySelector('.conversation-title')", false);
  await waitFor("document.querySelector('.conversation-fork:not(:disabled)') && !document.querySelector('.conversation-menu').getAnimations().length");
  await clickElement("document.querySelector('.conversation-fork')", false);
  await waitFor("window.__businessTest.titleAction() === 'fork' && !document.querySelector('.conversation-menu')");
  await clickElement("document.querySelector('.conversation-title')", false);
  await waitFor("document.querySelector('.conversation-open-with') && !document.querySelector('.conversation-menu').getAnimations().length");
  await hoverElement("document.querySelector('.conversation-open-with')", false);
  await waitFor("document.querySelector('.conversation-destinations')?.closest('.conversation-menu').getAnimations().length === 0");
  assert.ok(await evaluate(`(() => {
    const rows = [...document.querySelectorAll('[data-open-with]')].map(button => button.getBoundingClientRect());
    return rows.length === 5 && rows.every((box, i) => box.left >= 0 && box.right <= innerWidth && (!i || box.top >= rows[i - 1].bottom));
  })()`), 'open destinations form a vertical submenu on screen');
  await capturePolish('conversation-open-with');
  await clickElement("document.querySelector('[data-open-with=vscode]')", false);
  await waitFor("window.__businessTest.titleAction() === 'vscode' && !document.querySelector('.conversation-menu')");
  const openTuningPanel = async () => {
    await evaluate("document.querySelector('.chat-input textarea').focus()");
    await waitFor("document.querySelector('.chat-input.is-expanded .composer-tools:not([inert])') && !document.querySelector('.composer-stage').getAnimations({subtree:true}).some(a => a.effect.getTiming().iterations !== Infinity && a.playState === 'running')");
    await clickElement("document.querySelector('.composer-model .provider-model-trigger')", false);
  };
  await openTuningPanel();
  await waitFor("document.querySelector('.provider-model-panel')");
  for (const theme of ['light', 'dark']) {
    await evaluate(`document.documentElement.dataset.theme='${theme}'`);
    for (const width of [900, 360]) {
      await call('Emulation.setDeviceMetricsOverride',{width,height:560,deviceScaleFactor:1,mobile:false});
      await pause(200);
      const tuning = await evaluate(`(() => {
        const p = document.querySelector('.provider-model-panel'), r = p.getBoundingClientRect();
        const bar = p.querySelector('.provider-model-tuning');
        const [strength, temperature] = [...bar.querySelectorAll('input[type=range]')].map(el => el.getBoundingClientRect());
        const input = document.querySelector('.input-container');
        const tag = document.querySelector('.project-tag-chip').getBoundingClientRect();
        const trigger = input.querySelector('.provider-model-trigger').getBoundingClientRect();
        return {
          inViewport: r.left >= 0 && r.right <= innerWidth && r.height <= 185 && p.scrollWidth <= p.clientWidth,
          levels: bar.querySelectorAll('.effort-ticks i').length,
          persistent: !!bar.querySelector('.persistent-toggle'),
          oneRow: bar.offsetHeight <= 46 && strength.y === temperature.y && strength.right < temperature.left,
          effortVisible: document.querySelector('.provider-model-effort').offsetWidth > 0,
          usable: strength.width >= 110 && temperature.width >= 54 && temperature.height >= 28,
          expanded: input.offsetHeight === 88 && Math.abs(trigger.top - r.bottom - 6) <= 1 && tag.height <= 30 && tag.bottom <= input.getBoundingClientRect().top,
          empty: input.querySelector('textarea').matches(':placeholder-shown') && input.querySelector('.send-btn').disabled
        };
      })()`);
      assert.deepEqual(tuning,{inViewport:true,levels:8,persistent:false,oneRow:true,effortVisible:true,usable:true,expanded:true,empty:true});
      await evaluate("document.querySelector('.provider-model-strength input').focus()");
      await pressKey('End', 35);
      await waitFor("document.querySelector('.provider-model-effort').textContent.includes('Ultra')");
      await pressKey('ArrowLeft', 37);
      await waitFor("document.querySelector('.effort-value').textContent.includes('Max')");
      await evaluate("document.activeElement.blur()");
      await capturePolish(`model-tuning-${theme}-${width}`);
    }
  }
  await clickElement("document.querySelector('.provider-model-temperature input[type=range]')");
  await waitFor("window.__businessTest.temperature() === 1");
  await pressKey('ArrowRight', 39);
  await waitFor("window.__businessTest.temperature() === 1.1");
  await clickElement("document.querySelector('.temperature-reset')");
  await waitFor("window.__businessTest.temperature() === null && document.querySelector('.temperature-value input').value === '0.3'");
  await clickElement("document.querySelector('.temperature-value input')");
  await call('Input.insertText',{text:'0.65'});
  await pressKey('Enter', 13);
  await waitFor("window.__businessTest.temperature() === 0.65");
  await clickElement("document.querySelector('.temperature-value input')");
  await call('Input.insertText',{text:'1.8'});
  await pressKey('Escape', 27);
  await waitFor("window.__businessTest.temperature() === 0.65 && document.querySelector('.temperature-value input').value === '0.65'");
  await clickElement("document.querySelector('.temperature-value input')");
  await call('Input.insertText',{text:'0.87'});
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: 8, y: 80, button: 'left', clickCount: 1 });
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 8, y: 80, button: 'left', clickCount: 1 });
  await waitFor("!document.querySelector('.provider-model-panel') && window.__businessTest.temperature() === 0.87");
  await openTuningPanel();
  await waitFor("document.querySelector('.temperature-value input')?.value === '0.87'");
  await clickElement("document.querySelector('.temperature-reset')");
  await call('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
  const coldColor = await evaluate("getComputedStyle(document.querySelector('.heat')).color");
  const rail = await evaluate("document.querySelector('.provider-model-temperature input[type=range]').getBoundingClientRect().toJSON()");
  const slideTemperature = (type, pos) => call('Input.dispatchMouseEvent', {
    type, x: rail.left + 8 + (rail.width - 16) * pos, y: rail.y + rail.height / 2,
    button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1
  });
  await slideTemperature('mousePressed', 0.15);
  await slideTemperature('mouseMoved', 0.75);
  await waitFor("document.querySelector('.temperature-value input').value === '1.5' && document.querySelector('.provider-model-temperature .tuning-tip').textContent.includes('热情发散')");
  assert.equal(await evaluate('window.__businessTest.temperature()'), null, 'drag previews locally until release');
  await pause(200);
  assert.notEqual(await evaluate("getComputedStyle(document.querySelector('.heat')).color"), coldColor);
  assert.notEqual(await evaluate("getComputedStyle(document.querySelector('.heat svg')).animationName"), 'none');
  await capturePolish('model-heat');
  await slideTemperature('mouseReleased', 0.75);
  await waitFor("window.__businessTest.temperature() === 1.5");
  await call('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.heat svg')).animationName"), 'none');
  await call('Emulation.setEmulatedMedia',{features:[]});
  await clickElement("document.querySelectorAll('.provider-model-provider')[1]");
  await waitFor("document.querySelector('.provider-model-item')?.textContent.includes('astra')");
  await clickElement("document.querySelector('.provider-model-item')");
  await waitFor("document.querySelector('.persistent-toggle') && document.querySelectorAll('.effort-ticks i').length === 5");
  await clickElement("document.querySelector('.provider-model-strength input')");
  await waitFor("document.querySelector('.provider-model-effort').textContent.includes('High')");
  await call('Input.dispatchMouseEvent', {type:'mouseMoved', x:8,y:420});
  await capturePolish('model-astra');
  await clickElement("document.querySelector('.persistent-toggle')");
  await waitFor("document.querySelector('.persistent-toggle').getAttribute('aria-pressed') === 'true' && document.querySelector('.persistent-hint') && !document.querySelector('.provider-model-temperature') && document.querySelector('.provider-model-effort').textContent.includes('Persistent')");
  await capturePolish('model-persistent');
  await clickElement("document.querySelector('.persistent-toggle')");
  await waitFor("document.querySelector('.temperature-value input').value === '1.5' && document.querySelector('.provider-model-effort').textContent.includes('High')");
  await clickElement("document.querySelector('.persistent-toggle')");
  await clickElement("document.querySelector('.provider-model-strength input')");
  await waitFor("document.querySelector('.provider-model-effort').textContent.includes('High')");
  await clickElement("document.querySelector('.persistent-toggle')");
  await evaluate("document.querySelector('.provider-model-strength input').focus()");
  await pressKey('Home', 36);
  await waitFor("document.querySelector('.provider-model-temperature input[type=range]') && document.querySelector('.provider-model-effort').textContent.includes('Low')");
  await clickElement("document.querySelectorAll('.provider-model-provider')[2]");
  await evaluate("document.querySelector('.provider-model-list').focus()");
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'End', code: 'End', windowsVirtualKeyCode: 35 });
  await waitFor("document.activeElement.dataset.modelIndex === '119'");
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await waitFor("!document.querySelector('.provider-model-panel') && document.activeElement.matches('.provider-model-trigger')");
  await evaluate("document.activeElement.blur()");
  await call('Emulation.clearDeviceMetricsOverride');
  await pause(350);
  await clickElement("document.querySelector('.project-tag-open')",false);
  await waitFor("window.__businessTest.openedProject() === 'disk'");
  assert.equal(await evaluate("document.querySelector('.chat-input').dataset.composerState"), 'compact');
  assert.equal(await evaluate(`(() => {
    const tag = document.querySelector('.project-tag-chip').getBoundingClientRect();
    return !!document.elementFromPoint(tag.right + 15, tag.top + 10)?.closest('.chat-input');
  })()`), false, 'blank space next to the project does not intercept the chat');
  await clickElement("document.querySelector('.project-tag-focus')",false);
  await waitFor("document.activeElement.matches('.chat-input textarea') && document.querySelector('.chat-input').dataset.composerState === 'focused'");
  await call('Input.insertText', {text:'检查磁盘'});
  await waitFor("window.__businessTest.draft().includes('[[project:disk|磁盘管家 DiskCare]]') && !document.querySelector('.send-btn').disabled");
  await pause(720);
  await capturePolish('composer-project');
  await clickElement("document.querySelector('.project-tag-chip-remove')",false);
  await waitFor("!document.querySelector('.project-tag-chip') && window.__businessTest.draft() === '检查磁盘' && document.activeElement.matches('.chat-input textarea')");
  console.log('Chat tuning: compact levels, temperature, persistent mode, virtual list and project chip interactions passed');

  // Exercise the actual Bot desk in both modes. Draft settings travel with the
  // first message, while edits to an existing Bot must survive a settings save.
  await call('Emulation.setDeviceMetricsOverride', {width:360, height:740, deviceScaleFactor:1, mobile:false});
  const botTrigger = "document.querySelector('.bot-composer .composer-model .provider-model-trigger.is-composer')";
  for (const creating of [true, false]) {
    const page = creating ? 'bot-create' : 'bot-chat';
    const modelId = creating ? 'gpt-6.2-sol' : 'deepseek-v4.1-flash-1214';
    const temperature = creating ? 0.65 : 1.25;
    const authMode = creating ? 'review' : 'strict';
    await evaluate(`window.__businessTest.polish('${page}')`);
    await waitFor(`${botTrigger}?.querySelector('.provider-model-value').textContent === '${creating ? 'deepseek-v4.1-flash-1214' : 'gpt-6.2-sol'}'`);
    await clickElement("document.querySelector('.bot-composer textarea')", false);
    await openTuningPanel();
    await waitFor("document.querySelector('.provider-model-tuning .temperature-value input')");
    if (!creating) {
      assert.equal(await evaluate(`${botTrigger}.querySelector('.provider-model-effort').textContent`), 'High');
      assert.equal(await evaluate("document.querySelector('.temperature-value input').value"), '0.45');
    }
    await clickElement("document.querySelector('.provider-model-provider:not(.selected)')", false);
    await waitFor(`document.querySelector('.provider-model-item-label').textContent === '${modelId}'`);
    await clickElement("document.querySelector('.provider-model-item')", false);
    await waitFor(`${botTrigger}.querySelector('.provider-model-value').textContent === '${modelId}' &&
      document.querySelectorAll('.effort-ticks i').length === ${creating ? 3 : 4}`);
    await evaluate("document.querySelector('.provider-model-strength input').focus()");
    await pressKey('Home', 36);
    await waitFor(`${botTrigger}.querySelector('.provider-model-effort').textContent === 'Low'`);
    await clickElement("document.querySelector('.temperature-value input')", false);
    await call('Input.insertText', {text:String(temperature)});
    await pressKey('Enter', 13);
    await waitFor(`${botTrigger}.title.includes('${temperature}')`);
    assert.ok(await evaluate(`(() => {
      const root = document.querySelector('.bot-composer');
      const card = root.querySelector('.input-container').getBoundingClientRect();
      const controls = ['.upload-btn', '.folder-picker', '.auth-mode-btn', '.provider-model-trigger', '.send-btn']
        .map(selector => root.querySelector(selector).getBoundingClientRect());
      const panel = document.querySelector('.provider-model-panel').getBoundingClientRect();
      return root.querySelectorAll('.provider-model-trigger').length === 1 &&
        ['.provider-model-value', '.provider-model-effort'].every(selector => root.querySelector(selector).offsetWidth > 0) &&
        controls.every((box, i) => box.width > 0 && box.left >= card.left && box.right <= card.right &&
          (!i || controls[i-1].right <= box.left)) &&
        panel.left >= 0 && panel.right <= innerWidth && Math.abs(controls[3].top - panel.bottom - 6) < 1;
    })()`), page + ' keeps the toolbar and model panel aligned at 360px');
    await capturePolish(page + '-tuning');
    await openApprovalPicker(creating ? 'strict' : 'auto');
    assert.match(await evaluate("document.querySelector('.auth-mode-option[data-mode=review]').textContent"), /Bot/);
    await capturePolish(page + '-approval');
    await clickElement(`document.querySelector('.auth-mode-option[data-mode=${authMode}]')`, false);
    await checkApprovalMode(creating ? '帮我审批' : '手动确认');
    await call('Input.insertText', {text:'整理工作记录'});
    await clickElement("document.querySelector('.bot-composer .folder-picker')", false);
    await waitFor("document.querySelector('.bot-composer .folders button')?.title === '/tmp/ui-bot/工作记录'");
    await clickElement("document.querySelector('.bot-composer .send-btn')", false);
    await waitFor(`window.__businessTest.bot().${creating ? 'creation' : 'message'} && !document.querySelector('.bot-composer .folders')`);
    const {goal, creation, message} = JSON.parse(await evaluate('JSON.stringify(window.__businessTest.bot())'));
    const settings = creating ? creation.options : goal;
    assert.equal(settings.providerId, creating ? 'relay' : 'lite');
    assert.equal(settings.modelId, modelId);
    assert.equal(settings.reasoningEffort, 'low');
    assert.equal(settings.temperature, temperature);
    assert.equal(settings.authMode, authMode);
    assert.ok(!settings.extraWorkspaceFolders?.length, 'attaching a path does not grant access');
    if (!creating) assert.equal(message.id, goal.id);
    const text = creating ? creation.text : message.text;
    assert.ok(text.includes('整理工作记录') && text.includes('/tmp/ui-bot/工作记录'));
  }
  await call('Emulation.clearDeviceMetricsOverride');
  console.log('Bot creation and chat share model tuning, approval modes and folder attachments at 360px');

  await evaluate("window.__businessTest.polish('components');window.__businessTest.setDraft('')");
  await waitFor("document.querySelector('.chat-input[data-composer-state=compact]')");
  await pause(760);
  const compactComposer=await evaluate(`(() => {const c=document.querySelector('.input-container'),t=c.querySelector('textarea');return {width:c.getBoundingClientRect().width,height:t.getBoundingClientRect().height,value:t.value}})()`);
  assert.ok(compactComposer.width<=560&&compactComposer.width>400);assert.equal(compactComposer.height,20);assert.equal(compactComposer.value,'');

  const compactTools=await evaluate(`(() => {const c=document.querySelector('.input-container'),a=c.querySelector('.upload-btn'),t=c.querySelector('textarea');return {height:c.getBoundingClientRect().height,attachmentTop:a.getBoundingClientRect().top-t.getBoundingClientRect().top,attachmentLeft:a.getBoundingClientRect().left-c.getBoundingClientRect().left,hidden:getComputedStyle(c.querySelector('.send-btn')).visibility}})()`);
  assert.ok(compactTools.height<=47);assert.ok(Math.abs(compactTools.attachmentTop+8)<1);assert.ok(compactTools.attachmentLeft<12);assert.equal(compactTools.hidden,'visible');
  const contentTop=await evaluate("document.querySelector('.polish-sidebar').getBoundingClientRect().top");
  const attachmentStart=await evaluate("document.querySelector('.upload-btn').getBoundingClientRect().top-document.querySelector('.input-container').getBoundingClientRect().top");
  await capturePolish('composer-compact');
  await clickElement("document.querySelector('.chat-input textarea')",false);
  const expansionFrames=await evaluate(`new Promise(resolve=>{const frames=[],start=performance.now();function sample(t){frames.push({width:document.querySelector('.input-container').getBoundingClientRect().width,attachment:document.querySelector('.upload-btn').getBoundingClientRect().top-document.querySelector('.input-container').getBoundingClientRect().top,content:document.querySelector('.polish-sidebar').getBoundingClientRect().top});if(t-start<760)requestAnimationFrame(sample);else resolve(frames)}requestAnimationFrame(sample)})`);
  const expandedWidth=expansionFrames.at(-1).width;
  assert.ok(expansionFrames.every(f=>Math.abs(f.content-contentTop)<1),'composer expansion must not move content above it');
  const attachmentEnd=expansionFrames.at(-1).attachment;
  assert.ok(expansionFrames.some(f=>f.attachment>Math.min(attachmentStart,attachmentEnd)+2&&f.attachment<Math.max(attachmentStart,attachmentEnd)-2),'attachment moves continuously between positions');
  assert.ok(expandedWidth>compactComposer.width+100);
  assert.ok(expansionFrames.some(f=>f.width>compactComposer.width+2&&f.width<expandedWidth-2));
  assert.equal(await evaluate("document.querySelector('.chat-input').dataset.composerState"),'focused');
  assert.ok(await evaluate("document.querySelector('.composer-tools:not([inert])').checkVisibility({opacityProperty:true,visibilityProperty:true})"));
  assert.equal(await evaluate("document.querySelector('.chat-input textarea').getBoundingClientRect().height"),20);
  const disabledSendBg=await evaluate("getComputedStyle(document.querySelector('.send-btn')).backgroundColor");
  await call('Input.insertText',{text:'短文本'});await pause(60);
  const sendMidBg=await evaluate("getComputedStyle(document.querySelector('.send-btn')).backgroundColor");
  await pause(460);
  const enabledSendBg=await evaluate("getComputedStyle(document.querySelector('.send-btn')).backgroundColor");
  assert.notEqual(sendMidBg,disabledSendBg);assert.notEqual(sendMidBg,enabledSendBg);
  assert.ok(await evaluate("getComputedStyle(document.querySelector('.send-btn')).transitionProperty.includes('background-color')"));
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.send-btn')).visibility"),'visible');
  await waitFor("document.querySelector('.composer-caret')");
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.composer-caret')).width"),'2px');
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.composer-caret')).backgroundColor"),planetBlue[await evaluate("document.documentElement.dataset.theme || 'dark'")].fill);
  await evaluate("document.querySelector('.chat-input textarea').setSelectionRange(0,2)");
  await waitFor("!document.querySelector('.composer-caret')");
  await evaluate("(()=>{const t=document.querySelector('.chat-input textarea');t.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));t.setSelectionRange(t.value.length,t.value.length)})()");
  await pause(40);assert.equal(await evaluate("!!document.querySelector('.composer-caret')"),false);
  await evaluate("document.querySelector('.chat-input textarea').dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}))");
  await waitFor("document.querySelector('.composer-caret')");
  for(const mode of ['image','mixed']) {
    await evaluate(`window.__businessTest.composerAttachments('${mode}')`);await pause(700);
    const attachmentLayout=await evaluate("(()=>{const root=document.querySelector('.input-container'),send=root.querySelector('.send-btn').getBoundingClientRect(),upload=root.querySelector('.upload-btn').getBoundingClientRect(),textarea=root.querySelector('textarea').getBoundingClientRect(),bounds=root.getBoundingClientRect(),preview=root.querySelector('.image-preview-bar').getBoundingClientRect();return {buttonsBelowEditor:Math.min(send.top,upload.top)>=textarea.bottom,previewAboveEditor:preview.bottom<=textarea.top,sendInset:bounds.bottom-send.bottom,uploadInset:bounds.bottom-upload.bottom,aligned:Math.abs((send.top+send.bottom-upload.top-upload.bottom)/2)<1}})()");
    assert.equal(attachmentLayout.buttonsBelowEditor,true);assert.equal(attachmentLayout.previewAboveEditor,true);
    assert.ok(Math.abs(attachmentLayout.sendInset-6)<2);assert.ok(Math.abs(attachmentLayout.uploadInset-4)<2);assert.equal(attachmentLayout.aligned,true);
    await capturePolish(`composer-${mode}-attachments`);
  }
  await evaluate("window.__businessTest.composerAttachments('none')");await pause(700);
  await capturePolish('composer-focused');
  await call('Input.insertText',{text:'这是一段用于检查自动换行和高度增长的长文本。'.repeat(70)});
  await waitFor("document.querySelector('.chat-input').dataset.composerState==='multiline'");await pause(640);
  const tallComposer=await evaluate("document.querySelector('.chat-input textarea').getBoundingClientRect().height");
  assert.ok(tallComposer>20&&tallComposer<=180);
  assert.ok(Math.abs(await evaluate("document.querySelector('.polish-sidebar').getBoundingClientRect().top")-contentTop)<1,'multiline growth must not move content above it');
  await capturePolish('composer-multiline');
  await clickElement("document.querySelector('.polish-components > [data-slot=search-field] input')");await pause(760);
  assert.equal(await evaluate("document.querySelector('.chat-input').dataset.composerState"),'multiline');
  assert.ok(Math.abs(await evaluate("document.querySelector('.input-container').getBoundingClientRect().width")-expandedWidth)<1);
  await evaluate("window.__businessTest.setDraft('短文本')");
  await waitFor("document.querySelector('.chat-input').dataset.composerState==='compact'");await pause(760);
  assert.ok(await evaluate("document.querySelector('.composer-tools').inert"), 'collapsed tools leave the tab order');
  assert.ok(Math.abs(await evaluate("document.querySelector('.input-container').getBoundingClientRect().width")-compactComposer.width)<1);
  assert.equal(await evaluate("document.querySelector('.chat-input textarea').getBoundingClientRect().height"),20);
  await evaluate("window.__businessTest.setDraft('第一行\\n第二行')");
  await waitFor("document.querySelector('.chat-input').dataset.composerState==='multiline'");await pause(760);
  assert.equal(await evaluate("document.querySelector('.chat-input textarea').getBoundingClientRect().height"),40);
  await call('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.input-container')).transitionDuration"),'0s');
  assert.ok(await evaluate("[...document.querySelectorAll('.composer-stage, .input-actions, .composer-tools, .textarea-shell')].every(e => getComputedStyle(e).transitionDuration === '0s')"));
  await call('Emulation.setEmulatedMedia',{features:[]});
  await evaluate("window.__businessTest.setDraft('');window.__businessTest.loading(true)");
  await waitFor("document.querySelector('.chat-input').dataset.composerState==='compact' && document.querySelector('.composer-stop')");
  await pause(800);
  const inside=await evaluate(`(() => {const c=document.querySelector('.input-container'),b=c.querySelector('.send-btn'),r=c.getBoundingClientRect(),s=b.getBoundingClientRect();return {width:r.width,right:r.right-s.right,top:s.top-r.top,size:s.width,visible:getComputedStyle(b).visibility,split:!!document.querySelector('.stop-neck')}})()`);
  assert.ok(inside.width<=560);assert.ok(Math.abs(inside.right-8)<1);assert.ok(Math.abs(inside.top-6)<1);assert.equal(inside.size,32);assert.equal(inside.visible,'visible');assert.equal(inside.split,false);
  await capturePolish('composer-stop-inside');
  const stoppedBefore=await evaluate('window.__businessTest.events().stop');
  await clickElement("document.querySelector('.composer-stop')");
  assert.equal(await evaluate('window.__businessTest.events().stop'),stoppedBefore+1);
  await evaluate('window.__businessTest.loading(false)');
  await pause(800);
  assert.equal(await evaluate("!!document.querySelector('.composer-stop')"),false);
  console.log('Composer states: stable content, continuous attachment, padded editor, custom caret and IME, nonlinear expansion, persistent internal send/stop button and stop action passed');
  await clickElement("document.querySelector('.chat-input textarea')");
  await pause(760);
  assert.equal(await evaluate("!!document.querySelector('.emoji-trigger')"), false, 'personal chats have no emoji button');
  await evaluate("window.__businessTest.setComposerGroup('local')");
  await waitFor("document.querySelector('.emoji-trigger') && !document.querySelector('.auth-mode-btn')");
  await evaluate("window.__businessTest.setDraft('AB')");
  await evaluate("document.querySelector('.chat-input textarea').setSelectionRange(1,1)");
  await clickElement("document.querySelector('.emoji-trigger')");
  await waitFor("document.querySelector('.emoji-picker input')===document.activeElement");
  await call('Input.insertText',{text:'smile'});
  await waitFor("document.querySelector('.emoji-grid button[data-emoji=\"😊\"]')");
  await pause(160); // Filtering repositions the popover before the native click.
  await clickElement("document.querySelector('.emoji-grid button[data-emoji=\"😊\"]')");
  await waitFor("document.querySelector('.chat-input textarea').value==='A😊B' && !document.querySelector('.emoji-picker')");
  assert.equal(await evaluate("document.querySelector('.chat-input textarea').selectionStart"),3,'emoji inserts at the saved UTF-16 caret offset');
  assert.ok(await evaluate("localStorage.getItem('worldbase:emoji:recent:v1').includes('😊')"));
  await evaluate("window.__businessTest.setComposerGroup('online')");
  await waitFor("document.querySelector('.emoji-trigger') && !document.querySelector('.skills-pill, .auth-mode-btn')");
  await clickElement("document.querySelector('.emoji-trigger')");
  await waitFor("document.querySelector('.emoji-picker')");
  assert.equal(await evaluate("document.querySelector('.emoji-grid button').dataset.emoji"),'😊','recent emoji appears first on reopening');
  await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await waitFor("!document.querySelector('.emoji-picker')");
  await waitFor("document.activeElement===document.querySelector('.chat-input textarea')");
  await clickElement("document.querySelector('.emoji-trigger')");
  await waitFor("document.querySelector('.emoji-picker input') === document.activeElement");
  await evaluate("window.__businessTest.setComposerGroup();window.__businessTest.setDraft('')");
  await waitFor("!document.querySelector('.emoji-trigger, .emoji-picker') && document.querySelector('.chat-input[data-composer-state=compact]')");
  console.log('Group-only emoji picker: search, insertion, recents, Escape and switching to a personal chat passed');
  await evaluate("window.__businessTest.polish('group-header')");
  await waitFor("document.querySelector('.group-header-fixture .group-section-heading')");
  const compactHeader = await evaluate(`(() => {
    const header = document.querySelector('.fixture-chat-header');
    const scroll = document.querySelector('.fixture-members .group-members-scroll');
    const heading = scroll.querySelector('.group-section-heading');
    const invite = heading.querySelector('.group-invite-members');
    return {
      top: header.getBoundingClientRect().top, header: header.getBoundingClientRect().height,
      memberMinHeight: getComputedStyle(heading).minHeight, memberHeading: heading.getBoundingClientRect().height,
      inviteHeight: invite.getBoundingClientRect().height, topPadding: getComputedStyle(scroll).paddingTop,
      filter: getComputedStyle(header).transform,
      layers: [...header.querySelectorAll('.header-backdrop span')].every(e => getComputedStyle(e).maskImage.includes('rgba(0, 0, 0, 0)'))
    };
  })()`);
  // The compact heading grows only enough for the owner's icon-xs invite button.
  assert.deepEqual(compactHeader, { top: 0, header: 44, memberMinHeight: '24px', memberHeading: 28,
    inviteHeight: 28, topPadding: '12px', filter: 'none', layers: true });
  await evaluate("window.__businessTest.polish('streaming')");
  await waitFor("document.querySelector('.streaming-fixture')");
  for (const text of ['正文第一段', '正文第一段，增量继续出现']) {
    await evaluate(`window.__businessTest.updateStreamAnswer(${JSON.stringify(text)})`);
    await waitFor(`document.querySelector('.streaming-fixture .message-output.streaming .chat-markdown')?.textContent.trim() === ${JSON.stringify(text)}`);
    assert.equal(await evaluate("!!document.querySelector('.streaming-fixture .stream-caret')"),false,'streaming text has no trailing caret');
    assert.equal(await evaluate("!!document.querySelector('.streaming-fixture .tool-group .chat-markdown')"),false,'answer stays outside work summary');
  }
  await evaluate("window.__streamAnswerNode=document.querySelector('.streaming-fixture .chat-markdown');window.__businessTest.updateStreamAnswer('正文第一段，增量继续出现',false)");
  await waitFor("document.querySelector('.streaming-fixture .message-output:not(.streaming) .chat-markdown')");
  assert.equal(await evaluate("window.__streamAnswerNode===document.querySelector('.streaming-fixture .chat-markdown')"),true,'settling keeps the answer mounted');
  console.log('Streaming answer: visible incremental text without a caret, stable DOM on completion passed');
  await verifyChatMarkdown({ evaluate, waitFor, capturePolish });
  await verifyLongHistory({ evaluate, waitFor });
  await evaluate("window.__businessTest.polish('group-header')");
  await waitFor("document.querySelector('.fixture-members .identity-card.list')");
  for (const theme of ['light','dark']) {
    await evaluate(`document.documentElement.dataset.theme='${theme}'`);await pause(80);
    const memberStyle=await evaluate(`(() => {
      const [ownRow, otherRow] = document.querySelectorAll('.fixture-members .identity-card.list');
      const presence = ownRow.querySelector('.identity-status-dot');
      const ownCaret = ownRow.querySelector('.identity-fold-caret');
      const otherCaret = otherRow.querySelector('.identity-fold-caret');
      return {
        border: getComputedStyle(ownRow).borderTopWidth,
        height: ownRow.getBoundingClientRect().height,
        avatar: ownRow.querySelector('button.identity-avatar-edit').getBoundingClientRect().width,
        alignedCarets: ownCaret.getBoundingClientRect().right === otherCaret.getBoundingClientRect().right,
        badgeBackground: getComputedStyle(presence).backgroundColor,
        sameRow: Math.abs(ownRow.querySelector('.identity-list-tag').getBoundingClientRect().top + ownRow.querySelector('.identity-list-tag').getBoundingClientRect().height/2 - (ownRow.querySelector('.identity-name').getBoundingClientRect().top + ownRow.querySelector('.identity-name').getBoundingClientRect().height/2)) < 1,
        dotCorner: presence.getBoundingClientRect().bottom > ownRow.querySelector('.identity-avatar').getBoundingClientRect().bottom-2,
        robot: !!ownRow.querySelector('.identity-fold-count svg'),
        offlineOpacity: getComputedStyle(document.querySelector('.fixture-members .group-human-block.offline')).opacity,
        offlineDot: !!document.querySelector('.fixture-members .group-human-block.offline .identity-status-dot.offline'),
        noTextPresence: !ownRow.querySelector('.identity-presence')
      };
    })()`);
    assert.equal(memberStyle.border,'0px');assert.ok(memberStyle.height<=60);assert.equal(memberStyle.avatar,32);
    assert.equal(memberStyle.alignedCarets,true);
    assert.notEqual(memberStyle.badgeBackground,'rgba(0, 0, 0, 0)');assert.equal(memberStyle.sameRow,true);assert.equal(memberStyle.dotCorner,true);assert.equal(memberStyle.robot,true);assert.equal(memberStyle.offlineOpacity,'0.55');assert.equal(memberStyle.offlineDot,true);assert.equal(memberStyle.noTextPresence,true);
    await capturePolish(`member-list-${theme}`);
  }
  await evaluate('window.__businessTest.setOfflineMemberOnline(true)');
  await waitFor("!document.querySelector('.fixture-members .group-human-block.offline')");
  await evaluate('window.__businessTest.setOfflineMemberOnline(false)');
  await waitFor("document.querySelector('.fixture-members .group-human-block.offline .identity-status-dot.offline')");
  await clickElement("document.querySelector('.fixture-members .group-human-block.offline .identity-name')");
  assert.equal(await evaluate("document.querySelector('.fixture-members .group-human-block.offline .identity-card').getAttribute('aria-expanded')"),'false','offline branch remains interactive');
  const memberAvatar = "document.querySelector('.fixture-members .identity-avatar-edit')";
  const pencilOpacity = `getComputedStyle((${memberAvatar}).querySelector('.identity-avatar-pencil')).opacity`;
  await hoverElement("document.querySelector('.fixture-members .identity-name')");
  await waitFor(`${pencilOpacity} === '0'`);
  await hoverElement(memberAvatar);
  await waitFor(`${pencilOpacity} === '1'`);
  await clickElement(memberAvatar);
  assert.equal(await evaluate('window.__businessTest.memberEdits()'),1);
  assert.equal(await evaluate(`(${memberAvatar}).closest('.identity-card').getAttribute('aria-expanded')`),'true');
  const ownAgentName = "document.querySelector('.fixture-members .group-edit-agent-name strong')";
  await hoverElement(ownAgentName);
  await waitFor("getComputedStyle(document.querySelector('.fixture-members .group-edit-agent-icon')).opacity === '1'");
  await evaluate(`(() => {
    const api = window.electronAPI;
    const loadSettings = api.getOnlineGroupAgentSettings;
    api.getOnlineGroupAgentSettings = async (...args) => {
      api.getOnlineGroupAgentSettings = loadSettings;
      throw new Error('测试：暂时无法读取 Agent 设置');
    };
  })()`);
  await clickElement(ownAgentName);
  await waitFor("document.querySelector('.agent-settings-error')?.textContent.includes('暂时无法读取 Agent 设置')");
  assert.equal(await evaluate("document.querySelector('.agent-settings-fields input').matches(':disabled')"), true);
  await clickElement("[...document.querySelectorAll('.cli-invite-body button')].find(button => button.textContent.trim() === '重试')");
  await waitFor("document.querySelector('.agent-settings-peer input') && document.querySelector('.agent-settings-fields input[type=number]')");
  assert.equal(await evaluate("document.querySelector('.agent-settings-fields textarea').value"), '整理设计反馈，提炼下一步建议。');
  assert.equal(await evaluate("document.querySelector('.agent-settings-fields input[type=number]').value"), '0.4');
  await clickElement("document.querySelector('.agent-settings-peer input')");
  await capturePolish('agent-settings');
  await clickElement("document.querySelector('.cli-invite-dialog button[type=submit]')");
  await waitFor("!document.querySelector('.agent-settings-fields')");
  assert.deepEqual(await evaluate('window.__businessWrites.at(-1)'), { memberId: 'self-agent', peerIds: ['peer-ui'] });
  await clickElement("document.querySelector('.fixture-members .identity-name')");
  await waitFor(`(${memberAvatar}).closest('.identity-card').getAttribute('aria-expanded') === 'false'`);
  assert.equal(await evaluate("document.querySelector('.fixture-members .group-agent-platform svg')!==null"),true);
  if(process.argv.includes('--screenshots')) {const shot=await call('Page.captureScreenshot',{format:'png',clip:{x:0,y:0,width:1200,height:180,scale:1}});await fs.writeFile('/tmp/worldbase-group-header-gradient.png',Buffer.from(shot.data,'base64'))}
  await evaluate("window.__businessTest.polish('sidebar-group')");
  await waitFor("document.querySelector('.group-item .conv-group-counts')");
  assert.equal(await evaluate(`(() => {const title=document.querySelector('.group-item .conv-title'),kind=document.querySelector('.group-item .conv-group-kind'),counts=document.querySelector('.group-item .conv-group-counts');const center=el=>{const r=el.getBoundingClientRect();return r.top+r.height/2};return Math.abs(center(title)-center(kind))<1 && Math.abs(center(title)-center(counts))<1 && counts.querySelectorAll('svg').length===2 && [...counts.querySelectorAll(':scope > span')].map(el=>el.textContent.trim()).join(',')==='5,4' && !document.querySelector('.group-item .conv-subtitle-text')})()`),true,'group name, type and icon counts share one line');
  await capturePolish('sidebar-group-inline');
  await evaluate("window.__businessTest.polish('markdown')");
  await waitFor("document.querySelector('.mermaid-diagram-svg svg')");
  const diagramShapes=await evaluate(`(()=>{const svg=document.querySelector('.mermaid-diagram-svg svg');return {rounded:svg.querySelectorAll('.node path.md-node-surface').length,decisions:svg.querySelectorAll('.node > polygon, .node > path:not(.md-node-surface)').length,valid:[...svg.querySelectorAll('.md-node-surface')].every(e=>e.getAttribute('d').endsWith('Z')&&Number(e.dataset.nodeWidth)>0&&Number(e.dataset.nodeHeight)>0)}})()`);
  assert.ok(diagramShapes.rounded>=3&&diagramShapes.decisions>=1&&diagramShapes.valid,'flowcharts with HTML line breaks still receive superellipse nodes and preserve decision diamonds');
  assert.equal(await evaluate("!!document.querySelector('.mermaid-diagram-svg .node foreignObject br')"),true,'multiline HTML labels survive diagram presentation');

  await clickElement("document.querySelector('.mermaid-diagram-action')");
  await waitFor("document.querySelector('.mermaid-preview-dialog .mermaid-diagram-svg svg')");
  assert.equal(await evaluate("new Set([...document.querySelectorAll('.mermaid-diagram-svg svg')].map(e=>e.id)).size"),2,'first inline render and cached preview have independent SVG IDs');
  await pause(100);
  assert.equal(await evaluate("!!document.querySelector('.mermaid-preview-title,.mermaid-preview-meta')"),false,'preview has no header');
  assert.equal(await evaluate("document.querySelector('.mermaid-preview-dialog').getAttribute('role')"),'dialog');
  await evaluate(`window.__diagramView=()=>{const e=document.querySelector('.mermaid-preview-transform'),m=new DOMMatrix(getComputedStyle(e).transform);return {zoom:m.a,x:m.e+parseFloat(e.style.width)/2,y:m.f+parseFloat(e.style.height)/2}};window.__diagramInitial=window.__diagramView()`);
  const toolbarBounds=await evaluate(`(()=>{const b=document.querySelector('.mermaid-preview-toolbar').getBoundingClientRect(),d=document.querySelector('.mermaid-preview-dialog').getBoundingClientRect();return {inside:b.left>=d.left&&b.right<=d.right&&b.bottom<=d.bottom,lower:b.top>d.top+d.height/2}})()`);
  assert.deepEqual(toolbarBounds,{inside:true,lower:true},'toolbar floats at the bottom inside the preview');
  assert.ok(await evaluate("getComputedStyle(document.querySelector('.mermaid-preview-body')).backgroundImage.includes('radial-gradient')"),'canvas has a subtle dot grid');
  await capturePolish('mermaid-canvas-light');

  await evaluate(`(()=>{const c=document.querySelector('.mermaid-preview-body'),r=c.getBoundingClientRect();const e=new WheelEvent('wheel',{deltaX:40,deltaY:30,clientX:r.left+r.width/2+60,clientY:r.top+r.height/2+40,bubbles:true,cancelable:true});c.dispatchEvent(e);window.__diagramWheelCancelled=e.defaultPrevented})()`);
  await waitFor("Math.abs(window.__diagramView().x-window.__diagramInitial.x+40)<.1");
  const panned=await evaluate('window.__diagramView()');
  const initial=await evaluate('window.__diagramInitial');
  assert.ok(Math.abs(panned.zoom-initial.zoom)<.001&&Math.abs(panned.y-initial.y+30)<.1,'two-finger scroll pans both axes without zooming');
  assert.equal(await evaluate('window.__diagramWheelCancelled'),true);
  await evaluate(`window.__diagramBeforePinch=window.__diagramView();(()=>{const c=document.querySelector('.mermaid-preview-body'),r=c.getBoundingClientRect();c.dispatchEvent(new WheelEvent('wheel',{ctrlKey:true,deltaY:-10,clientX:r.left+r.width/2+60,clientY:r.top+r.height/2+40,bubbles:true,cancelable:true}))})()`);
  await waitFor("window.__diagramView().zoom>window.__diagramBeforePinch.zoom");
  const pinch=await evaluate('({before:window.__diagramBeforePinch,after:window.__diagramView()})');
  assert.ok(Math.abs((60-pinch.before.x)/pinch.before.zoom-(60-pinch.after.x)/pinch.after.zoom)<.1,'pinch keeps the point under the cursor fixed');
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.mermaid-preview-transform')).transitionDuration"),'0s','gesture updates do not lag behind a CSS transition');
  await clickElement("document.querySelector('.mermaid-preview-reset')",false);
  await waitFor("Math.abs(window.__diagramView().x)<.1&&Math.abs(window.__diagramView().y)<.1");
  assert.ok(Math.abs(await evaluate('window.__diagramView().zoom')-initial.zoom)<.001,'reset restores the fitted view');
  const dragPoint=await evaluate("(()=>{const r=document.querySelector('.mermaid-preview-body').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()");
  await call('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...dragPoint});
  await call('Input.dispatchMouseEvent',{type:'mouseMoved',button:'left',buttons:1,x:dragPoint.x+45,y:dragPoint.y+25});
  await call('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,x:dragPoint.x+45,y:dragPoint.y+25});
  await waitFor("Math.abs(window.__diagramView().x-45)<1&&Math.abs(window.__diagramView().y-25)<1");

  await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await waitFor("!document.querySelector('.mermaid-preview-dialog')");
  for(const theme of ['light','dark','light']) {
    await evaluate("document.querySelector('.markdown-fixture').scrollTop=0");
    await evaluate(`document.documentElement.dataset.theme='${theme}'`);
    await waitFor("document.querySelector('.mermaid-diagram-svg svg')");
    await pause(350);
    const markdown=await evaluate(`(()=>{const md=document.querySelector('.chat-markdown'),table=md.querySelector('table'),cell=table.querySelector('td'),svg=document.querySelector('.mermaid-diagram-svg svg'),node=svg.querySelector('.node .md-node-surface');return {weight:getComputedStyle(md).fontWeight,header:parseFloat(getComputedStyle(md.querySelector('h1')).fontSize),body:parseFloat(getComputedStyle(md).fontSize),verticalGrid:getComputedStyle(cell).borderLeftWidth,tableFrame:!!md.querySelector('.markdown-table-scroll'),diagramHeight:svg.getBoundingClientRect().height,nodeFill:getComputedStyle(node).fill,safe:!md.querySelector('[onerror], [href^="javascript:"], [src^="javascript:"]'),codeFont:getComputedStyle(md.querySelector('pre code')).fontFamily}})()`);
    assert.equal(await evaluate("getComputedStyle(document.querySelector('.mermaid-diagram')).display"),'block','inline preview remains a block card despite the Tailwind inline utility');
    const diagramHeader=await evaluate(`(()=>{const h=document.querySelector('.mermaid-diagram-header'),b=h.querySelector('button'),label=h.querySelector('.mermaid-diagram-badge'),style=getComputedStyle(h);return {border:style.borderBottomWidth,font:getComputedStyle(label).fontSize,weight:getComputedStyle(label).fontWeight,icon:!!label.querySelector('svg'),actionIcon:!!b.querySelector('svg'),label:b.getAttribute('aria-label'),actionText:b.textContent.trim(),padding:style.paddingTop}})()`);
    assert.deepEqual(diagramHeader,{border:'0px',font:'13px',weight:'650',icon:true,actionIcon:true,label:'展开放大',actionText:'',padding:'8px'});
    assert.equal(markdown.weight,'480');assert.ok(markdown.header>markdown.body*1.5);assert.equal(markdown.verticalGrid,'0px');assert.equal(markdown.tableFrame,true);assert.equal(markdown.safe,true);assert.ok(markdown.diagramHeight<=341);assert.match(markdown.codeFont,/mono|Menlo|Consolas/i);
    assert.equal(markdown.nodeFill,theme==='dark'?'rgb(40, 49, 71)':'rgb(238, 241, 251)','diagram follows app theme');
    assert.equal(await evaluate("!!document.querySelector('.chat-markdown .katex') && !!document.querySelector('.chat-markdown .md-footnotes')"),true,'math and footnotes remain supported');
    await capturePolish(`markdown-${theme}`);
    await evaluate("document.querySelector('.mermaid-diagram').scrollIntoView({block:'center'})");
    await capturePolish(`markdown-diagram-${theme}`);
    if(theme==='dark') {
      await clickElement("document.querySelector('.mermaid-diagram-action')");
      await waitFor("document.querySelector('.mermaid-preview-dialog .mermaid-diagram-svg svg')");
      await capturePolish('mermaid-canvas-dark');
      await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
      await waitFor("!document.querySelector('.mermaid-preview-dialog')");
    }

  }
  await evaluate("window.__copiedMarkdownCode='';navigator.clipboard.writeText=async text=>{window.__copiedMarkdownCode=text}");
  await clickElement("document.querySelector('.markdown-code-copy')");
  await waitFor("window.__copiedMarkdownCode.includes('def handle_in')");
  assert.equal(await evaluate("document.querySelector('.markdown-code-copy').getAttribute('aria-label')"),'已复制');
  assert.equal(await evaluate("document.querySelector('.markdown-code-copy svg').dataset.icon"),'check');
  assert.equal(await evaluate("document.querySelector('.markdown-code-copy').textContent"),'');
  const codeScroll=await evaluate(`(()=>{const pre=[...document.querySelectorAll('.chat-markdown pre')].at(-1);const button=pre.closest('.markdown-code-block').querySelector('.markdown-code-copy');const before=button.getBoundingClientRect().left;pre.scrollLeft=120;return {overflows:pre.scrollWidth>pre.clientWidth,scrolled:pre.scrollLeft,barHeight:getComputedStyle(pre,'::-webkit-scrollbar').height,headerStable:before===button.getBoundingClientRect().left,icon:!!button.querySelector('svg[data-icon="copy"]'),label:button.getAttribute('aria-label')}})()`);
  assert.ok(codeScroll.overflows && codeScroll.scrolled>0 && codeScroll.headerStable,JSON.stringify(codeScroll));
  assert.equal(codeScroll.barHeight,'6px','horizontal scrollbars match the thin vertical scrollbar');
  assert.equal(codeScroll.icon,true);assert.equal(codeScroll.label,'复制');
  const codeHeader=await evaluate(`(()=>{const pre=[...document.querySelectorAll('.chat-markdown pre')].at(-1),block=pre.closest('.markdown-code-block'),header=block.querySelector('.markdown-code-header'),label=header.querySelector('.markdown-code-language');const r=block.getBoundingClientRect(),p=pre.getBoundingClientRect(),s=getComputedStyle(header),l=getComputedStyle(label);return {left:p.left-r.left,right:r.right-p.right,border:s.borderBottomWidth,font:parseFloat(s.fontSize),weight:Number(l.fontWeight),python:!!document.querySelector('.markdown-code-language svg[data-language-icon="python"]'),typescript:document.querySelector('.markdown-code-language[data-language="typescript"]')?.textContent}})()`);
  assert.ok(codeHeader.left>=18&&codeHeader.right>=18,'horizontal scrolling preserves an inset on both edges');
  assert.equal(codeHeader.border,'0px');assert.ok(codeHeader.font>=13&&codeHeader.weight>=600);
  assert.equal(codeHeader.python,true);assert.equal(codeHeader.typescript,'TypeScript');

  assert.ok(await evaluate("[...document.querySelectorAll('.markdown-code-block,.markdown-table-scroll,.mermaid-diagram')].every(e=>{const s=getComputedStyle(e);return s.cornerShape==='superellipse(1.5)'&&s.borderTopLeftRadius==='18px'})"),'Markdown cards share the panel superellipse geometry');

  await waitFor("[...document.querySelectorAll('.chat-markdown pre')].at(-1).dataset.scrolling==='true'");
  await waitFor("![...document.querySelectorAll('.chat-markdown pre')].at(-1).dataset.scrolling");
  assert.equal(await evaluate("getComputedStyle([...document.querySelectorAll('.chat-markdown pre')].at(-1),'::-webkit-scrollbar-thumb').backgroundColor"),'rgba(0, 0, 0, 0)','scrollbar hides after scrolling stops');

  await clickElement("document.querySelector('.mermaid-diagram-action')");
  await waitFor("document.querySelector('.mermaid-preview-dialog .mermaid-diagram-svg svg')");
  assert.equal(await evaluate("new Set([...document.querySelectorAll('.mermaid-diagram-svg svg')].map(e=>e.id)).size"),2,'cached inline and preview diagrams have independent SVG IDs');
  await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await waitFor("!document.querySelector('.mermaid-preview-dialog')");
  await evaluate('window.__businessTest.markdownStreaming(true)');
  await waitFor("document.querySelector('.message-output.streaming .mermaid-diagram-svg svg')");
  await evaluate('window.__businessTest.markdownStreaming(false)');
  await waitFor("document.querySelector('.mermaid-diagram-svg svg')");
  await call('Emulation.setDeviceMetricsOverride',{width:360,height:800,deviceScaleFactor:1,mobile:false});
  await pause(100);
  assert.ok(await evaluate("document.querySelector('.markdown-fixture').scrollWidth<=innerWidth"),'Markdown stays within a narrow window');
  await evaluate("document.querySelector('.markdown-fixture').scrollTop=0");
  await capturePolish('markdown-narrow');
  await clickElement("document.querySelector('.mermaid-diagram-action')");
  await waitFor("document.querySelector('.mermaid-preview-dialog .mermaid-diagram-svg svg')");
  assert.ok(await evaluate("(()=>{const r=document.querySelector('.mermaid-preview-toolbar').getBoundingClientRect();return r.left>=0&&r.right<=innerWidth})()"),'floating toolbar fits a narrow window');
  await capturePolish('mermaid-canvas-narrow');
  await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await waitFor("!document.querySelector('.mermaid-preview-dialog')");
  await call('Emulation.clearDeviceMetricsOverride');
  console.log('Markdown: reading typography, responsive tables, code copy, sanitized HTML, themed cached diagrams and streaming diagrams passed');
  await evaluate("window.__businessTest.polish('outline-long')");
  await waitFor("document.querySelectorAll('.question-outline-item').length===40");
  assert.ok(await evaluate("[...document.querySelectorAll('.question-outline-item')].every(e=>e.getBoundingClientRect().height===16)"),'outline slots match the 16px pointer calculation');
  await evaluate("document.querySelector('.question-outline-list').scrollTop=160");
  await pause(50);
  assert.ok(await evaluate(`(() => {
    const rail = document.querySelector('.question-outline');
    const list = rail.querySelector('.question-outline-list');
    const styles = [getComputedStyle(rail), getComputedStyle(list), getComputedStyle(rail, '::before'), getComputedStyle(rail, '::after')];
    return list.scrollTop > 0 && list.scrollTop + list.clientHeight < list.scrollHeight && styles.every(style =>
      style.backgroundImage === 'none' && style.backgroundColor === 'rgba(0, 0, 0, 0)' && style.boxShadow === 'none');
  })()`), 'a scrollable outline leaves the chat visible through the rail and both edges');
  const outlinePoint=await evaluate("(()=>{const r=document.querySelectorAll('.question-outline-item')[14].getBoundingClientRect();return {x:r.right-8,y:r.top+8}})()");
  await call('Input.dispatchMouseEvent',{type:'mouseMoved',...outlinePoint});
  await waitFor("document.querySelector('.question-outline-tooltip-text')?.textContent==='问题 15'");
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.question-outline-item.hovered')).backgroundColor"),'rgba(0, 0, 0, 0)','outline hover has no wide button background');
  await call('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...outlinePoint});
  await call('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...outlinePoint});
  assert.equal(await evaluate('window.__businessTest.outlineJump()'),14,'hover label and click target agree after rail scrolling');
  console.log('Question outline: fixed row geometry, transparent hover and scroll hit testing passed');
  await evaluate("window.__businessTest.polish('group-messages')");
  await waitFor("document.querySelector('.online-image-preview img')?.naturalWidth>0");
  await evaluate("window.__businessTest.groupBottom();document.querySelector('.group-messages-fixture textarea').blur()");await pause(750);
  const composerHistoryFrames=await evaluate(`new Promise(resolve=>{
    const viewport=document.querySelector('.group-messages-fixture .chat-messages');
    const field=document.querySelector('.group-messages-fixture textarea');
    const frames=[];const start=performance.now();field.focus();
    function sample(now){frames.push({padding:getComputedStyle(viewport).paddingBottom,height:viewport.scrollHeight,top:viewport.scrollTop});if(now-start<720)requestAnimationFrame(sample);else resolve(frames)}requestAnimationFrame(sample);
  })`);
  assert.equal(new Set(composerHistoryFrames.map(frame=>frame.padding)).size,1,'composer focus never animates the history padding');
  assert.equal(new Set(composerHistoryFrames.map(frame=>frame.height)).size,1,'composer expansion does not reflow message history');
  assert.ok(Math.max(...composerHistoryFrames.map(frame=>frame.top))-Math.min(...composerHistoryFrames.map(frame=>frame.top))<1,'composer expansion never squeezes or scrolls messages');
  await evaluate("document.querySelector('.group-messages-fixture textarea').blur()");await pause(750);

  await evaluate("window.__businessTest.setDraft('前文 后文')");
  await waitFor("document.querySelector('.group-messages-fixture textarea').value==='前文 后文'");
  await evaluate("document.querySelector('.group-messages-fixture textarea').setSelectionRange(3,3)");
  const authorSelector='[data-message-id="online:remote"] .message-author-mention';
  const authorBefore=await evaluate(`(()=>{const b=document.querySelector(${JSON.stringify(authorSelector)});b.scrollIntoView({block:'center'});return {width:b.getBoundingClientRect().width,visibility:getComputedStyle(b.querySelector('.message-author-prefix')).visibility}})()`);
  assert.equal(authorBefore.visibility,'hidden');
  await clickElement(`document.querySelector(${JSON.stringify(authorSelector)})`);
  await waitFor("document.querySelector('.group-messages-fixture textarea').value==='前文 @远端成员 后文'");
  assert.equal(await evaluate(`document.querySelector(${JSON.stringify(authorSelector)}).getBoundingClientRect().width`),authorBefore.width,'mention prefix uses reserved space');
  assert.equal(await evaluate("document.activeElement===document.querySelector('.group-messages-fixture textarea')"),true);
  await evaluate("window.__businessTest.setDraft('');document.querySelector('.group-messages-fixture textarea').blur()");
  await clickElement("document.querySelector('[data-message-id=\"online:remote\"] button[aria-label=添加表情回应]')");
  await waitFor("document.querySelector('.reaction-palette')");
  const reactionPalette = await evaluate(`(() => {const p=document.querySelector('.reaction-palette');const buttons=[...p.querySelectorAll('button')];return {width:p.getBoundingClientRect().width,rows:new Set(buttons.map(b=>Math.round(b.getBoundingClientRect().top))).size,borders:buttons.map(b=>getComputedStyle(b).borderTopWidth)}})()`);
  assert.equal(reactionPalette.rows,1,'reaction palette stays on one line');
  assert.ok(reactionPalette.width < 300,'reaction palette is compact');
  assert.ok(reactionPalette.borders.every(width=>width==='0px'),'emoji buttons have no default border');
  await clickElement("document.querySelector('.reaction-palette button[aria-label=👍]')");
  await waitFor("document.querySelector('[data-message-id=\"online:remote\"] .reaction-chip[aria-pressed=true]')?.textContent.includes('2')");
  assert.match(await evaluate("document.querySelector('[data-message-id=\"online:remote\"] .reaction-chip').title"),/远端成员.*我/);
  await clickElement("document.querySelector('[data-message-id=\"online:remote\"] .reaction-chip')");
  await waitFor("document.querySelector('[data-message-id=\"online:remote\"] .reaction-chip[aria-pressed=false]')?.textContent.includes('1')");
  await waitFor("document.querySelector('.online-reply-thumbnail img')?.naturalWidth>0");
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.online-reply-preview')).borderLeftWidth"),'0px');
  assert.equal(await evaluate("document.querySelector('.online-reply-preview .online-reply-quote')?.getAttribute('aria-hidden')"),'true');
  assert.equal(await evaluate("document.querySelector('.online-reply-quote path').getAttribute('transform')"),'rotate(180 12 12)');
  await evaluate("document.querySelector('.online-reply-preview').click()");
  await waitFor("Boolean(document.querySelector('.message-item.jump-highlight'))");
  await pause(300); // Let the focus background fade in before sampling its color.
  const jumpStyle=await evaluate("(()=>{const style=getComputedStyle(document.querySelector('.message-item.jump-highlight'));return {outline:style.outlineStyle,border:style.borderTopWidth,background:getComputedStyle(document.querySelector('.message-item.jump-highlight'),'::before').backgroundColor}})()");
  assert.equal(jumpStyle.outline,'none');assert.equal(jumpStyle.border,'0px');assert.notEqual(jumpStyle.background,'rgba(0, 0, 0, 0)');
  assert.equal(await evaluate("!!document.querySelector('.question-outline')"),false,'group chat has no outline');
  const combinedAgentActions=await evaluate(`(()=>{const row=document.querySelector('[data-message-id="online:agent"]');const buttons=[...row.querySelectorAll('.message-export-bar button')];return {count:buttons.length,centers:buttons.map(e=>{const r=e.getBoundingClientRect();return r.top+r.height/2}),footers:row.querySelectorAll('.online-message-footer').length}})()`);
  assert.equal(combinedAgentActions.count,5,'copy, Markdown export, image export, reply and reaction share one toolbar');
  assert.ok(Math.max(...combinedAgentActions.centers)-Math.min(...combinedAgentActions.centers)<1,'all five actions share the same vertical center');
  assert.equal(combinedAgentActions.footers,0,'agent actions have no duplicate second row');

  const humanBubble=await evaluate(`(()=>{const row=document.querySelector('[data-message-id="online:remote"]');return {bubble:!!row.querySelector('.message-output.user'),exports:row.querySelectorAll('.message-export-bar').length,left:getComputedStyle(row.querySelector('.message-output.user')).marginLeft}})()`);
  assert.deepEqual(humanBubble,{bubble:true,exports:0,left:'0px'});
  const agentActions=await evaluate(`(()=>{const bar=document.querySelector('[data-message-id="online:agent"] .message-export-bar');return {alignment:getComputedStyle(bar).justifyContent,buttons:bar.querySelectorAll('button svg').length,labels:[...bar.querySelectorAll('button')].every(b=>!!b.getAttribute('aria-label')),text:bar.textContent.trim()}})()`);
  assert.deepEqual(agentActions,{alignment:'flex-start',buttons:5,labels:true,text:''});
  assert.equal(await evaluate("document.querySelectorAll('.online-message-status').length"),1,'only own messages show receipts');
  const receiptRing=await evaluate(`(() => {
    const summary=document.querySelector('.online-message-status .receipt-trigger');
    return {width:summary.getBoundingClientRect().width,label:summary.getAttribute('aria-label'),
      progress:summary.querySelector('.receipt-ring-progress')?.getAttribute('stroke-dashoffset'),text:summary.textContent.trim()};
  })()`);
  assert.equal(receiptRing.width,24,'receipt progress stays compact');
  assert.equal(receiptRing.progress,'50','read progress reflects one of two recipients');
  assert.equal(receiptRing.text,'');
  assert.ok(receiptRing.label.includes('1 人已读'),'full counts remain accessible');
  await hoverElement("document.querySelector('.online-message-status .receipt-trigger')");
  assert.ok(await evaluate("document.querySelector('.receipt-list').textContent.includes('远端成员') && document.querySelector('.receipt-list').textContent.includes('已读') && document.querySelector('.receipt-list').textContent.includes('未触达')"));
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.receipt-list')).borderTopWidth"),'1px');
  const receiptBounds=await evaluate("(()=>{const p=document.querySelector('.receipt-list').getBoundingClientRect();return {left:p.left,top:p.top,right:p.right,bottom:p.bottom,width:innerWidth,height:innerHeight}})()");
  assert.ok(receiptBounds.left>=11 && receiptBounds.top>=11 && receiptBounds.right<=receiptBounds.width-11 && receiptBounds.bottom<=receiptBounds.height-11,'receipt popup stays within the window');

  await evaluate("window.dispatchEvent(new Event('blur'))");
  await waitFor("document.querySelector('.online-message-status').dataset.open==='false'");
  await waitFor("!document.querySelector('.receipt-list')");
  await hoverElement("document.querySelector('.online-message-status .receipt-trigger')");
  await clickElement("document.querySelector('.group-messages-fixture textarea')");
  await waitFor("document.querySelector('.online-message-status').dataset.open==='false'");
  await pause(700);
  await clickElement("document.querySelector('[data-message-id=\"online:agent\"] button[aria-label=回复]')");
  await waitFor("document.querySelector('.online-message-status').dataset.open==='false'");
  await waitFor("document.querySelector('.composer-reply-preview')?.textContent.includes('Agent 分析结果')");
  // Wait for expansion before clicking the moving cancel control.
  await pause(700);
  await clickElement("document.querySelector('button[aria-label=取消回复]')");
  await waitFor("!document.querySelector('.composer-reply-preview')");
  assert.equal(await evaluate("document.querySelectorAll('.online-message-actions button[aria-label=引用]').length"),0);
  await clickElement("document.querySelector('.online-image-preview')");
  await waitFor("document.querySelector('.image-lightbox') || document.querySelector('.lightbox-overlay')");
  const imageClip=await evaluate(`(() => {const frame=document.querySelector('.image-lightbox-image-frame');
    const style=getComputedStyle(frame);return {shape:style.cornerShape,overflow:style.overflow,
      radius:style.borderTopLeftRadius,imageRadius:getComputedStyle(frame.querySelector('img')).borderTopLeftRadius};})()`);
  assert.deepEqual(imageClip,{shape:'superellipse(1.5)',overflow:'hidden',radius:'14px',imageRadius:'0px'},
    'the image is clipped by a continuous-corner container rather than a rounded replaced element');

  const previewStyle=await evaluate("({shadow:getComputedStyle(document.querySelector('.image-lightbox-dialog')).boxShadow,scrim:getComputedStyle(document.querySelector('.image-lightbox')).backgroundColor})");
  assert.equal(previewStyle.shadow,'none');assert.notEqual(previewStyle.scrim,'rgba(0, 0, 0, 0)');
  await evaluate("window.__galleryImage=document.querySelector('.image-lightbox-image-frame img').src;window.__businessTest.replaceGroupSnapshot()");
  await pause(100);
  assert.equal(await evaluate("document.querySelector('.image-lightbox-image-frame img')?.src"),await evaluate('window.__galleryImage'),'new snapshots keep the open image preview');
  await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await evaluate('window.__businessTest.groupBottom()');await pause(120);
  const distanceToBottom="(()=>{const e=document.querySelector('.group-messages-fixture .chat-messages');return e.scrollHeight-e.clientHeight-e.scrollTop})()";
  assert.ok(await evaluate(distanceToBottom)<2);
  await evaluate(`(() => {
    window.__stablePreview=document.querySelector('.online-image-preview img');
    window.__stablePreviewUrl=window.__stablePreview.src;
    window.__previewReads=0;
    const read=window.electronAPI.readOnlineGroupAttachment;
    window.electronAPI.readOnlineGroupAttachment=async(...args)=>{
      window.__previewReads++;
      await new Promise(resolve=>setTimeout(resolve,30));
      return read(...args);
    };
  })()`);
  await evaluate('window.__businessTest.appendGroupMessage(true)');await pause(160);
  assert.ok(await evaluate(distanceToBottom)<2,'sending forces the latest message into view');
  await evaluate('window.__businessTest.reconcileGroupMessages()');await pause(160);
  assert.ok(await evaluate(distanceToBottom)<2,'backend reconciliation preserves bottom lock');
  assert.deepEqual(await evaluate(`({sameNode:document.querySelector('.online-image-preview img')===window.__stablePreview,
    sameSource:window.__stablePreview.src===window.__stablePreviewUrl,reads:window.__previewReads})`),
    {sameNode:true,sameSource:true,reads:0},'sending and receipt reconciliation keep decoded previews without rereading attachments');
  await evaluate('window.__businessTest.groupImagePreview(window.__stablePreviewUrl)');await pause(30);
  await evaluate('window.__businessTest.groupImagePreview(undefined)');await pause(60);
  assert.deepEqual(await evaluate(`({sameNode:document.querySelector('.online-image-preview img')===window.__stablePreview,
    sameSource:window.__stablePreview.src===window.__stablePreviewUrl,reads:window.__previewReads})`),
    {sameNode:true,sameSource:true,reads:0},'dropping an optimistic preview after send keeps the image visible');

  const layoutFrames = await evaluate(`new Promise(resolve => {
    const viewport=document.querySelector('.group-messages-fixture .chat-messages');
    const image=document.querySelector('.online-image-preview img');
    const frames=[];let count=0;
    function frame() {
      // Late content sizing occurs after the normal rAF bottom seek. Sample
      // after paint so a stale scroll position cannot hide behind final state.
      image.style.height=(280+count*8)+'px';
      setTimeout(()=>{
        frames.push(viewport.scrollHeight-viewport.clientHeight-viewport.scrollTop);
        if(++count<5) requestAnimationFrame(frame);else resolve(frames);
      },0);
    }
    requestAnimationFrame(frame);
  })`);
  assert.ok(layoutFrames.every(distance=>distance<2), 'late layout never paints a frame away from the bottom: '+JSON.stringify(layoutFrames));
  await evaluate("(()=>{const e=document.querySelector('.group-messages-fixture .chat-messages');e.dispatchEvent(new WheelEvent('wheel',{deltaY:-300,bubbles:true}));e.scrollTop=0})()");await pause(80);
  await evaluate('window.__businessTest.appendGroupMessage(false)');await pause(180);
  assert.equal(await evaluate("document.querySelector('.group-messages-fixture .chat-messages').scrollTop"),0,'reading older messages is not interrupted');
  await waitFor("Boolean(document.querySelector('.return-bottom-button'))");
  await evaluate('window.__businessTest.replaceGroupSnapshot()');await pause(100);
  assert.ok(await evaluate("document.querySelector('.return-bottom-button').textContent.includes('新消息')"),'new messages expand the bottom button');
  const pendingCount=await evaluate("document.querySelector('.return-bottom-label').textContent");
  await evaluate('window.__businessTest.replaceGroupSnapshot()');await pause(100);
  assert.notEqual(await evaluate("document.querySelector('.return-bottom-label').textContent"),pendingCount,'new message count increments once per new ID');
  await clickElement("document.querySelector('.return-bottom-button')",false);
  await waitFor("!document.querySelector('.return-bottom-button')");
  assert.ok(await evaluate(distanceToBottom)<2,'return-bottom button reaches the latest message');
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.group-messages-fixture .chat-input'),'::after').content"),'none','no opaque footer strip');

  await evaluate("(()=>{const e=document.querySelector('.group-messages-fixture .chat-messages');e.dispatchEvent(new WheelEvent('wheel',{deltaY:-1,bubbles:true}));e.scrollTop=e.scrollHeight-e.clientHeight-240})()");
  await waitFor("Boolean(document.querySelector('.return-bottom-button'))");
  await clickElement("document.querySelector('.return-bottom-button')",false);
  assert.ok(await evaluate(distanceToBottom)>4,'nearby return to bottom moves smoothly instead of jumping');
  await waitFor(`${distanceToBottom}<1`);
  const nativeOverscroll=await evaluate(`(() => {
    const viewport=document.querySelector('.group-messages-fixture .chat-messages');
    const stream=viewport.querySelector('.message-stream');
    const event=new WheelEvent('wheel',{deltaY:120,bubbles:true,cancelable:true});
    viewport.dispatchEvent(event);
    return {cancelled:event.defaultPrevented,transform:stream.style.transform,transition:stream.style.transition};
  })()`);
  assert.deepEqual(nativeOverscroll,{cancelled:false,transform:'',transition:''},'scroll gestures remain native, passive and free of full-history transforms');
  await pause(240);
  assert.equal(await evaluate("document.querySelector('.group-messages-fixture .message-stream').style.transform"),'','no timer guesses trackpad release');
  const readGeometryWork=await evaluate(`new Promise(resolve => {
    const viewport=document.querySelector('.group-messages-fixture .chat-messages');
    const rows=viewport.querySelectorAll('[data-message-index]').length;
    const original=Element.prototype.getBoundingClientRect;
    const focus=Object.getOwnPropertyDescriptor(document,'hasFocus');
    const visibility=Object.getOwnPropertyDescriptor(document,'visibilityState');
    Object.defineProperty(document,'hasFocus',{configurable:true,value:()=>true});
    Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});
    let measurements=0;
    Element.prototype.getBoundingClientRect=function(){if(this.hasAttribute('data-message-index'))measurements++;return original.call(this)};
    for(let i=0;i<50;i++)viewport.dispatchEvent(new Event('scroll'));
    setTimeout(()=>{
      Element.prototype.getBoundingClientRect=original;
      if(focus)Object.defineProperty(document,'hasFocus',focus);else delete document.hasFocus;
      if(visibility)Object.defineProperty(document,'visibilityState',visibility);else delete document.visibilityState;
      resolve({measurements,rows});
    },260);
  })`);
  assert.ok(readGeometryWork.measurements>0 && readGeometryWork.measurements<readGeometryWork.rows*3,'a burst of scroll events does not scan the entire history for each event: '+JSON.stringify(readGeometryWork));

  await capturePolish('group-messages');
  await evaluate('window.__businessTest.imageOnlyMessages()');
  for (const index of [0,1]) {
    const selector='[data-message-id="image-only-'+index+'"]';
    await evaluate("document.querySelector('.group-messages-fixture .chat-messages').dispatchEvent(new WheelEvent('wheel',{deltaY:-1,bubbles:true}))");
    await evaluate(`document.querySelector('${selector} button[aria-label=回复]').scrollIntoView({block:'center'})`);await pause(100);
    await clickElement(`document.querySelector('${selector} button[aria-label=回复]')`);
    await waitFor("document.querySelector('.composer-reply-preview')?.textContent.includes('preview.svg')");
    assert.equal(await evaluate(`document.querySelector('${selector} .with-inline-reply .online-attachment-block')!==null`),true,
      'image-only messages keep an accessible reply control alongside the attachment');
    assert.equal(await evaluate(`document.querySelectorAll('${selector} button[aria-label=回复]').length`),1);
    const footerGeometry=await evaluate(`(()=>{const row=document.querySelector('${selector}');const card=row.querySelector('.online-attachment-card').getBoundingClientRect();const actions=row.querySelector('.inline-message-controls').getBoundingClientRect();return {center:Math.abs(card.top+card.height/2-actions.top-actions.height/2),side:${index}===1?actions.right<=card.left:actions.left>=card.right}})()`);
    assert.ok(footerGeometry.center<1 && footerGeometry.side,'attachment actions align with the metadata row on the correct side');

    await pause(700);
    await clickElement("document.querySelector('button[aria-label=取消回复]')");
    await waitFor("!document.querySelector('.composer-reply-preview')");
  }
  await evaluate('window.__businessTest.appendHumanSequence()');
  await pause(80);
  const sequence = await evaluate(`(() => {
    const rows=[0,1,2].map(i=>document.querySelector('[data-message-id="sequence-'+i+'"]'));
    const bubble=rows[0].querySelector('[data-message-bubble]'),style=getComputedStyle(bubble);
    return {headers:rows.map(r=>r.querySelectorAll('.message-meta').length),
      grouped:rows.map(r=>r.classList.contains('message-continuation')),
      avatar:rows[0].querySelector('.message-agent-avatar').getBoundingClientRect().width,
      corners:[style.borderTopLeftRadius,style.borderTopRightRadius,style.borderBottomLeftRadius],
      replies:rows.map(r=>r.querySelectorAll('button[aria-label=回复]').length)};
  })()`);
  assert.deepEqual(sequence,{headers:[1,0,1],grouped:[false,true,false],avatar:32,corners:['6px','18px','18px'],replies:[1,1,1]},
    'adjacent human messages share identity chrome; different peers with the same name stay separate');
  await waitFor("!document.querySelector('[data-message-id=\"sequence-0\"] [data-send-pop]')");
  const replyGeometry=await evaluate(`(() => {
    const a=document.querySelector('[data-message-id="sequence-0"]');
    const b=document.querySelector('[data-message-id="sequence-1"]');
    const bubble=a.querySelector('[data-message-bubble]').getBoundingClientRect();
    const next=b.querySelector('[data-message-bubble]').getBoundingClientRect();
    const reply=a.querySelector('button[aria-label=回复]').getBoundingClientRect();
    const own=getComputedStyle(document.querySelector('[data-message-id="online:self"] [data-message-bubble]'));
    return {gap:next.top-bubble.bottom,replyGap:reply.left-bubble.right,
      centerDelta:Math.abs((reply.top+reply.bottom-bubble.top-bubble.bottom)/2),
      ownCorners:[own.borderTopLeftRadius,own.borderTopRightRadius]};
  })()`);
  assert.ok(Math.abs(replyGeometry.gap-6)<1,'consecutive bubbles have only a 6px gap');
  assert.ok(Math.abs(replyGeometry.replyGap-6)<1 && replyGeometry.centerDelta<1,'reply sits beside the bubble and is vertically centered: '+JSON.stringify(replyGeometry));
  assert.deepEqual(replyGeometry.ownCorners,['18px','6px'],'own bubble keeps the small corner on the right');
  console.log('Group chat: human bubbles, left icon-only agent actions, own member receipts, reply-only composer, image preview and hidden outline passed');
  await evaluate('window.__businessTest.groupBottom()');
  await clickElement("document.querySelector('.group-messages-fixture textarea')");
  await pause(750);
  await call('Input.insertText',{text:'连续输入第一条'});
  await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
  await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
  await waitFor("document.querySelector('.group-messages-fixture textarea').value===''");
  assert.equal(await evaluate("document.activeElement===document.querySelector('.group-messages-fixture textarea')"),true,'Enter send preserves group composer focus');
  await call('Input.insertText',{text:'连续输入第二条'});
  await clickElement("document.querySelector('.group-messages-fixture .send-btn')",false);
  await waitFor("document.querySelector('.group-messages-fixture textarea').value===''");
  assert.equal(await evaluate("document.activeElement===document.querySelector('.group-messages-fixture textarea')"),true,'click send preserves group composer focus');
  await evaluate("window.__businessTest.cancelPop();document.querySelector('.group-messages-fixture textarea').blur()");
  await evaluate("window.__businessTest.popSend('原位放大的新消息')");
  await waitFor("document.querySelector('[data-send-pop]')");
  const popState=await evaluate("(()=>{const target=document.querySelector('[data-send-pop]');const animation=target.getAnimations()[0];return {start:animation.effect.getKeyframes()[0].transform,origin:animation.effect.getKeyframes()[0].transformOrigin,hidden:target.style.visibility,draft:document.querySelector('.group-messages-fixture textarea').value,overlays:document.querySelectorAll('[data-send-hero]').length}})()");
  assert.deepEqual(popState,{start:'scale(0.6)',origin:'100% 0%',hidden:'',draft:'',overlays:0});
  const bubbleOpacityFrames=await evaluate("new Promise(resolve=>{const bubble=document.querySelector('[data-send-pop]'),frames=[];const sample=()=>{frames.push(Number(getComputedStyle(bubble).opacity));if(frames.length<6)requestAnimationFrame(sample);else resolve(frames)};requestAnimationFrame(sample)})");
  assert.ok(bubbleOpacityFrames.every(opacity=>opacity===1),'a newly sent bubble never fades to transparent');
  assert.equal(await evaluate("document.querySelector('[data-send-pop]').getAnimations()[0].effect.getKeyframes()[1].transform"),'scale(1.07)');
  await evaluate("window.__bubbleUnderTest=document.querySelector('[data-send-pop]');window.__bubbleAnimation=window.__bubbleUnderTest.getAnimations()[0];window.__businessTest.reconcileGroupMessages()");
  await pause(60);
  assert.equal(await evaluate("window.__bubbleUnderTest.isConnected && window.__bubbleUnderTest.getAnimations()[0]===window.__bubbleAnimation"),true,'group reconciliation preserves the same bubble and running bounce');
  assert.equal(await evaluate("window.__bubbleUnderTest.hasAttribute('data-message-bubble')"),true);
  await capturePolish('send-bubble-pop');
  await waitFor("!document.querySelector('[data-send-pop]')");
  assert.equal(await evaluate("[...document.querySelectorAll('.message-item')].at(-1).querySelector('.message-output.user').style.visibility"),'');
  await evaluate('window.__businessTest.reconcileGroupMessages()');await pause(80);
  assert.equal(await evaluate("document.querySelectorAll('[data-send-pop]').length"),0,'receipt reconciliation never replays the entrance');
  await evaluate("window.__businessTest.popSend('连续发送第一条')");
  await evaluate("window.__businessTest.popSend('连续发送第二条')");
  await waitFor("document.querySelectorAll('[data-send-pop]').length===2");
  await evaluate("window.dispatchEvent(new WheelEvent('wheel',{deltaY:-100}))");
  assert.equal(await evaluate("document.querySelectorAll('[data-send-pop]').length"),0);
  assert.equal(await evaluate("[...document.querySelectorAll('.message-output.user')].filter(e=>e.style.visibility==='hidden').length"),0);
  await call('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  await evaluate("window.__businessTest.popSend('减少动态效果直接显示')");await pause(80);
  assert.equal(await evaluate("document.querySelectorAll('[data-send-pop]').length"),0);
  await call('Emulation.setEmulatedMedia',{features:[]});
  await evaluate('window.__businessTest.appendIncomingHuman()');
  await waitFor("document.querySelector('[data-send-pop]')");
  assert.equal(await evaluate("document.querySelector('[data-send-pop]').getAnimations()[0].effect.getKeyframes()[0].transformOrigin"),'0% 0%');
  await evaluate('window.__businessTest.cancelPop()');
  await evaluate('window.__businessTest.messageGroupMode(false)');
  await evaluate("window.__businessTest.popSend('个人聊天共用相同气泡')");
  await waitFor("document.querySelector('[data-send-pop]')");
  assert.equal(await evaluate("document.querySelector('[data-send-pop]').hasAttribute('data-message-bubble')"),true);
  assert.equal(await evaluate("document.querySelector('[data-send-pop]').getAnimations()[0].effect.getKeyframes()[1].transform"),'scale(1.07)');
  await evaluate('window.__businessTest.cancelPop();window.__businessTest.messageGroupMode(true)');
  console.log('Send bubble: in-place scale, no flight overlay, immediate draft release, continuous sends, interruption and reduced-motion fallback passed');
  await evaluate("window.__businessTest.popSend('👨‍👩‍👧‍👦👍🏽')");
  await waitFor("document.querySelector('.message-bubble.emoji-only')");
  assert.ok(await evaluate("parseFloat(getComputedStyle(document.querySelector('.message-bubble.emoji-only')).fontSize)>=30"),'emoji-only messages have enlarged typography');
  assert.ok(await evaluate("parseFloat(getComputedStyle(document.querySelector('.message-bubble.emoji-only .markdown-body')).fontSize)>=36"),'rendered emoji inherits the enlarged size');
  await evaluate("window.__businessTest.cancelPop();window.__businessTest.popSend('文字🙂')");
  assert.equal(await evaluate("document.querySelector('.message-item:last-child .message-bubble').classList.contains('emoji-only')"),false);
  await evaluate('window.__businessTest.cancelPop()');

  await evaluate('window.__businessTest.longTextMessages()');
  for(const width of [600,360]) {
    await call('Emulation.setDeviceMetricsOverride',{width,height:800,deviceScaleFactor:1,mobile:false});
    await pause(120);
    for(const index of [0,1]) {
      const geometry=await evaluate(`(()=>{const row=document.querySelector('[data-message-id="long-text-${index}"]'),bubble=row.querySelector('.message-bubble').getBoundingClientRect(),controls=row.querySelector('.inline-message-controls').getBoundingClientRect(),line=row.querySelector('.with-inline-reply').getBoundingClientRect();return {gap:${index}===1?bubble.left-controls.right:controls.left-bubble.right,center:Math.abs(bubble.top+bubble.height/2-controls.top-controls.height/2),inside:bubble.left>=line.left-1&&bubble.right<=line.right+1&&controls.left>=line.left-1&&controls.right<=line.right+1}})()`);
      assert.ok(geometry.gap>=5&&geometry.center<1&&geometry.inside,'text controls stay beside the bubble at '+width+'px: '+JSON.stringify(geometry));
    }
  }
  await call('Emulation.clearDeviceMetricsOverride');
  console.log('Narrow chat: incoming and outgoing multiline bubbles reserve full action and receipt width');

  await evaluate(`window.electronAPI.onBrowserPageContextMenu = callback => {
    window.__browserMenuListener = callback;
    return () => { delete window.__browserMenuListener; };
  }; window.__businessTest.polish('browser-navigation')`);
  await waitFor("document.querySelector('.browser-view-navigation')");
  await evaluate('window.__businessTest.prepareBrowserNavigation()');
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.browser-view-navigation svg')].map(e=>e.dataset.icon)"),['x','arrow-left','arrow-right','refresh']);
  await waitFor("!document.querySelector('.browser-view-back').disabled && document.querySelector('.browser-view-forward').disabled");
  await clickElement("document.querySelector('.browser-view-back')");
  await waitFor("document.querySelector('.browser-view-back').disabled && !document.querySelector('.browser-view-forward').disabled");
  assert.equal(await evaluate("document.querySelector('.browser-view-url-input').value"),'https://example.test/first');
  await clickElement("document.querySelector('.browser-view-forward')");
  await waitFor("document.querySelector('.browser-view-forward').disabled");
  await clickElement("document.querySelector('.browser-view-reload')");
  await clickElement("document.querySelector('.browser-view-close')");
  assert.deepEqual(await evaluate('window.__businessTest.browserNavEvents()'),{back:1,forward:1,reload:1,close:1});
  console.log('Browser toolbar: registered SVG icons, history availability, back/forward, reload and close passed');

  await evaluate(`document.querySelector('.browser-view-url-input').dispatchEvent(new MouseEvent('contextmenu', {bubbles:true,button:2,clientX:60,clientY:20}))`);
  await waitFor("document.querySelector('.browser-address-context-menu')");
  await evaluate('window.__businessTest.setBrowserInteractive(false)');
  await waitFor("document.querySelector('.browser-view-shell').inert && !document.querySelector('.browser-address-context-menu')");
  await evaluate('window.__businessTest.setBrowserInteractive(true)');
  await waitFor("!document.querySelector('.browser-view-shell').inert");
  const requestBrowserMenu = `(() => {
    const guest = document.querySelector('.browser-view-webview');
    guest.getWebContentsId = () => 42;
    guest.executeJavaScript = () => new Promise(resolve => { window.__resolveBrowserMenu = resolve; });
    window.__browserMenuListener({webContentsId:42,params:{x:60,y:40,selectionText:'selected text'}});
    return typeof window.__resolveBrowserMenu === 'function';
  })()`;
  const finishBrowserMenu = `window.__resolveBrowserMenu({selectionText:'selected text',elementInfo:null}); delete window.__resolveBrowserMenu;
    new Promise(resolve => requestAnimationFrame(resolve))`;
  assert.equal(await evaluate(requestBrowserMenu), true);
  await evaluate('window.__businessTest.setBrowserInteractive(false)');
  await waitFor("document.querySelector('.browser-view-shell').inert");
  await evaluate('window.__businessTest.setBrowserInteractive(true)');
  await waitFor("!document.querySelector('.browser-view-shell').inert");
  await evaluate(finishBrowserMenu);
  assert.equal(await evaluate("Boolean(document.querySelector('.browser-page-context-menu, .browser-address-context-menu'))"), false, 'a late guest menu cannot reopen after leaving and returning');
  assert.equal(await evaluate(requestBrowserMenu), true);
  await evaluate(finishBrowserMenu);
  await waitFor("document.querySelector('.browser-page-context-menu')");
  await evaluate('delete window.electronAPI.onBrowserPageContextMenu');
  console.log('Browser menus: inactive address menu clears, stale guest capture is ignored, and active context menu still opens');

  await evaluate("window.__businessTest.polish('workspace-motion')");
  await waitFor("document.querySelector('.workspace-motion')");
  for (const open of [true, false]) {
    const frames = await evaluate(`new Promise(resolve => {
      const frames=[], start=performance.now(); window.__businessTest.drawer(${open});
      function sample(t) {
        const panel=document.querySelector('.workspace-panel');
        frames.push({t:t-start,drawer:panel?.getBoundingClientRect().width||0,
          chat:document.querySelector('.motion-chat').getBoundingClientRect().width,
          header:document.querySelector('.motion-header').getBoundingClientRect().width,
          text:document.querySelector('.motion-text').getBoundingClientRect().width});
        if(t-start<560) requestAnimationFrame(sample); else resolve(frames);
      } requestAnimationFrame(sample);
    })`);
    assert.ok(frames.some(f=>f.drawer>20&&f.drawer<340),'drawer has intermediate widths');
    assert.ok(Math.max(...frames.map(f=>f.text))-Math.min(...frames.map(f=>f.text))<1,'text adopts final wrapping immediately');
    assert.ok(frames.every(f=>Math.abs(f.chat-f.header)<1),'header follows the chat boundary');
    assert.ok(Math.abs(frames.at(-1).drawer-(open?360:0))<1,'drawer reaches final width');
    assert.ok(frames.slice(1).every((f,i)=>Math.abs(f.chat-frames[i].chat)<Math.max(140,(f.t-frames[i].t)*2.5)),'no single-frame chat width jump');
  }
  console.log('Workspace drawer: nonlinear open/close, smooth chat boundary/header and immediate stable text width passed');
  console.log('Polish: sidebar actions, shared groups, composer focus and send, search variant, studio segments/stepper, scheduled fonts/surfaces, online layout and close passed');

  const windowsControlsScreenshot = process.argv.includes('--windows-controls-screenshot');
  if (windowsControlsScreenshot) {
    await evaluate("Object.defineProperty(navigator, 'userAgentData', { configurable: true, value: { platform: 'Windows' } })");
  }
  // Keep the dynamic import alive while the settings fixture unmounts.
  await evaluate('window.__chatShellReady = window.__mountChatShell()');
  await waitFor("document.querySelector('.app-root .dock-top > .dock-item')");
  await clickElement("document.querySelector('.app-root .dock-top > .dock-item')");
  await waitFor("document.querySelector('.chat-shell-full .conversation-sidebar-shell .conv-sidebar')");

  const shellAuthTrigger = "document.querySelector('.chat-shell-full .auth-mode-btn')";
  const shellAuthPicker = "document.querySelector('.composer-auth-dropdown')";
  const autoApprovalOption = `${shellAuthPicker}?.querySelector('[data-mode=auto]')`;
  const shellChatDock = "document.querySelector('.app-root .dock-top > .dock-item')";
  const launchpadDock = "document.querySelector('.app-root .dock-bottom > .dock-divider + .dock-item')";
  const settingsDock = "document.querySelector('.app-root .dock-account')";
  const visitSettings = async () => {
    await evaluate(`${settingsDock}.click()`);
    await waitFor("document.querySelector('.dock-account-menu [data-account-action=settings]')");
    await evaluate("document.querySelector('.dock-account-menu [data-account-action=settings]').click()");
  };
  const openShellAuth = async () => {
    await evaluate("document.querySelector('.chat-shell-full .chat-input textarea').focus()");
    await waitFor(`${shellAuthTrigger}?.checkVisibility({ opacityProperty:true, visibilityProperty:true }) &&
      ${shellAuthTrigger}.closest('.composer-stage').getAnimations().length === 0`);
    await clickElement(shellAuthTrigger, false);
    await waitFor(`${autoApprovalOption}?.getBoundingClientRect().top > 0 &&
      ${shellAuthPicker}.getAnimations().every(animation => animation.playState !== 'running')`);
  };
  await openShellAuth();
  if (await evaluate(`${autoApprovalOption}.matches('[aria-pressed=true]')`)) {
    await clickElement(`${shellAuthPicker}.querySelector('[data-mode=strict]')`, false);
    await waitFor(`!${shellAuthPicker}`);
    await openShellAuth();
  }
  const initialApprovalLabel = await evaluate(`${shellAuthTrigger}.textContent.trim()`);
  for (const [dock, page] of [[settingsDock, '.settings-root'], [launchpadDock, '.lp-overlay']]) {
    const point = await evaluate(`(() => {
      const rect = (${autoApprovalOption}).getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    })()`);
    // Change views without relying on the popover's pointer-down outside dismissal.
    if (dock === settingsDock) await visitSettings();
    else await evaluate(`${dock}.click()`);
    await waitFor(`document.querySelector('${page}') && document.querySelector('.chat-shell-hidden')`);
    assert.ok(await evaluate(`document.elementFromPoint(${point.x}, ${point.y})?.closest('${page}')`),
      `${page} owns the pointer target at the old approval option`);
    assert.ok(await evaluate(`!${shellAuthPicker}?.contains(document.activeElement)`), 'focus leaves the hidden approval picker');
    await call('Input.dispatchMouseEvent', { type:'mousePressed', ...point, button:'left', clickCount:1 });
    await call('Input.dispatchMouseEvent', { type:'mouseReleased', ...point, button:'left', clickCount:1 });
    if (page === '.settings-root') {
      assert.equal(await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', {
        key:${JSON.stringify('\\')}, metaKey:true, cancelable:true
      }))`), true, 'the hidden chat does not consume its sidebar shortcut');
    }
    await clickElement(shellChatDock, false);
    await waitFor(`${shellAuthTrigger} && !${shellAuthPicker}`);
    assert.equal(await evaluate(`${shellAuthTrigger}.textContent.trim()`), initialApprovalLabel);
    await openShellAuth();
  }
  await pressKey('Escape', 27);
  await waitFor(`!${shellAuthPicker}`);
  console.log('Page isolation: Settings and Launchpad own clicks while the hidden chat retains its approval mode');

  const studioDock = "document.querySelector('.app-root .dock-top > .dock-item:nth-child(2)')";
  const automationDock = "document.querySelector('.app-root .dock-top > .dock-item:nth-child(3)')";
  const projectDraftField = "document.querySelector('.project-dialog .project-field input')";
  const taskDraftField = "document.querySelector('.st-editor-card .st-form-grid input[type=text]')";
  const setDraftField = (field, value) => evaluate(`(() => {
    const input = ${field};
    input.value = ${JSON.stringify(value)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await clickElement(studioDock, false);
  await waitFor("document.querySelector('.studio-home [data-start=edit]')");
  await clickElement("document.querySelector('.studio-home [data-start=edit]')");
  await waitFor(projectDraftField);
  await setDraftField(projectDraftField, '保留剪辑草稿');
  await visitSettings();
  await waitFor(`document.querySelector('.settings-root') && !${projectDraftField}`);
  await clickElement(studioDock, false);
  await waitFor(`${projectDraftField}?.value === '保留剪辑草稿'`);
  await pressKey('Escape', 27);
  await waitFor(`!${projectDraftField}`);

  await clickElement(automationDock, false);
  await waitFor("document.querySelector('.st-root .st-task-edit-btn')");
  await clickElement("document.querySelector('.st-root .st-task-edit-btn')");
  await waitFor(taskDraftField);
  await setDraftField(taskDraftField, '保留自动化草稿');
  const automationSelect = "document.querySelector('.st-model-hint').parentElement.querySelector('[data-native-select-trigger]')";
  await clickElement(automationSelect);
  await waitFor("document.querySelector('[data-slot=select-content][data-state=open]')");
  await visitSettings();
  await waitFor("document.querySelector('.settings-root') && !document.querySelector('[data-slot=select-content][data-state=open]')");
  await clickElement(automationDock, false);
  await waitFor(`${taskDraftField}?.value === '保留自动化草稿'`);
  await evaluate(`${shellChatDock}.click()`);
  await waitFor("document.querySelector('.chat-shell-full .conversation-sidebar-shell .conv-sidebar')");
  console.log('Page isolation: cached Studio and Automation release their overlays and retain draft state');

  if (windowsControlsScreenshot) {
    await waitFor("document.querySelectorAll('.app-root .windows-controls button').length === 3");
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 600, y: 400 });
    await pause(250);
    const screenshot = await call('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 470, height: 245, scale: 1 } });
    await fs.writeFile('/tmp/worldbase-windows-controls-refined.png', Buffer.from(screenshot.data, 'base64'));
    await hoverElement("document.querySelector('.app-root .windows-controls')", false);
    await waitFor(controlsVisible);
    const hoverScreenshot = await call('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 470, height: 245, scale: 1 } });
    await fs.writeFile('/tmp/worldbase-windows-controls-hover.png', Buffer.from(hoverScreenshot.data, 'base64'));
  }
  for (const collapsed of [true, false]) {
    const { frames, panelRadius } = await evaluate(`new Promise(resolve => {
      const shell = document.querySelector('.conversation-sidebar-shell');
      const chat = document.querySelector('.chat-main');
      const panelRadius = parseFloat(getComputedStyle(shell).getPropertyValue('--ui-radius-panel'));
      const frames = [];
      const start = performance.now();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify('\\')}, metaKey: true }));
      function sample(time) {
        const style = getComputedStyle(shell);
        const list = shell.querySelector('.conv-sidebar');
        // v-show retains the list after the animation. A display:none card
        // has no painted corners, even though getComputedStyle reports radii.
        const listStyle = getComputedStyle(list);
        frames.push({
          width: shell.getBoundingClientRect().width,
          background: style.backgroundColor,
          chatRadius: parseFloat(getComputedStyle(chat).borderTopLeftRadius),
          hidden: listStyle.display === 'none',
          listWidth: list.getBoundingClientRect().width,
          cornerRadii: [listStyle.borderTopLeftRadius, listStyle.borderTopRightRadius,
            listStyle.borderBottomRightRadius, listStyle.borderBottomLeftRadius].map(parseFloat)
        });
        if (time - start < 420) requestAnimationFrame(sample);
        else resolve({ frames, panelRadius });
      }
      requestAnimationFrame(sample);
    })`);
    assert.ok(frames.some(frame => frame.width > 0 && frame.width < 260), 'sidebar resizes across intermediate frames');
    assert.ok(frames.every(frame => frame.background === 'rgba(0, 0, 0, 0)'), 'the shell does not paint over the rounded card');
    assert.equal(frames.at(-1).hidden, collapsed, 'v-show hides the list only in the collapsed state');
    assert.ok(frames.filter(frame => frame.hidden).every(frame => frame.width === 0 && frame.listWidth === 0),
      'the list stays visible throughout the fold');
    const moving = frames.filter(frame => !frame.hidden && frame.listWidth < 259.5);
    assert.ok(moving.length > 0);
    assert.ok(moving.every(frame => frame.cornerRadii.every(radius => radius >= panelRadius)), 'the moving card keeps its four panel-radius corners');
    if (collapsed) {
      assert.ok(frames.some(frame => frame.width === 260 && frame.listWidth === 260 && frame.cornerRadii.every(radius => radius > 0)),
        'the card rounds all four corners before either the shell or the card moves');
    } else {
      const settling = frames.filter(frame => !frame.hidden && frame.cornerRadii[1] < panelRadius);
      assert.ok(settling.every(frame => frame.width === 260 && frame.listWidth === 260), 'the corners settle only at full width');
      assert.ok(settling.some(frame => frame.cornerRadii[1] > 0), 'the card eases back to its resting corners after expanding');
      assert.equal(frames.at(-1).cornerRadii[1], 0);
      assert.ok(frames.filter(frame => frame.width < 16).every(frame => frame.chatRadius === 16),
        'the chat surface keeps the outer frame rounded while expanding away from the left edge');
    }
    assert.equal(frames.at(-1).width, collapsed ? 0 : 260);
  }
  console.log('Chat sidebar: rounds before shrinking, stays rounded while moving, and settles its corners after reaching full width');

  // Exercise the real shell's composer and modal with macOS responses controlled by the fixture.
  const computerButton = "document.querySelector('.chat-shell-full .computer-use-btn')";
  const computerStatus = `${computerButton}?.querySelector('.computer-use-status')?.textContent.trim()`;
  const computerDialog = "document.querySelector('.computer-permissions-dialog')";
  const permissionControl = selector => `${computerDialog}?.querySelector('${selector}')`;
  const pressComputerButton = async () => {
    await evaluate("document.querySelector('.chat-shell-full .chat-input textarea').focus()");
    await waitFor(`${computerButton}.checkVisibility({opacityProperty:true,visibilityProperty:true}) &&
      ${computerButton}.closest('.composer-stage').getAnimations().length === 0`);
    await clickElement(computerButton, false);
  };
  await waitFor(`${computerStatus} === '需授权'`);
  await pressComputerButton();
  await waitFor(`${permissionControl('.computer-app-drag')}?.draggable`);
  assert.deepEqual(await evaluate("window.__computerAccess.requests"), [], 'opening setup never requests system access');
  assert.ok(await evaluate(`${computerDialog}.textContent.includes('WorldBase.app')`));
  await capturePolish('computer-permissions');
  await evaluate(`${permissionControl('.computer-app-drag')}.dispatchEvent(
    new DragEvent('dragstart', {bubbles:true, cancelable:true, dataTransfer:new DataTransfer()}))`);
  await clickElement(permissionControl('.computer-app-reveal'));
  await waitFor("window.__computerAccess.drags === 1 && window.__computerAccess.reveals === 1");
  await clickElement(permissionControl('[data-permission=screen]'));
  await waitFor('window.__computerAccess.requests.length === 1');
  assert.deepEqual(await evaluate("window.__computerAccess.requests"), ['screen']);
  await evaluate("window.__computerAccess.screen = true; window.dispatchEvent(new Event('focus'))");
  await waitFor(permissionControl('[data-permission=screen][data-granted=true]'));
  assert.equal(await evaluate(`!!${permissionControl('.computer-permissions-enable')}`), false);
  await capturePolish('computer-permissions-partial');
  await pressKey('Escape', 27);
  await waitFor(`!${computerDialog} && ${computerStatus} === '需授权'`);
  assert.equal(await evaluate(`${computerButton}.matches('[aria-pressed=true]')`), false);

  await pressComputerButton();
  await waitFor(permissionControl('[data-permission=accessibility]:not(:disabled)'));
  await clickElement(permissionControl('[data-permission=accessibility]'));
  await waitFor('window.__computerAccess.requests.length === 2');
  assert.deepEqual(await evaluate("window.__computerAccess.requests"), ['screen', 'accessibility']);
  await evaluate('window.__computerAccess.accessibility = true');
  await clickElement(permissionControl('.computer-permissions-refresh'));
  await waitFor(permissionControl('.computer-permissions-enable:not(:disabled)'));
  assert.equal(await evaluate(`${computerButton}.matches('[aria-pressed=true]')`), false, 'grants alone do not enable computer use');
  await capturePolish('computer-permissions-ready');
  await clickElement(permissionControl('.computer-permissions-enable'));
  await waitFor(`!${computerDialog} && ${computerButton}.matches('[aria-pressed=true]') && ${computerStatus} === '已开启'`);
  await pressComputerButton();
  await waitFor(`${computerButton}.matches('[aria-pressed=false]') && ${computerStatus} === '已授权'`);
  await pressComputerButton();
  await waitFor(`${computerStatus} === '已开启'`);
  // Run a simulated opted-in turn, navigate, then stop it from the new chat.
  await evaluate(`Object.assign(window.electronAPI, {
    onStreamEvent: () => () => {},
    saveConversation: async ({ messages, ...summary }) => ({ summary }),
    chatStream: (...args) => new Promise(resolve => {
      Object.assign(window.__computerAccess, { session: args[1], enabled: args[14], finish: resolve });
    }),
    stopChatStream: async id => {
      window.__computerAccess.stopped = id;
      window.__computerAccess.finish({ ok:true });
      return { ok:true, stopped:true };
    }
  }); document.querySelector('.chat-shell-full .chat-input textarea').focus()`);
  await call('Input.insertText', {text:'测试电脑操作'});
  await clickElement("document.querySelector('.chat-shell-full .send-btn')");
  await waitFor('window.__computerAccess.enabled === true');
  await waitFor(`${computerButton}.checkVisibility({opacityProperty:true, visibilityProperty:true})`);
  await clickElement("document.querySelector('.chat-shell-full .conv-new-btn')");
  const backgroundTask = "document.querySelector('.computer-use-background')";
  await waitFor(`${backgroundTask} && !${computerButton}`);
  await clickElement(`${backgroundTask}.querySelector('[data-variant=destructive]')`);
  await waitFor(`!${backgroundTask} && ${computerStatus} === '已授权'`);
  assert.ok(await evaluate("window.__computerAccess.stopped === window.__computerAccess.session"));
  await evaluate('window.__computerAccess.screen = false');
  await pressComputerButton();
  await waitFor(`${computerDialog} && ${computerStatus} === '需授权'`);
  assert.equal(await evaluate(`${computerButton}.matches('[aria-pressed=true]')`), false, 'a revoked grant blocks one-click activation');
  await pressKey('Escape', 27);
  await waitFor(`!${computerDialog}`);
  const checksAfterClose = await evaluate("window.__computerAccess.checks");
  await evaluate("window.dispatchEvent(new Event('focus'))");
  assert.equal(await evaluate("window.__computerAccess.checks"), checksAfterClose, 'focus rechecks are scoped to open setup');
  console.log('Computer use: permission labels, targeted settings, app drag, Finder, rechecks, cancel and explicit enable passed');

  // Drive the real workspace and both composers. Only the stream transport is simulated.
  const mainAnswer = '主聊天回复 · [执行清单](/tmp/重跑%20记录/清单.md)';
  await evaluate(`(() => {
    const listeners = new Map();
    const runs = window.__chatRuns = [];
    const saved = window.__savedChats = [];
    Object.assign(window.electronAPI, {
      saveConversation: async ({ messages, ...summary }) => {
        saved.push(summary.id);
        return { summary };
      },
      onStreamEvent(id, receive) {
        listeners.set(id, receive);
        return () => listeners.delete(id);
      },
      chatStream: (messages, id, conversationId, ...options) => new Promise(resolve => {
        const run = { messages, id, conversationId, temporary: options.at(-1) === true, resolve };
        runs.push(run);
        const content = [${JSON.stringify(mainAnswer)}, '第一条侧聊回复', '第二条侧聊生成中'][runs.length - 1];
        listeners.get(id)({ type: 'token', content });
        if (runs.length === 3) return;
        listeners.get(id)({ type: 'done', message: { role: 'assistant', content } });
        resolve({ ok: true });
      }),
      stopChatStream: async id => {
        const run = runs.find(run => run.id === id);
        run.stopped = true;
        run.resolve({ ok: true });
        return { ok: true, stopped: true };
      }
    });
  })()`);
  const sendChatText = async (selector, text) => {
    await clickElement(`document.querySelector('${selector} .chat-input textarea')`, false);
    await call('Input.insertText', { text });
    await pressKey('Enter', 13);
  };
  const sideChat = "document.querySelector('.side-chat')";
  const sideInput = `${sideChat}?.querySelector('.chat-input textarea')`;
  const tabs = "document.querySelectorAll('.chat-panel-workspace .workspace-tab')";
  const sideOption = "[...document.querySelectorAll('.workspace-add-option')].find(button => button.textContent.trim() === '侧边聊天')";
  const addSideChat = async count => {
    await clickElement("document.querySelector('.chat-panel-workspace .workspace-add-btn')", false);
    await waitFor(sideOption);
    await clickElement(sideOption, false);
    await waitFor(`${tabs}.length === ${count} && ${sideInput}?.value === ''`);
    assert.ok(await evaluate(`!${sideChat}.querySelector('.workspace-panel, .header-workspace-toggle, .conv-sidebar')`));
  };
  const closeActiveTab = async () => {
    const close = "document.querySelector('.chat-panel-workspace .workspace-tab.active .workspace-tab-close')";
    await hoverElement(close, false);
    await clickElement(close, false);
  };
  await sendChatText('.chat-shell-full .chat-main', '主聊天问题');
  await waitFor("document.querySelector('.chat-main .chat-messages')?.textContent.includes('主聊天回复')");
  await clickElement("document.querySelector('.chat-shell-full .header-workspace-toggle')");
  await waitFor("document.querySelector('.chat-panel-workspace:not(.workspace-drawer-enter-active)')");
  await waitFor("document.querySelector('.chat-panel-workspace .workspace-panel-empty')");
  // Measure both sides of the breakpoint without persisting a new drawer width.
  const entryLayouts = await evaluate(`(() => {
    const empty = document.querySelector('.chat-panel-workspace .workspace-panel-empty');
    const shell = empty.closest('.workspace-panel-shell');
    const buttons = [...empty.querySelectorAll('.workspace-panel-empty-actions .workspace-panel-empty-btn')];
    const original = shell.style.cssText;
    const scrollTop = empty.scrollTop;
    try {
      return [456, 455, 300].map(width => {
        shell.style.width = width + 'px';
        shell.style.height = width === 300 ? '260px' : '800px';
        empty.scrollTop = 0;
        const bounds = empty.getBoundingClientRect();
        const boxes = buttons.map(button => button.getBoundingClientRect());
        const descriptions = buttons.map(button => {
          const text = button.querySelector('.workspace-entry-description');
          return text?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ? text.textContent.trim() : '';
        });
        const rows = new Map();
        for (const box of boxes) rows.set(box.top, (rows.get(box.top) || 0) + 1);
        const fits = empty.scrollWidth <= empty.clientWidth && boxes.every(box =>
          box.width > 0 && box.left >= bounds.left && box.right <= bounds.right);
        empty.scrollTop = empty.scrollHeight;
        const canScroll = ['auto', 'scroll'].includes(getComputedStyle(empty).overflowY)
          && empty.scrollTop > 0 && boxes[0].top >= bounds.top
          && buttons.at(-1).getBoundingClientRect().bottom <= bounds.bottom + 1;
        return { width: bounds.width, rows: [...rows.values()], descriptions, fits, canScroll };
      });
    } finally {
      shell.style.cssText = original;
      empty.scrollTop = scrollTop;
    }
  })()`);
  assert.deepEqual(entryLayouts.map(layout => layout.width), [456, 455, 300]);
  for (const layout of entryLayouts) {
    const details = JSON.stringify(layout);
    assert.deepEqual(layout.rows, layout.width >= 456 ? [2, 2, 2] : [1, 1, 1, 1, 1, 1], details);
    assert.equal(new Set(layout.descriptions).size, 6, details);
    assert.ok(layout.descriptions.every(text => text && !text.startsWith('chatUi.')), details);
    assert.ok(layout.fits, details);
    if (layout.width === 300) assert.ok(layout.canScroll, details);
  }
  console.log('Workspace entries: six descriptions, two columns at 456px, one below and vertical scrolling at 300px passed');
  await capturePolish('workspace-entries');
  await addSideChat(1);
  await sendChatText('.side-chat', '第一条侧聊问题');
  await waitFor(`${sideChat}?.textContent.includes('第一条侧聊回复')`);
  await clickElement(sideInput, false);
  await call('Input.insertText', { text: '侧聊草稿' });
  await addSideChat(2);
  await sendChatText('.side-chat', '第二条侧聊问题');
  await waitFor(`${sideChat}?.textContent.includes('第二条侧聊生成中')`);
  const chatRuns = await evaluate('window.__chatRuns.map(({ messages, conversationId, temporary }) => ({ messages, conversationId, temporary }))');
  assert.equal(new Set(chatRuns.map(run => run.conversationId)).size, 3);
  for (const [index, question] of [[1, '第一条侧聊问题'], [2, '第二条侧聊问题']]) {
    assert.equal(chatRuns[index].temporary, true);
    assert.deepEqual(chatRuns[index].messages.map(message => message.content), ['主聊天问题', mainAnswer, question]);
  }
  await clickElement(`${tabs}[0].querySelector('[role=tab]')`);
  await waitFor(`${sideInput}?.value === '侧聊草稿' && ${sideChat}.textContent.includes('第一条侧聊回复')`);
  assert.ok(await evaluate(`${tabs}[1].querySelector('.workspace-status.running') !== null`));
  assert.equal(await evaluate("document.querySelector('.chat-main textarea').value"), '');
  const workspaceViews = [];
  const captureWorkspaceThemes = async view => {
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 8, y: 362 });
    await evaluate('document.activeElement.blur()');
    for (const theme of ['light', 'dark']) {
      await evaluate(`window.__applyWorkspaceTheme('${theme}')`);
      await pause(250);
      await capturePolish(`${view}-${theme}`);
      const layout = await evaluate(`(() => {
        const bounds = selector => {
          const { top, height } = document.querySelector(selector).getBoundingClientRect();
          return { top, height };
        };
        // Resolve transparent children and color-mix() against their painted ancestors.
        const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
        function color(selector, text = false) {
          const element = document.querySelector(selector);
          const layers = text ? [getComputedStyle(element).color] : [];
          for (let node = element; node; node = node.parentElement) layers.unshift(getComputedStyle(node).backgroundColor);
          ctx.clearRect(0, 0, 1, 1);
          for (const layer of layers) {
            ctx.fillStyle = layer;
            ctx.fillRect(0, 0, 1, 1);
          }
          return Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3);
        }
        const code = '.code-line:not(.selected) .code-line-content';
        const gutter = '.code-line:not(.selected) .line-number';
        return {
          header: bounds('.chat-panel-title'), tabs: bounds('.workspace-tab-strip'),
          main: color('.chat-main .chat-messages'), strip: color('.workspace-tab-strip'),
          ...(document.querySelector('.side-chat') ? { side: color('.side-chat .chat-messages') } : {
            code: color(code), gutter: color(gutter), text: color(code, true), number: color(gutter, true),
            keyword: color(code + ' .hljs-keyword', true), selection: color('.code-line.selected .code-line-content'),
          })
        };
      })()`);
      workspaceViews.push({ theme, view, ...layout });
    }
    await evaluate("window.__applyWorkspaceTheme('light')");
  };
  await captureWorkspaceThemes('side-chat');
  await clickElement(`${tabs}[1].querySelector('[role=tab]')`);
  await waitFor(`${sideChat}?.textContent.includes('第二条侧聊生成中')`);
  await closeActiveTab();
  await waitFor(`window.__chatRuns[2].stopped && ${tabs}.length === 1 && ${sideInput}?.value === '侧聊草稿'`);
  await addSideChat(2);
  assert.equal(await evaluate(`${sideChat}.textContent.includes('第二条侧聊')`), false);
  await closeActiveTab();
  await waitFor(`${tabs}.length === 1`);

  await call('Emulation.setDeviceMetricsOverride', { width: 1500, height: 850, deviceScaleFactor: 1, mobile: false });
  await evaluate("window.__mockWorkspaceFolder(); document.querySelector('.workspace-resize-handle').focus()");
  for (let step = 0; step < 9; step++) await pressKey('ArrowLeft', 37);
  await clickElement("document.querySelector('.chat-panel-workspace .workspace-add-btn')", false);
  const codeOption = "[...document.querySelectorAll('.workspace-add-option')].find(button => button.textContent.trim() === '代码')";
  await waitFor(codeOption);
  await clickElement(codeOption, false);
  const choosePreview = "document.querySelector('.workspace-preview .preview-placeholder button')";
  await waitFor(choosePreview);
  assert.equal(await evaluate("!!document.querySelector('.workspace-preview .path-file, .code-preview')"), false);
  const openWorkspaceTree = async () => {
    const toggle = "document.querySelector('.workspace-body .tree-toggle')";
    if (await evaluate(`${toggle}.getAttribute('aria-expanded') === 'false'`)) await clickElement(toggle);
    await waitFor("document.querySelector('.workspace-tree:not([inert])')?.getAnimations().length === 0");
  };
  await openWorkspaceTree();
  await clickElement("document.querySelector('.tree-item[title=\"src/index.ts\"]')");
  await waitFor("document.querySelector('.code-preview')?.textContent.includes('initialPage')");
  await openWorkspaceTree();
  await clickElement("document.querySelector('.tree-item[title*=virtualized]')");
  const codeLine = number => `document.querySelector('.code-line[data-line-number="${number}"]')`;
  await waitFor(`${codeLine(2)}?.querySelector('.hljs-keyword') && ${codeLine(2)}.textContent.includes('page1(')`);
  // The virtual list measures its first viewport after highlighting line 2.
  await waitFor(`${codeLine(10)}?.querySelector('.line-number') && ${codeLine(13)}?.querySelector('.line-number')`);
  await clickElement(`${codeLine(10)}.querySelector('.line-number')`, false);
  await waitFor(`${codeLine(10)}?.classList.contains('pending')`);
  await clickElement(`${codeLine(13)}.querySelector('.line-number')`, false);
  await waitFor("document.querySelectorAll('.code-line.selected').length === 4");
  await captureWorkspaceThemes('workspace-code');
  assert.ok(await evaluate(`(() => {
    const toolbar = document.querySelector('.code-selection-popover').getBoundingClientRect();
    return toolbar.bottom <= ${codeLine(10)}.getBoundingClientRect().top ||
      toolbar.top >= ${codeLine(13)}.getBoundingClientRect().bottom;
  })()`), 'the selection actions leave the selected code readable');
  await clickElement("document.querySelector('.code-selection-cancel')", false);
  for (const [position, number, token] of [[0.5, 25602, 'page3201('], [1, 51194, 'page6400('], [0, 2, 'page1(']]) {
    await evaluate(`(() => { const preview = document.querySelector('.code-preview'); preview.scrollTop = preview.scrollHeight * ${position} })()`);
    await waitFor(`${codeLine(number)}?.querySelector('.hljs-keyword') && ${codeLine(number)}.textContent.includes('${token}')`);
    const windowed = await evaluate(`(() => {
      const preview = document.querySelector('.code-preview');
      const rows = Array.from(preview.querySelectorAll('.code-line'));
      const row = ${codeLine(number)};
      const rect = row.getBoundingClientRect();
      const viewport = preview.getBoundingClientRect();
      return { count: rows.length, number: row.querySelector('.line-number').textContent.trim(),
        visible: rect.bottom > viewport.top && rect.top < viewport.bottom };
    })()`);
    assert.ok(windowed.count < 200 && windowed.visible && windowed.number === String(number), JSON.stringify(windowed));
  }
  await evaluate("document.querySelector('.chat-panel-workspace .workspace-resize-handle').focus()");
  await pressKey('Home', 36);
  await waitFor("document.querySelector('.code-preview').offsetWidth === 300");
  await evaluate("document.querySelector('.code-preview').scrollLeft = 110");
  await waitFor("document.querySelector('.code-preview').scrollLeft > 0");
  assert.ok(await evaluate(`(() => {
    const preview = document.querySelector('.code-preview').getBoundingClientRect();
    const gutter = ${codeLine(2)}.querySelector('.line-number').getBoundingClientRect();
    const path = document.querySelector('.workspace-preview .path-file').getBoundingClientRect();
    return gutter.left === preview.left && path.right <= preview.right && path.width > 0;
  })()`), 'a narrow preview pins the line numbers and keeps the file path inside the header');
  await capturePolish('workspace-code-narrow');
  await closeActiveTab();
  await call('Emulation.clearDeviceMetricsOverride');
  await waitFor(`${tabs}.length === 1 && ${sideInput}?.value === '侧聊草稿'`);
  await closeActiveTab();
  await waitFor(`!${sideChat} && !document.querySelector('.chat-panel-workspace')`);
  assert.deepEqual(await evaluate('[...new Set(window.__savedChats)]'), [chatRuns[0].conversationId]);
  assert.equal(await evaluate("document.querySelector('.chat-shell-full').textContent.includes('第一条侧聊')"), false);
  console.log('Side chats: both tabs inherit main history, preserve independent replies and drafts, and close without leaking content');
  for (const layout of workspaceViews) {
    const { theme, header, tabs, main, strip, side, code, gutter, text, number, keyword, selection } = layout;
    const describe = JSON.stringify(layout);
    assert.deepEqual(tabs, header, describe);
    assert.equal(header.height, 44, describe);
    assert.deepEqual(strip, main, describe);
    if (side) assert.deepEqual(side, main, describe);
    const light = theme === 'light';
    assert.ok(main.every(channel => light ? channel > 200 : channel < 90), describe);
    if (code) {
      assert.deepEqual(gutter, code, describe);
      assert.ok(code.every(channel => light ? channel > 200 : channel < 90), describe);
      assert.notDeepEqual(selection, code, describe);
      const luminance = rgb => rgb.reduce((sum, channel, index) => {
        const value = channel / 255;
        const linear = value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
        return sum + linear * [0.2126, 0.7152, 0.0722][index];
      }, 0);
      const background = luminance(code);
      for (const ink of [text, number, keyword]) {
        const foreground = luminance(ink);
        assert.ok((Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05) >= 3, describe);
      }
    }
  }
  console.log('Workspace: aligned headers and themed chat, code, selection and line numbers passed with 51,200 virtualized lines');

  await verifyFileOutput({ evaluate, waitFor, clickElement, closeActiveTab, capturePolish });
  await evaluate('window.__projectRequests = window.__mockProjectWorkspace()');
  await selectGrouping('项目');
  const browseProjectCode = async name => {
    const row = `[...document.querySelectorAll('.chat-shell-full .conv-group-head-project')].find(row =>
      row.querySelector('.conv-group-name')?.textContent.trim() === ${JSON.stringify(name)})`;
    const action = `(${row})?.querySelector('.conv-group-code[aria-label="浏览代码"]')`;
    await waitFor(action);
    await hoverElement(row);
    await waitFor(`getComputedStyle(${action}).pointerEvents !== 'none'`);
    await clickElement(action, false);
    await waitFor(`document.querySelector('.chat-main .chat-messages')?.textContent.includes(${JSON.stringify(name + ' 会话的历史消息')})`);
    await waitFor("document.querySelector('.chat-panel-workspace:not(.workspace-drawer-enter-active)')");
  };
  await browseProjectCode('SwitchWAN');
  const projectPreview = "document.querySelector('.code-preview')?.textContent.includes('switchWanEnabled')";
  await waitFor(choosePreview);
  assert.deepEqual(await evaluate('window.__projectRequests'), { projects: ['switchwan'], reads: [], picks: 0 },
    'opening a managed project lists its files without reading one or opening the folder picker');
  await openWorkspaceTree();
  await clickElement("document.querySelector('.tree-item[title=switchwan]')");
  await waitFor("document.querySelector('.preview-error')?.textContent.includes('二进制文件')");
  assert.doesNotMatch(await evaluate("document.querySelector('.workspace-preview').textContent"), /Error invoking|Cannot preview|Contents\/MacOS/);
  await clickElement("document.querySelector('.preview-error button')");
  await waitFor("document.activeElement.matches('.file-search-input')");
  await call('Input.insertText', { text: 'main.ts' });
  await waitFor('document.querySelector(".file-search-result")');
  await pressKey('Enter', 13);
  await waitFor(`${projectPreview} && !document.querySelector('.preview-error')`);
  await closeActiveTab();
  await waitFor("!document.querySelector('.chat-panel-workspace')");
  await clickElement("document.querySelector('.chat-shell-full .header-workspace-toggle')");
  const projectEntry = "document.querySelector('.workspace-panel-empty-btn[data-kind=folder]')";
  await waitFor(`${projectEntry}?.textContent.includes('浏览 SwitchWAN') && !document.querySelector('.workspace-drawer-enter-active')`);
  await capturePolish('workspace-project-entries');
  await clickElement("document.querySelector('.workspace-other-folder')");
  await waitFor(`window.__projectRequests.picks === 1 && ${projectEntry}`);
  await clickElement(projectEntry);
  await waitFor(choosePreview);
  assert.deepEqual(await evaluate('window.__projectRequests.reads'), ['switchwan', 'main.ts'],
    'reopening a closed folder tab waits for a new selection');
  await clickElement(choosePreview);
  await waitFor("document.activeElement.matches('.file-search-input')");
  await openWorkspaceTree();
  await clickElement("document.querySelector('.tree-item[title=\"main.ts\"]')");
  await waitFor(projectPreview);
  await browseProjectCode('Unavailable');
  await waitFor("window.__projectRequests.picks === 2 && document.querySelector('.workspace-empty .choose-folder-btn:not(:disabled)')");
  assert.deepEqual(await evaluate('window.__projectRequests.projects'), ['switchwan', 'switchwan', 'unavailable']);
  assert.equal(await evaluate("!!document.querySelector('.code-preview, .workspace-tree')"), false,
    'a canceled picker in another project cannot expose the previous project files');
  await closeActiveTab();
  await waitFor("!document.querySelector('.chat-panel-workspace')");
  console.log('Project code: project navigation, explicit source preview, binary error recovery and missing-directory fallback passed');

  await evaluate(`new Promise((resolve, reject) => {
    const root = document.querySelector('.app-root');
    root.style.setProperty('--app-rail-glass-top', '#345678');
    root.style.setProperty('--app-rail-glass-bottom', '#345678');
    const shell = document.querySelector('.conversation-sidebar-shell');
    const start = performance.now();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify('\\')}, metaKey: true }));
    function freezeFrame(time) {
      const listAnimations = shell.querySelector('.conv-sidebar')?.getAnimations() ?? [];
      if (listAnimations.some(animation => animation.animationName?.includes('conversation-sidebar-shrink'))) {
        for (const animation of [...shell.getAnimations(), ...listAnimations]) {
          animation.pause();
          animation.currentTime = 140;
        }
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      } else if (time - start < 500) {
        requestAnimationFrame(freezeFrame);
      } else {
        reject(new Error('Sidebar shrink animation did not start'));
      }
    }
    requestAnimationFrame(freezeFrame);
  })`);
  const sidebarFrame = await call('Page.captureScreenshot', {format: 'png'});
  const sidebarPixels = await evaluate(`(async () => {
    const image = new Image();
    image.src = 'data:image/png;base64,${sidebarFrame.data}';
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    const bounds = document.querySelector('.chat-shell-full').getBoundingClientRect();
    const pixel = (x, y) => Array.from(context.getImageData(
      Math.floor((bounds.left + x) * image.width / window.innerWidth),
      Math.floor((bounds.top + y) * image.height / window.innerHeight), 1, 1
    ).data);
    return {
      edge: [pixel(4, bounds.height / 4), pixel(4, bounds.height * 3 / 4)],
      canvas: pixel(28, bounds.height / 4),
      corners: [pixel(1, 1), pixel(1, bounds.height - 2)]
    };
  })()`);
  assert.deepEqual(sidebarPixels.edge, [sidebarPixels.canvas, sidebarPixels.canvas], 'chat canvas fills the exposed left edge during the fold');
  assert.deepEqual(sidebarPixels.corners, [[52, 86, 120, 255], [52, 86, 120, 255]], 'the frame keeps its rounded corner cutouts');
  console.log('Chat sidebar: canvas fills the fold with rounded outer corners');

  await waitFor('window.__openEmbeddedPage()');
  const bubble = "document.querySelector('.task-bubble')";
  const pageArea = "document.querySelector('.main-content').getBoundingClientRect()";
  const collapsePageChat = "document.querySelector('.chat-overlay-collapse-btn')";
  await waitFor(`${bubble}?.offsetWidth === 40`);
  const dragPageBubble = async (horizontalPosition, verticalPosition) => {
    const { start, end } = await evaluate(`(() => {
      const bounds = ${bubble}.getBoundingClientRect();
      const area = ${pageArea};
      return {
        start: { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 },
        end: { x: area.left + area.width * ${horizontalPosition}, y: area.top + area.height * ${verticalPosition} }
      };
    })()`);
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...start });
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, ...end });
    await waitFor(`${bubble}.classList.contains('is-dragging')`);
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...end });
  };
  await dragPageBubble(0.01, 0.35);
  await waitFor(`${bubble}.dataset.dockEdge === 'left' && ${bubble}.offsetWidth === 24`);
  assert.ok(await evaluate(`Math.abs(${bubble}.getBoundingClientRect().left - ${pageArea}.left) < 1 && !${collapsePageChat}`));
  await dragPageBubble(0.5, 0.45);
  await waitFor(`!${bubble}.dataset.dockEdge && ${bubble}.offsetWidth === 40 && !${collapsePageChat}`);
  await dragPageBubble(0.99, 0.6);
  await waitFor(`${bubble}.dataset.dockEdge === 'right' && ${bubble}.offsetWidth === 24`);
  const bubbleTop = await evaluate(`${bubble}.getBoundingClientRect().top`);
  await clickElement(bubble, false);
  await waitFor(`${collapsePageChat} && document.activeElement === ${collapsePageChat}`);
  assert.ok(await evaluate("document.querySelector('.chat-overlay-banner').offsetHeight <= 36"));
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13 });
  await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await waitFor(`!${collapsePageChat} && document.activeElement === ${bubble}`);
  assert.ok(await evaluate(`${bubble}.dataset.dockEdge === 'right' && Math.abs(${bubble}.getBoundingClientRect().top - ${bubbleTop}) < 1`));
  await call('Emulation.setDeviceMetricsOverride', { width: 700, height: 520, deviceScaleFactor: 1, mobile: false });
  await waitFor(`Math.abs(${bubble}.getBoundingClientRect().right - ${pageArea}.right) < 1 && ${bubble}.getBoundingClientRect().bottom < ${pageArea}.bottom`);
  await clickElement(bubble, false);
  await waitFor(`${collapsePageChat}`);
  assert.ok(await evaluate("document.querySelector('.chat-overlay-banner').offsetHeight <= 36"));
  await call('Emulation.clearDeviceMetricsOverride');
  console.log('Page operation chat: compact header, drag, two-sided docking, keyboard collapse and resize passed');

} catch (error) {
  console.error(error);
  console.error(diagnostics);
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
  ws?.close();
  electron.kill();
  await server.close();
}
