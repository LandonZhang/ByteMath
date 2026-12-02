import { fileURLToPath } from 'node:url';
import { join, sep } from 'node:path';
import { cloudflare } from '@cloudflare/vite-plugin';
import { build, defineConfig, type Plugin } from 'vite';
import { startGraphPreview } from './scripts/graph-preview.ts';
import { CATALOG_FILES } from './worker/catalog.ts';

/**
 * Hosts keep the MCP App page they were served: ChatGPT stores a copy with
 * each conversation. A copy that names this build's hashed bundles runs this
 * build forever, or nothing once a deploy removes them. So the built page
 * names two stable files instead, /mcp-app/app.js and /mcp-app/app.css, which
 * import the hashed entries. They are revalidated on every load (_headers),
 * so any copy a host kept runs the current build.
 */
function mcpAppLoader(): Plugin {
  return {
    name: 'mcp-app-loader',
    apply: 'build',
    enforce: 'post',
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        const page = bundle['mcp-app/index.html'];
        if (page?.type !== 'asset') return;
        const scripts: string[] = [];
        const styles: string[] = [];
        const html = String(page.source)
          .replace(/\n\s*<script type="module" crossorigin src="\/(assets\/[^"]+\.js)"><\/script>/g, (_, src) => {
            scripts.push(src);
            return '';
          })
          .replace(/\n\s*<link rel="stylesheet" crossorigin href="\/(assets\/[^"]+\.css)">/g, (_, href) => {
            styles.push(href);
            return '';
          })
          .replace(/\n\s*<link rel="modulepreload" crossorigin href="\/assets\/[^"]+\.js">/g, '');
        if (!scripts.length || html.includes('/assets/')) this.error('mcp-app/index.html: unexpected asset tags');
        // Relative to /mcp-app/, so they resolve against our origin from
        // inside the host's frame.
        const js = scripts.map(src => `import '../${src}';\n`).join('');
        const css = styles.map(href => `@import url('../${href}');\n`).join('');
        this.emitFile({ type: 'asset', fileName: 'mcp-app/app.js', source: js });
        this.emitFile({ type: 'asset', fileName: 'mcp-app/app.css', source: css });
        page.source = html.replace(
          '</head>',
          '  <script type="module" crossorigin src="/mcp-app/app.js"></script>\n' +
            '  <link rel="stylesheet" crossorigin href="/mcp-app/app.css">\n</head>',
        );
      },
    },
  };
}

/** 开发服务器按需生成内嵌页面，让宿主通过 MCP 一次取回脚本和样式。 */
function inlineMcpAppInDev() {
  const root = fileURLToPath(new URL('./web', import.meta.url));
  let page: Promise<string> | undefined;
  const loadPage = () => {
    if (page) return page;
    const pending = buildInlineMcpApp(root).catch(error => {
      if (page === pending) page = undefined;
      throw error;
    });
    page = pending;
    return pending;
  };
  const plugin: Plugin = {
    name: 'inline-mcp-app-in-dev',
    apply: 'serve',
    configureServer(server) {
      const lib = join(root, '../lib');
      server.watcher.add(lib);
      server.watcher.on('all', (_, file) => {
        // 忽略开发运行时写入的状态文件，只在源码或入口改变后重新生成。
        if (/\.(?:ts|js|css|html)$/.test(file) && (file.startsWith(root + sep) || file.startsWith(lib + sep)))
          page = undefined;
      });
    },
    transformIndexHtml: {
      order: 'post',
      handler(html, { path, filename, server }) {
        if (!server) return html;
        const expected = join(root, 'mcp-app/index.html');
        // Cloudflare 的 ASSETS 传入绝对路径，Vite 的网页入口传入浏览器路径。
        if (path !== expected && filename !== expected) return html;
        return loadPage();
      },
    },
  };
  return { plugin, loadPage };
}

async function buildInlineMcpApp(root: string): Promise<string> {
  const result = await build({
    configFile: false,
    root,
    mode: 'development',
    publicDir: false,
    logLevel: 'error',
    define: { 'import.meta.env.INLINE_MCP_APP': 'true' },
    build: {
      write: false,
      modulePreload: false,
      assetsInlineLimit: () => true,
      rolldownOptions: {
        input: join(root, 'mcp-app/index.html'),
        output: { codeSplitting: false },
      },
    },
  });
  if (!('output' in result)) throw new Error('未生成内嵌图表资源');
  const index = result.output.find(item => item.type === 'asset' && item.fileName === 'mcp-app/index.html');
  if (!index || index.type !== 'asset') throw new Error('缺少内嵌图表 HTML');
  function asset(path: string) {
    const entry = result.output.find(item => item.fileName === path);
    if (!entry) throw new Error(`缺少内嵌图表资源 ${path}`);
    if (entry.type === 'asset') return String(entry.source);
    if ([...entry.imports, ...entry.dynamicImports].some(dependency => dependency !== entry.fileName))
      throw new Error(`内嵌图表仍有外部模块 ${path}`);
    return entry.code;
  }
  return String(index.source)
    .replace('data-mcp-app', 'data-mcp-app data-mcp-inline')
    .replace(
      /<script type="module" crossorigin src="\/([^"]+)"><\/script>/g,
      (_, path) => `<script type="module">${asset(path).replace(/<\/script/gi, '<\\/script')}</script>`,
    )
    .replace(
      /<link rel="stylesheet" crossorigin href="\/([^"]+)">/g,
      (_, path) => `<style>${asset(path).replace(/<\/style/gi, '<\\/style')}</style>`,
    );
}

/**
 * The AI Catalog as static files under /.well-known (worker/catalog.ts), so
 * the asset server answers for them and the Worker never runs there. Served
 * by the dev server too, which has no build output to read them from.
 */
function aiCatalog(): Plugin {
  return {
    name: 'ai-catalog',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const body = CATALOG_FILES[(req.url ?? '').split('?')[0].slice(1)];
        if (body === undefined) return next();
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.end(body);
      });
    },
    generateBundle() {
      if (this.environment.name !== 'client') return;
      for (const [fileName, source] of Object.entries(CATALOG_FILES)) {
        this.emitFile({ type: 'asset', fileName, source });
      }
    },
  };
}

const baseConfig = defineConfig({
  root: 'web',
  html: {
    additionalAssetSources: {
      // Hash classic scripts as assets, preserving parser-blocking execution.
      // Vite still warns that these cannot be bundled as modules; asset emission
      // is intentional, and ?no-inline keeps the result compatible with CSP.
      script: {
        srcAttributes: ['src'],
        filter: ({ attributes }) => attributes.type !== 'module',
      },
    },
  },
  server: process.env.PORT ? { port: Number(process.env.PORT), strictPort: true } : undefined,
  build: {
    outDir: '../dist-web',
    emptyOutDir: true,
    // The CSP's font-src 'self' refuses data: URIs, so small font subsets
    // must ship as files rather than be inlined into the CSS.
    assetsInlineLimit: file => (/\.(woff2?|ttf|otf)$/.test(file) ? false : undefined),
  },
  environments: {
    client: {
      build: {
        rollupOptions: {
          input: {
            main: fileURLToPath(new URL('web/index.html', import.meta.url)),
            mcpApp: fileURLToPath(new URL('web/mcp-app/index.html', import.meta.url)),
            about: fileURLToPath(new URL('web/about/index.html', import.meta.url)),
            privacy: fileURLToPath(new URL('web/privacy/index.html', import.meta.url)),
            terms: fileURLToPath(new URL('web/terms/index.html', import.meta.url)),
            notFound: fileURLToPath(new URL('web/404.html', import.meta.url)),
          },
        },
      },
    },
  },
});

export default defineConfig(async ({ command, isPreview }) => {
  const inline = inlineMcpAppInDev();
  const preview = command === 'serve' && !isPreview ? await startGraphPreview(inline.loadPage) : undefined;
  const stopPreview: Plugin | undefined = preview && {
    name: 'close-graph-preview',
    configureServer(server) {
      server.httpServer?.once('close', preview.close);
    },
  };
  return {
    ...baseConfig,
    plugins: [
      mcpAppLoader(),
      inline.plugin,
      aiCatalog(),
      stopPreview,
      cloudflare({
        configPath: '../wrangler.jsonc',
        config: config => {
          if (preview) {
            config.vars = {
              ...config.vars,
              GRAPH_PREVIEW_ENDPOINT: preview.endpoint,
              GRAPH_PREVIEW_TOKEN: preview.token,
            };
          }
        },
      }),
    ],
  };
});
