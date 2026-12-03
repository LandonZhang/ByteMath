/** 内嵌页面冒烟测试，支持线上构建和本地开发服务器。 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { readFile } from 'node:fs/promises';

const origin = process.env.MCP_TEST_ORIGIN ?? 'http://localhost:5198';
async function rpc(method: string, params: object = {}) {
  const res = await fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = (await res.json()) as any;
  assert.ok(!body.error, JSON.stringify(body.error));
  return body.result;
}
const tools = await rpc('tools/list');
const tool = tools.tools.find((t: any) => t.name === 'show_graph');
const resource = (await rpc('resources/read', { uri: tool._meta.ui.resourceUri })).contents[0];
assert.deepEqual(resource._meta.ui.permissions, { clipboardWrite: {} });
const result = await rpc('tools/call', { name: 'show_graph', arguments: { equations: ['a = 2', 'y = a sin(x)'] } });
const inline = process.env.MCP_TEST_INLINE === '1';
const previewTool = tools.tools.find((t: any) => t.name === 'render_graph_preview');
if (inline) {
  assert.match(resource.text, /data-mcp-app data-mcp-inline/);
  assert.doesNotMatch(resource.text, /<script\b[^>]*\bsrc=|<link\b[^>]*\brel="stylesheet"/i);
  assert.deepEqual(resource._meta.ui.csp, { resourceDomains: ['blob:'], connectDomains: [] });
  assert.ok(previewTool && !previewTool._meta?.ui, '草稿预览不打开交互卡片');
  const preview = (view: string) =>
    rpc('tools/call', {
      name: 'render_graph_preview',
      arguments: { equations: ['a = 0.32', 'y = a*x^2', view] },
    });
  const [wide, focused] = await Promise.all([
    preview('view(x = -24..24, y = -16..16)'),
    preview('view(x = -8..8, y = -2..15)'),
  ]);
  const wideImage = wide.content.find((block: any) => block.type === 'image');
  const focusedImage = focused.content.find((block: any) => block.type === 'image');
  assert.equal(wide.structuredContent.rendered, true);
  assert.equal(focused.structuredContent.rendered, true);
  assert.equal(focusedImage.mimeType, 'image/png');
  assert.equal(Buffer.from(focusedImage.data, 'base64').subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.notEqual(wideImage.data, focusedImage.data, '改变视角后预览像素更新');
  const state = focused.structuredContent.graph_snapshot;
  assert.equal(state.parameters.a, 0.32);
  assert.notDeepEqual(state.panels[0].x_range, wide.structuredContent.graph_snapshot.panels[0].x_range);
  const invalid = await rpc('tools/call', {
    name: 'render_graph_preview',
    arguments: { equations: ['y = ('] },
  });
  assert.equal(invalid.structuredContent.rendered, false);
  assert.equal(invalid.structuredContent.rows[0].status, 'error');
  assert.ok(invalid.content.every((block: any) => block.type !== 'image'));
} else {
  assert.equal(previewTool, undefined, '未配置后台浏览器时不发布预览工具');
}
const browser = await chromium.launch({
  channel: process.env.PLAYWRIGHT_CHROMIUM_CHANNEL,
  args: ['--enable-unsafe-swiftshader'],
});
try {
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
  const hostOrigin = 'http://127.0.0.1:5195';
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: hostOrigin });
  await page.addInitScript(() => {
    const state = window as any;
    state.traceResults = [];
    state.renderFrames = 0;
    state.workersTerminated = 0;
    const drawArrays = WebGL2RenderingContext.prototype.drawArrays;
    WebGL2RenderingContext.prototype.drawArrays = function (...args) {
      if (state.axisDepthPasses && args[0] === this.TRIANGLES) {
        const program = this.getParameter(this.CURRENT_PROGRAM);
        if (program && this.getUniformLocation(program, 'uGlyphs')) {
          state.axisDepthPasses.add(this.getParameter(this.DEPTH_FUNC));
        }
      }
      return drawArrays.apply(this, args);
    };
    const clear = WebGL2RenderingContext.prototype.clear;
    WebGL2RenderingContext.prototype.clear = function (mask: number) {
      state.renderFrames++;
      return clear.call(this, mask);
    };
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      terminate() {
        state.workersTerminated++;
        super.terminate();
      }
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        this.addEventListener('message', event => state.traceResults.push(event.data));
      }
    };
    state.openai = {
      widgetState: {
        privateContent: {
          source: JSON.stringify(['a = 2', 'y = a sin(x)']),
          equations: ['a = 1.5', 'y = a sin(x)'],
        },
      },
      setWidgetState(value: unknown) {
        state.savedWidgetState = value;
      },
    };
  });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', msg => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  // Use a public-looking origin so Chromium's local-network permission does
  // not mask the CORS/CSP behavior we are testing. Preserve server headers.
  const assetOrigin = 'https://equation-assets.test';
  const assetRequests: string[] = [];
  await page.route(`${assetOrigin}/**`, async route => {
    assetRequests.push(route.request().url());
    const response = await page.request.get(route.request().url().replace(assetOrigin, origin));
    await route.fulfill({ response });
  });
  // A separate origin, with no nested iframe permission inside the app.
  await page.route(`${hostOrigin}/**`, route =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html><body style="margin:0"><iframe title="Graph" sandbox="allow-scripts allow-same-origin allow-popups" allow="clipboard-write" style="width:100%;height:520px;border:0"></iframe></body></html>',
    }),
  );
  await page.goto(hostOrigin);
  await page.evaluate(
    ({ html, origin }) => {
      const frame = document.querySelector('iframe')!;
      const state = window as any;
      state.messages = [];
      state.sendResult = (value: unknown) =>
        frame.contentWindow!.postMessage(
          { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: value },
          '*',
        );
      state.sendContext = (value: unknown) =>
        frame.contentWindow!.postMessage(
          { jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: value },
          '*',
        );
      state.sendInput = (args: unknown, partial = false) =>
        frame.contentWindow!.postMessage(
          {
            jsonrpc: '2.0',
            method: `ui/notifications/tool-input${partial ? '-partial' : ''}`,
            params: { arguments: args },
          },
          '*',
        );
      window.addEventListener('message', event => {
        if (event.source !== frame.contentWindow || event.data?.jsonrpc !== '2.0') return;
        const message = event.data;
        state.messages.push(message);
        if (!message.method) return; // A response to a host request, e.g. teardown.
        let response = {};
        if (message.method === 'ui/initialize') {
          state.framesAtInitialize = (frame.contentWindow as any).renderFrames;
          response = {
            protocolVersion: message.params.protocolVersion,
            hostInfo: { name: 'test-host', version: '1' },
            hostCapabilities: {
              openLinks: {},
              downloadFile: {},
              updateModelContext: { structuredContent: {}, image: {} },
            },
            hostContext: {
              theme: 'dark',
              displayMode: 'inline',
              availableDisplayModes: ['inline', 'fullscreen'],
              containerDimensions: { maxHeight: 520 },
              safeAreaInsets: { top: 18, right: 12, bottom: 24, left: 16 },
              styles: {
                variables: {
                  '--color-background-secondary': '#20252b',
                  '--color-text-primary': '#ebf0f5',
                  '--font-sans': 'Georgia, serif',
                  '--font-mono': 'Courier New, monospace',
                },
                css: { fonts: '@font-face { font-family: TestHost; src: local("Arial"); }' },
              },
            },
          };
        }
        if (message.method === 'ui/notifications/initialized')
          state.sendInput({ equations: ['a = 2', 'y = a sin('] }, true);
        if (message.method === 'ui/notifications/size-changed') frame.style.height = `${message.params.height}px`;
        if (message.method === 'ui/request-display-mode') response = { mode: state.forcedMode ?? message.params.mode };
        if (message.method === 'ui/open-link') response = state.rejectOpenLink ? { isError: true } : {};
        if (message.method === 'ui/download-file') {
          if (state.rejectDownload) response = { isError: true };
          else {
            const { uri, mimeType, blob } = message.params.contents[0].resource;
            const link = document.createElement('a');
            link.download = new URL(uri).pathname.slice(1);
            link.href = `data:${mimeType};base64,${blob}`;
            link.click();
          }
        }
        if (message.id !== undefined)
          frame.contentWindow!.postMessage({ jsonrpc: '2.0', id: message.id, result: response }, '*');
      });
      // Same resource restrictions as the declared policy; inline style is used
      // by the existing graph controls and the host bridge's sizing helpers.
      frame.srcdoc = html.replace(
        '<head>',
        `<head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${origin} blob: 'unsafe-inline'; style-src ${origin} 'unsafe-inline'; img-src ${origin} data:; worker-src blob:; connect-src 'none'; frame-src 'none'">`,
      );
    },
    { html: resource.text.replaceAll(origin, assetOrigin), origin: assetOrigin },
  );
  const frame = page.frames().find(f => f !== page.mainFrame())!;
  await frame
    .waitForSelector('.eq-slider input[type=range]', { state: 'attached', timeout: 10000 })
    .catch(async error => {
      console.error({
        errors,
        messages: await page.evaluate(() => (window as any).messages),
        body: await frame.locator('body').innerText(),
      });
      throw error;
    });
  await frame.waitForFunction(() => document.querySelectorAll('.eq-line').length === 2);
  assert.equal(await page.evaluate(() => (window as any).framesAtInitialize), 0, '先握手，再渲染');
  assert.ok(
    (await frame.locator('.eq-line').last().textContent())?.includes('sin('),
    'Partial arguments render before tool completion',
  );
  assert.equal(await frame.locator('#app-status').textContent(), 'Drawing graph…');
  assert.ok(await frame.locator('#app-reset').isHidden(), 'Reset waits for a confirmed graph');
  assert.ok(await frame.locator('#app-open-browser').isHidden(), '浏览器打开按钮等待已确认的图表');
  assert.ok(await frame.locator('#app-attach-graph').isHidden(), '图像附件等待已确认的图表');
  assert.ok(await frame.locator('#app-save-graph').isHidden(), '保存图片等待已确认的图表');
  await page.evaluate(() => (window as any).sendInput({ equations: ['a = 2', 'y = a sin(x)'] }));
  await frame.waitForFunction(() => document.getElementById('app-status')?.textContent === '');
  assert.ok(
    (await frame.locator('.eq-line').first().textContent())?.includes('1.5'),
    'Complete input restores saved edits before the result',
  );
  await frame.evaluate(() => ((window as any).earlyRow = document.querySelector('.eq-line')));
  assert.equal(
    await page.evaluate(
      () => (window as any).messages.filter((m: any) => m.method === 'ui/update-model-context').length,
    ),
    0,
    'Unconfirmed input is not published',
  );
  await page.evaluate(value => (window as any).sendResult(value), result);
  await frame.waitForFunction(() => document.getElementById('app-status')?.textContent === '');
  assert.ok(
    await frame.evaluate(() => (window as any).earlyRow === document.querySelector('.eq-line')),
    'Matching result does not rebuild the graph',
  );
  assert.ok(await frame.locator('#panel').isVisible(), 'Embedded editor starts open');
  assert.ok(await frame.locator('#panel-chip').isHidden(), 'Chip stays hidden while the editor is open');
  const panelBox = await frame.locator('#panel').boundingBox();
  assert.ok(panelBox && panelBox.x >= 28 && panelBox.y >= 30, 'Panel respects host safe areas');
  await frame.locator('.eq-slider input[type=range]').waitFor();
  assert.equal(await frame.locator('#equations').evaluate(el => getComputedStyle(el).fontSize), '13px');
  assert.equal(await frame.locator('#shot').count(), 0, 'screenshot control is site-only');
  assert.equal(await frame.locator('#rec').count(), 0, 'record control is site-only');
  assert.equal(await frame.locator('#try-another').count(), 0, 'random is site-only');
  assert.equal(await frame.locator('html').getAttribute('data-theme'), 'dark');
  assert.equal(await frame.locator('#panel').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(32, 37, 43)');
  assert.match(await frame.locator('#equations').evaluate(el => getComputedStyle(el).fontFamily), /Courier New/);
  assert.match(await frame.locator('#app-toolbar').evaluate(el => getComputedStyle(el).fontFamily), /Georgia/);
  assert.ok((await frame.locator('#equation-host-fonts').textContent())?.includes('TestHost'));
  assert.equal(await frame.locator('.eq-line').count(), 2);
  assert.ok(
    (await frame.locator('.eq-line').first().textContent())?.includes('1.5'),
    'Restores edits for the original tool result',
  );
  assert.equal(await frame.locator('#app-status').textContent(), '');
  assert.ok(
    await frame.locator('#app-reset').isVisible(),
    'Reset appears when restored edits differ from the original',
  );
  assert.ok(
    await frame
      .locator('#gl')
      .evaluate((canvas: HTMLCanvasElement) => canvas.width > 0 && !!canvas.getContext('webgl2')),
  );
  await frame.locator('.eq-slider input[type=range]').evaluate((input: HTMLInputElement) => {
    input.value = '3';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.waitForFunction(() =>
    (window as any).messages.some(
      (m: any) => m.method === 'ui/update-model-context' && m.params.structuredContent.equations[0].includes('3'),
    ),
  );
  assert.ok(await frame.evaluate(() => (window as any).savedWidgetState.privateContent.equations[0].includes('3')));
  // A host may replay the original input after completion. It must neither
  // reset slider edits nor turn off publishing for subsequent edits.
  await frame.evaluate(() => ((window as any).confirmedRow = document.querySelector('.eq-line')));
  await page.evaluate(() => (window as any).sendInput({ equations: ['a = 2', 'y = a sin(x)'] }));
  await page.waitForTimeout(100);
  assert.equal(await frame.locator('#app-status').textContent(), '');
  assert.ok(
    await frame.evaluate(() => (window as any).confirmedRow === document.querySelector('.eq-line')),
    'Replayed input preserves the editor',
  );
  assert.ok((await frame.locator('.eq-line').first().textContent())?.includes('3'), 'Replayed input preserves edits');

  const openBrowser = frame.getByRole('button', { name: '在浏览器中打开' });
  await openBrowser.waitFor({ state: 'visible' });
  const openBox = await openBrowser.boundingBox();
  assert.ok(
    openBox &&
      openBox.y >= 30 &&
      openBox.y <= 50 &&
      openBox.x + openBox.width <= 900 - 24 &&
      openBox.x > 800 &&
      openBox.width <= 36,
    `浏览器打开纯图标按钮应紧凑位于右上角安全区内: ${JSON.stringify(openBox)}`,
  );
  await openBrowser.click();
  await frame.getByText('已复制图表链接。', { exact: true }).waitFor();
  await page.waitForFunction(() => (window as any).messages.some((m: any) => m.method === 'ui/open-link'));
  const openedUrl = await page.evaluate(
    () => (window as any).messages.filter((m: any) => m.method === 'ui/open-link').at(-1).params.url,
  );
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), openedUrl, '剪贴板和浏览器收到同一链接');
  const decodedOpened = await rpc('tools/call', { name: 'decode_graph_url', arguments: { url: openedUrl } });
  assert.ok(
    decodedOpened.structuredContent.equations[0].includes('3'),
    '浏览器打开链接应包含滑块编辑后的最新表达式',
  );
  await page.evaluate(() => ((window as any).rejectOpenLink = true));
  await frame.evaluate(() => {
    const win = window as any;
    win.__origOpen = window.open;
    window.open = () => null;
  });
  await openBrowser.click();
  await frame.locator('#app-fallback').waitFor({ state: 'visible' });
  assert.equal(await frame.locator('#app-fallback').getAttribute('href'), openedUrl);
  await page.evaluate(() => ((window as any).rejectOpenLink = false));
  await frame.evaluate(() => {
    const win = window as any;
    window.open = win.__origOpen;
    navigator.clipboard.writeText = () =>
      Promise.reject(new DOMException('Clipboard policy denied', 'NotAllowedError'));
  });
  const beforeDeniedCopy = await page.evaluate(
    () => (window as any).messages.filter((m: any) => m.method === 'ui/open-link').length,
  );
  await openBrowser.click();
  await frame.getByText('无法复制图表链接，请使用下方链接。').waitFor();
  await page.waitForFunction(
    count => (window as any).messages.filter((m: any) => m.method === 'ui/open-link').length === count + 1,
    beforeDeniedCopy,
  );
  await frame.waitForFunction(() => !(document.getElementById('app-open-browser') as HTMLButtonElement).disabled);
  assert.ok(await frame.locator('#app-fallback').isVisible(), '复制被拒绝后保留备用链接');
  await frame.evaluate(() => (navigator.clipboard.writeText = Clipboard.prototype.writeText));

  const attachGraph = frame.getByRole('button', { name: '附上当前图' });
  await attachGraph.click();
  await frame.getByText('已附上当前图，可以在对话中继续提问。').waitFor();
  const firstSnapshot = await page.evaluate(
    () => (window as any).messages.filter((m: any) => m.method === 'ui/update-model-context').at(-1).params,
  );
  assert.equal(firstSnapshot.content[0].mimeType, 'image/png');
  const png = Buffer.from(firstSnapshot.content[0].data, 'base64');
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const firstState = firstSnapshot.structuredContent.graph_snapshot;
  assert.equal(png.readUInt32BE(16), firstState.width);
  assert.equal(png.readUInt32BE(20), firstState.height);
  assert.ok(Math.max(firstState.width, firstState.height) <= 1280);
  assert.equal(firstState.parameters.a, 3);
  assert.equal(firstState.panels[0].mode, '2d');

  const canvas = await frame.locator('#gl').boundingBox();
  assert.ok(canvas);
  await page.mouse.move(canvas.x + canvas.width * 0.66, canvas.y + canvas.height * 0.66);
  await page.mouse.wheel(0, -180);
  await attachGraph.click();
  await frame.getByText('已附上当前图，可以在对话中继续提问。').waitFor();
  const zoomedSnapshot = await page.evaluate(
    () => (window as any).messages.filter((m: any) => m.method === 'ui/update-model-context').at(-1).params,
  );
  const zoomedState = zoomedSnapshot.structuredContent.graph_snapshot;
  assert.notDeepEqual(zoomedState.panels[0].x_range, firstState.panels[0].x_range, '截图记录手势后的实际视角');
  assert.notEqual(zoomedSnapshot.content[0].data, firstSnapshot.content[0].data, '缩放改变实际截图');

  const saveGraph = frame.getByRole('button', { name: '保存图片' });
  await page.setViewportSize({ width: 1440, height: 700 });
  await frame.waitForFunction(() => document.querySelector<HTMLCanvasElement>('#gl')!.width > 1280);
  const originalSize = await frame.locator('#gl').evaluate((canvas: HTMLCanvasElement) => ({
    width: canvas.width,
    height: canvas.height,
  }));
  const downloadReady = page.waitForEvent('download');
  await saveGraph.click();
  const download = await downloadReady;
  assert.equal(download.suggestedFilename(), 'bytemath-graph.png');
  const downloadPath = await download.path();
  assert.ok(downloadPath);
  const savedPng = await readFile(downloadPath);
  const exported = await page.evaluate(
    () => (window as any).messages.find((m: any) => m.method === 'ui/download-file').params.contents[0].resource,
  );
  assert.equal(exported.mimeType, 'image/png');
  assert.deepEqual(savedPng, Buffer.from(exported.blob, 'base64'));
  assert.equal(savedPng.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(savedPng.readUInt32BE(16), originalSize.width, '下载保留画布原始宽度');
  assert.equal(savedPng.readUInt32BE(20), originalSize.height, '下载保留画布原始高度');
  await frame.getByText('PNG 已交给宿主下载。').waitFor();
  await page.evaluate(() => ((window as any).rejectDownload = true));
  await saveGraph.click();
  await frame.getByText('图片未保存。').waitFor();
  assert.ok(await saveGraph.isEnabled(), '下载未完成后仍可重试');
  await page.setViewportSize({ width: 900, height: 700 });

  await frame.locator('.eq-slider input[type=range]').evaluate((input: HTMLInputElement) => {
    input.value = '4';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.waitForFunction(() =>
    (window as any).messages.some(
      (m: any) => m.method === 'ui/update-model-context' && m.params.structuredContent.equations[0].includes('4'),
    ),
  );
  const afterEdit = await page.evaluate(
    () => (window as any).messages.filter((m: any) => m.method === 'ui/update-model-context').at(-1).params,
  );
  assert.equal(afterEdit.content[0].data, zoomedSnapshot.content[0].data);
  assert.deepEqual(afterEdit.structuredContent.graph_snapshot, zoomedState, '编辑保留原截图及其状态');
  await page.evaluate(() => (window as any).sendContext({ 'openai/modelContext': null }));
  await frame.waitForTimeout(50);
  await frame.locator('#app-reset').click();
  await frame.waitForFunction(() => document.querySelector('.eq-line')?.textContent?.includes('a = 2'));
  assert.ok(
    (await frame.locator('.eq-line').first().textContent())?.includes('a = 2'),
    'Reset restores the original tool-result equations',
  );
  assert.ok(await frame.locator('#app-reset').isHidden(), 'Reset hides once the graph matches the original');
  await page.waitForFunction(() =>
    (window as any).messages.some(
      (m: any) => m.method === 'ui/update-model-context' && m.params.structuredContent.equations[0].includes('a = 2'),
    ),
  );
  const afterRemoval = await page.evaluate(
    () => (window as any).messages.filter((m: any) => m.method === 'ui/update-model-context').at(-1).params,
  );
  assert.equal(afterRemoval.content, undefined, '宿主移除附件后，编辑不会重新附上旧图');
  assert.ok(await frame.locator('#app-open').isHidden(), 'The share link is not shown in chat');
  await frame.locator('#app-expand').click();
  await frame.waitForFunction(() => document.getElementById('app-expand')?.getAttribute('aria-label') === 'Collapse');
  assert.equal(await frame.locator('#app-expand').getAttribute('aria-label'), 'Collapse');
  await page.evaluate(() => (window as any).sendContext({ availableDisplayModes: ['fullscreen'] }));
  await frame.locator('#app-expand').waitFor({ state: 'hidden' });
  const beforeRequests = await page.evaluate(
    () => (window as any).messages.filter((m: any) => m.method === 'ui/request-display-mode').length,
  );
  await frame.locator('#app-expand').dispatchEvent('click');
  await frame.locator('body').press('Escape');
  assert.equal(
    await page.evaluate(
      () => (window as any).messages.filter((m: any) => m.method === 'ui/request-display-mode').length,
    ),
    beforeRequests,
  );
  await page.evaluate(() => (window as any).sendContext({ availableDisplayModes: ['inline'] }));
  await frame.locator('#app-expand').waitFor({ state: 'visible' });
  await frame.locator('body').press('Escape');
  await frame.waitForFunction(() => document.getElementById('app-expand')?.getAttribute('aria-label') === 'Expand');
  assert.ok(await frame.locator('#app-expand').isHidden(), 'Cannot expand when only inline is allowed');
  await page.evaluate(() => {
    (window as any).forcedMode = 'inline';
    (window as any).sendContext({
      availableDisplayModes: ['inline', 'fullscreen'],
      styles: { variables: { '--color-text-primary': '#ddeeff' } },
    });
  });
  await frame.locator('#app-expand').click();
  await frame.waitForFunction(() => !(document.getElementById('app-expand') as HTMLButtonElement).disabled);
  assert.equal(
    await frame.locator('#app-expand').getAttribute('aria-label'),
    'Expand',
    'Use the host-returned mode if fullscreen is declined',
  );
  assert.equal(
    await frame.locator('#panel').evaluate(el => getComputedStyle(el).backgroundColor),
    'rgb(32, 37, 43)',
    'Partial style updates preserve existing variables',
  );
  assert.equal(await frame.locator('#equations').evaluate(el => getComputedStyle(el).color), 'rgb(221, 238, 255)');
  await page.evaluate(() => (window as any).sendContext({ theme: 'light' }));
  await frame.waitForFunction(() => document.documentElement.dataset.theme === 'light');

  await frame.evaluate(() => ((window as any).beforeCancelledPreview = document.querySelector('.eq-line')));
  await page.evaluate(() => {
    (window as any).sendInput({ equations: ['y=999'] }, true);
    document
      .querySelector('iframe')!
      .contentWindow!.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-cancelled', params: {} }, '*');
  });
  await frame.waitForFunction(() => document.getElementById('app-status')?.textContent === 'Graph request cancelled.');
  await page.waitForTimeout(100);
  assert.ok(
    await frame.evaluate(() => (window as any).beforeCancelledPreview === document.querySelector('.eq-line')),
    'Cancellation discards queued partial input',
  );
  await page.evaluate(() => (window as any).sendInput({ equations: ['y=998'] }));
  await frame.waitForFunction(() => document.getElementById('app-status')?.textContent === '');
  await page.evaluate(() => (window as any).sendResult({ isError: true, content: [] }));
  await frame.waitForFunction(
    () => document.getElementById('app-status')?.textContent === 'Could not load this graph. Ask to try again.',
  );
  assert.equal(await frame.locator('.eq-line').count(), 0, 'Error results clear the previewed rows');
  assert.ok(await frame.locator('#app-reset').isHidden(), 'Reset hides when the graph is cleared');

  const sphere = await rpc('tools/call', { name: 'show_graph', arguments: { equations: ['x^2+y^2+z^2=9'] } });
  await page.evaluate(value => (window as any).sendResult(value), sphere);
  await frame.waitForFunction(() => document.querySelectorAll('.eq-line').length === 1);
  await attachGraph.click();
  await frame.getByText('已附上当前图，可以在对话中继续提问。').waitFor();
  const sphereState = await page.evaluate(
    () =>
      (window as any).messages.filter((m: any) => m.method === 'ui/update-model-context').at(-1).params
        .structuredContent.graph_snapshot,
  );
  assert.equal(sphereState.panels[0].mode, '3d');
  assert.equal(sphereState.panels[0].camera.target.length, 3);
  assert.ok(await frame.locator('#app-reset').isHidden(), 'Reset stays hidden when the graph matches the original');

  const saddle = await rpc('tools/call', { name: 'show_graph', arguments: { equations: ['z = x^2 - y^2'] } });
  await page.evaluate(value => (window as any).sendResult(value), saddle);
  await frame.locator('.eq-line').filter({ hasText: 'z = x^2 - y^2' }).waitFor();
  assert.equal(await frame.getByRole('button', { name: '三维坐标' }).count(), 0);
  await frame.evaluate(() => ((window as any).axisDepthPasses = new Set()));
  await page.evaluate(() => (window as any).sendContext({ theme: 'dark' }));
  await frame.waitForFunction(
    () =>
      document.documentElement.dataset.theme === 'dark' &&
      (window as any).axisDepthPasses.has(WebGL2RenderingContext.LEQUAL) &&
      (window as any).axisDepthPasses.has(WebGL2RenderingContext.GREATER),
  );
  await frame.evaluate(() => delete (window as any).axisDepthPasses);
  await page.locator('iframe').screenshot({ path: '/tmp/bytemath-3d-muted-default.png' });

  const snapshot = async () => {
    await attachGraph.click();
    await frame.getByText('已附上当前图，可以在对话中继续提问。').waitFor();
    return page.evaluate(
      () =>
        (window as any).messages
          .filter((m: any) => m.method === 'ui/update-model-context' && m.params.structuredContent.graph_snapshot)
          .at(-1).params.structuredContent.graph_snapshot,
    );
  };
  const wide3D = await snapshot();
  assert.deepEqual(wide3D.panels[0].coordinate_bounds, { lo: [-3, -3, -3], hi: [3, 3, 3] });
  const pointer = { x: canvas.x + canvas.width * 0.6, y: canvas.y + canvas.height * 0.48 };
  await page.mouse.move(pointer.x, pointer.y);
  for (let i = 0; i < 8; i++) await page.mouse.wheel(0, -60);
  const zoomed3D = await snapshot();
  assert.ok(zoomed3D.panels[0].camera.radius < wide3D.panels[0].camera.radius);
  assert.deepEqual(zoomed3D.panels[0].coordinate_bounds, wide3D.panels[0].coordinate_bounds);
  await page.locator('iframe').screenshot({ path: '/tmp/bytemath-3d-muted-zoom.png' });

  await page.mouse.move(pointer.x, pointer.y);
  for (let i = 0; i < 8; i++) await page.mouse.wheel(0, 60);
  await page.mouse.down();
  await page.mouse.move(pointer.x - 127, pointer.y - 66, { steps: 8 });
  await page.mouse.up();
  const rotated3D = await snapshot();
  assert.ok(Math.abs(rotated3D.panels[0].camera.theta) < 0.1);
  assert.deepEqual(rotated3D.panels[0].coordinate_bounds, wide3D.panels[0].coordinate_bounds);
  assert.ok(
    await frame.locator('#app-reset').isVisible(),
    '仅旋转三维视角且无 camera 行时，Reset 按钮也会显示',
  );
  await frame.locator('#app-reset').click();
  await frame.locator('#app-reset').waitFor({ state: 'hidden' });
  const reset3D = await snapshot();
  assert.ok(
    Math.abs(reset3D.panels[0].camera.theta - wide3D.panels[0].camera.theta) < 0.05 &&
      Math.abs(reset3D.panels[0].camera.radius - wide3D.panels[0].camera.radius) < 0.1,
    '点击 Reset 应还原默认三维视角',
  );

  const axesRow = 'axes3d(x = -3..2, x_axis = -4..4, z_step = 0.5, plane = off, grid = on)';
  const custom = await rpc('tools/call', {
    name: 'show_graph',
    arguments: { equations: ['z = x^2 - y^2', axesRow] },
  });
  assert.equal(custom.structuredContent.valid, true);
  await page.evaluate(value => (window as any).sendResult(value), custom);
  await frame.locator('.eq-line').filter({ hasText: axesRow }).waitFor();
  const configured = await snapshot();
  assert.deepEqual(configured.panels[0].coordinate_bounds, { lo: [-3, -3, -3], hi: [2, 3, 3] });
  assert.deepEqual(configured.panels[0].camera.target, [-0.5, 0, 0]);
  assert.equal(configured.equations[1], axesRow);
  await page.setViewportSize({ width: 390, height: 700 });
  assert.equal(await frame.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await page.evaluate(() => (window as any).sendContext({ theme: 'light' }));
  await page.setViewportSize({ width: 900, height: 700 });
  // Worker-backed coordinate curve: proves blob worker creation works from
  // the foreign sandbox origin, not only ordinary 2D/3D shader rendering.
  const workerCreated = page.waitForEvent('worker');
  const curve = await rpc('tools/call', { name: 'show_graph', arguments: { equations: ['(x,y)=(u,sin(u))'] } });
  await page.evaluate(value => (window as any).sendResult(value), curve);
  await workerCreated;
  await frame.waitForFunction(() => (window as any).traceResults.some((r: any) => r.result.pts.length > 0));
  await frame.waitForFunction(() => document.querySelector('.eq-line')?.textContent?.includes('sin(u)'));
  await page.setViewportSize({ width: 390, height: 700 });
  await page.screenshot({ path: '/tmp/equation-mcp-app.png' });
  assert.equal(await frame.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  const animated = await rpc('tools/call', { name: 'show_graph', arguments: { equations: ['a=2', 'y=a sin(x+t)'] } });
  await page.evaluate(() => (window as any).sendInput({ equations: ['a=2', 'y=a sin(x+t)'] }));
  await frame.waitForFunction(() => document.getElementById('app-status')?.textContent === '');
  await frame.locator('.eq-slider input[type=range]').evaluate((input: HTMLInputElement) => {
    input.value = '7';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.evaluate(value => (window as any).sendResult(value), animated);
  await frame.waitForFunction(() => document.getElementById('app-status')?.textContent === '');
  assert.ok(
    (await frame.locator('.eq-line').first().textContent())?.includes('7'),
    'Result preserves edits made during validation',
  );
  await page.evaluate(() => (document.querySelector('iframe')!.style.marginTop = '2000px'));
  await page.waitForTimeout(300); // Allow the cross-frame intersection notification to settle.
  const pausedFrames = await frame.evaluate(() => (window as any).renderFrames);
  await page.waitForTimeout(350);
  assert.equal(
    await frame.evaluate(() => (window as any).renderFrames),
    pausedFrames,
    'Offscreen widgets stop rendering, including the timer fallback',
  );
  await page.evaluate(() => (document.querySelector('iframe')!.style.marginTop = '0'));
  await frame.waitForFunction(count => (window as any).renderFrames > count, pausedFrames);
  await page.evaluate(() => (document.querySelector('iframe')!.style.marginTop = '2000px'));
  await page.waitForTimeout(300);
  const beforeViewport = await frame.evaluate(() => (window as any).renderFrames);
  const viewportRows = ['a=2', 'y=a sin(x+t)', 'view(x = 100..120, y = 200..220)'];
  const viewportResult = await rpc('tools/call', { name: 'show_graph', arguments: { equations: viewportRows } });
  assert.equal(viewportResult.structuredContent.valid, true);
  await page.evaluate(value => (window as any).sendResult(value), viewportResult);
  await frame.waitForFunction(() => document.querySelectorAll('.eq-line').length === 3);
  assert.equal(
    await frame.evaluate(() => (window as any).renderFrames),
    beforeViewport,
    'Incoming viewport remains unapplied while offscreen',
  );
  await frame.locator('.eq-slider input[type=range]').evaluate((input: HTMLInputElement) => {
    input.value = '9';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.evaluate(() =>
    document
      .querySelector('iframe')!
      .contentWindow!.postMessage(
        { jsonrpc: '2.0', id: 'teardown-test', method: 'ui/resource-teardown', params: {} },
        '*',
      ),
  );
  await page.waitForFunction(() => (window as any).messages.some((m: any) => m.id === 'teardown-test' && m.result));
  assert.ok(
    await frame.evaluate(() => (window as any).savedWidgetState.privateContent.equations[0].includes('9')),
    'Teardown saves the last edit',
  );
  assert.equal(
    await frame.evaluate(() => (window as any).savedWidgetState.privateContent.equations[2]),
    viewportRows[2],
    'Teardown preserves an unapplied viewport in widget state',
  );
  const publishedRows = await page.evaluate(
    () =>
      (window as any).messages.filter((m: any) => m.method === 'ui/update-model-context').at(-1).params
        .structuredContent.equations,
  );
  assert.equal(publishedRows[2], viewportRows[2], 'Teardown preserves an unapplied viewport in model context');
  assert.ok(await frame.evaluate(() => (window as any).workersTerminated >= 1), 'Teardown terminates the curve worker');
  const disposedFrames = await frame.evaluate(() => (window as any).renderFrames);
  await page.evaluate(value => (window as any).sendResult(value), sphere);
  await page.evaluate(() => {
    (window as any).sendInput({ equations: ['y=x'] }, true);
    (window as any).sendInput({ equations: ['y=x'] });
  });
  await page.setViewportSize({ width: 500, height: 700 });
  await page.waitForTimeout(350);
  assert.equal(
    await frame.evaluate(() => (window as any).renderFrames),
    disposedFrames,
    'No rendering restarts after teardown',
  );
  assert.equal(await frame.locator('.eq-line').count(), 3, 'Late tool results are ignored');
  assert.deepEqual(errors, []);
  if (inline) {
    assert.deepEqual(assetRequests, [], '开发版从 MCP 资源直接加载界面');
    const graph = await rpc('tools/call', { name: 'show_graph', arguments: { equations: ['y = x^2'] } });
    await page.evaluate(
      ({ html, graph }) => {
        const state = window as any;
        const frame = document.querySelector('iframe')!;
        state.messages = [];
        window.addEventListener(
          'message',
          event => {
            if (event.source === frame.contentWindow && event.data?.method === 'ui/notifications/initialized')
              state.sendResult(graph);
          },
          { once: false },
        );
        frame.srcdoc = html.replace(
          '<head>',
          `<head><script>
        const getContext = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (kind, ...options) {
          return kind === 'webgl2' ? null : getContext.call(this, kind, ...options);
        };
      </script>`,
        );
      },
      { html: resource.text, graph },
    );
    await frame.waitForFunction(() => document.querySelector('#app-status')?.textContent === '图表编辑器加载失败。');
    assert.ok(
      await page.evaluate(() => (window as any).messages.some((m: any) => m.method === 'ui/notifications/initialized')),
      'WebGL 不可用时宿主仍收到就绪通知',
    );
    assert.equal(await frame.locator('#app-fallback').isVisible(), true);
    await frame.waitForFunction(
      shareUrl => document.querySelector<HTMLAnchorElement>('#app-fallback')?.href === shareUrl,
      graph.structuredContent.share_url,
    );
  }
  console.log(
    `PASS: ${inline ? '开发版自包含资源与 WebGL 故障回退' : '生产版资源'}；握手、绘图、编辑、样式、同步和卸载`,
  );
} finally {
  await browser.close();
}
