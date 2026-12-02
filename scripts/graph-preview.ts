import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright';

interface PreviewImage {
  data: string;
  state: Record<string, unknown>;
}

async function renderPreview(html: string, equations: string[]): Promise<PreviewImage> {
  const channel =
    process.env.PLAYWRIGHT_CHROMIUM_CHANNEL ?? (existsSync(chromium.executablePath()) ? undefined : 'chrome');
  const browser = await chromium.launch({ channel, args: ['--enable-unsafe-swiftshader'], timeout: 10_000 });
  try {
    const viewport = { width: 800, height: 560 };
    const page = await browser.newPage({ viewport });
    page.setDefaultTimeout(8_000);
    // 预览只运行随 MCP 资源打包的内容，浏览器不访问网络。
    const hostUrl = 'https://preview.invalid/';
    await page.route('**/*', route =>
      route.request().url() === hostUrl
        ? route.fulfill({
            contentType: 'text/html',
            body: '<iframe sandbox="allow-scripts" style="position:fixed;inset:0;width:100%;height:100%;border:0"></iframe>',
          })
        : route.abort(),
    );
    await page.goto(hostUrl);
    await page.evaluate(
      ({ html, equations, height }) => {
        const frame = document.querySelector('iframe')!;
        const state = window as Window & { graphPreview?: PreviewImage };
        const post = (message: object) => frame.contentWindow!.postMessage({ jsonrpc: '2.0', ...message }, '*');

        // 与真实宿主一样，完成握手后再把图表结果交给界面。
        window.addEventListener('message', ({ source, data }) => {
          if (source !== frame.contentWindow || data?.jsonrpc !== '2.0') return;
          if (data.method === 'ui/initialize') {
            post({
              id: data.id,
              result: {
                protocolVersion: data.params.protocolVersion,
                hostInfo: { name: 'ByteMath graph preview', version: '1' },
                hostCapabilities: { updateModelContext: { image: {}, structuredContent: {} } },
                hostContext: { theme: 'light', displayMode: 'inline', containerDimensions: { height } },
              },
            });
          } else if (data.method === 'ui/notifications/initialized') {
            post({
              method: 'ui/notifications/tool-result',
              params: { content: [], structuredContent: { valid: true, rows: equations.map(text => ({ text })) } },
            });
          } else if (data.method === 'ui/update-model-context') {
            const image = data.params.content?.find((item: { type: string }) => item.type === 'image');
            const snapshot = data.params.structuredContent?.graph_snapshot;
            if (image?.mimeType === 'image/png' && typeof image.data === 'string' && snapshot)
              state.graphPreview = { data: image.data, state: snapshot };
            post({ id: data.id, result: {} });
          }
        });
        frame.srcdoc = html.replace('__EQUATION_ORIGIN__', 'https://preview.invalid');
      },
      { html, equations, height: viewport.height },
    );
    const frame = page.frameLocator('iframe');
    const attach = frame.locator('#app-attach-graph');
    // 复用内嵌界面的截图按钮，取回同一帧的像素和状态。
    await attach.click();
    const snapshot = await page.waitForFunction(
      () => (window as Window & { graphPreview?: PreviewImage }).graphPreview,
    );
    return await snapshot.jsonValue();
  } finally {
    await browser.close();
  }
}

export async function startGraphPreview(loadPage: () => Promise<string>) {
  const token = randomUUID();
  let active = 0;
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/' || request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(404).end();
      return;
    }
    if (active >= 2) {
      response.writeHead(503).end('Graph preview is busy. Try again.');
      return;
    }
    active++;
    try {
      request.setEncoding('utf8');
      let body = '';
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 65_536) {
          response.writeHead(413).end('Graph preview input is too large.');
          return;
        }
      }
      const equations: unknown = JSON.parse(body);
      if (!Array.isArray(equations) || !equations.length || !equations.every(row => typeof row === 'string')) {
        response.writeHead(400).end('Graph preview needs equation rows.');
        return;
      }
      const preview = await renderPreview(await loadPage(), equations);
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify(preview));
    } catch (error) {
      console.error('后台图表预览失败', error);
      response
        .writeHead(502)
        .end('Could not render the graph preview. Check the local Chromium installation and Vite logs.');
    } finally {
      active--;
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.unref();
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    token,
    close: () => server.close(),
  };
}
