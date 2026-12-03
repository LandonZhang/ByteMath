import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostContext,
} from '@modelcontextprotocol/ext-apps';
import { encodePayload } from '../lib/link.ts';
import type { Box3D } from '../lib/coordinates3d.ts';
import type { Camera3D } from './render3d.ts';
import { setHostTheme } from './theme.ts';

interface GraphSnapshotState {
  equations: string[];
  parameters: Record<string, number>;
  time_seconds: number;
  width: number;
  height: number;
  panels: Array<
    { rect: { x: number; y: number; w: number; h: number } } & (
      | { mode: '2d'; x_range: number[]; y_range: number[] }
      | { mode: '3d'; camera: Camera3D; coordinate_bounds: Box3D }
    )
  >;
}

interface GraphAttachment {
  state: GraphSnapshotState;
  image: { type: 'image'; mimeType: 'image/png'; data: string };
}

export interface GraphEditor {
  getRows(): string[];
  captureSnapshot(maxEdge?: number): { state: GraphSnapshotState; png: Promise<Blob> };
  setRows(rows: string[]): void;
  onChange(callback: (rows: string[]) => void): void;
  onEdit(callback: () => void): void;
  onViewportMove?(callback: () => void): void;
  setVisible(visible: boolean): void;
  flush(): void;
  dispose(): void;
}

interface WidgetState {
  privateContent?: { source?: string; equations?: unknown };
}

// Corner brackets at top-right and bottom-left, opening out (expand) or in (collapse).
const icon = (d: string) =>
  `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
const EXPAND_ICON = icon('M9.5 3H13v3.5M6.5 13H3V9.5');
const COLLAPSE_ICON = icon('M13 6.5H9.5V3M3 9.5h3.5V13');

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(row => typeof row === 'string');

async function copyGraphLink(url: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(url);
    return true;
  } catch {
    return false;
  }
}

function imageContent(png: Blob): Promise<GraphAttachment['image']> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== 'string' || !result.startsWith('data:image/png;base64,')) reject(new Error('无法读取 PNG'));
      else resolve({ type: 'image', mimeType: 'image/png', data: result.slice('data:image/png;base64,'.length) });
    };
    reader.readAsDataURL(png);
  });
}

// SDK validation can materialize omitted optional keys as undefined. They
// are not resets: host-context notifications contain only changed fields.
function mergeDefined<T extends object>(previous: T | undefined, update: T | undefined): T | undefined {
  if (!update) return previous;
  return Object.assign(
    {},
    previous,
    Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined)),
  ) as T;
}

export async function connectGraphApp(loadEditor: () => Promise<GraphEditor>) {
  let editor: GraphEditor;
  let pendingEditorEvents: Array<() => void> | undefined = [];
  let editorFailed = false;
  const app = new App(
    { name: 'equation.io', version: '1.0.0' },
    { availableDisplayModes: ['inline', 'fullscreen'] },
    { autoResize: false },
  );
  const status = document.getElementById('app-status')!;
  const fallback = document.getElementById('app-fallback') as HTMLAnchorElement | null;
  const open = document.getElementById('app-open') as HTMLAnchorElement;
  const openBrowser = document.getElementById('app-open-browser') as HTMLButtonElement | null;
  const expand = document.getElementById('app-expand') as HTMLButtonElement;
  const reset = document.getElementById('app-reset') as HTMLButtonElement;
  // 宿主可能继续使用包含旧版工具栏的页面。
  const attach = document.getElementById('app-attach-graph') as HTMLButtonElement | null;
  const save = document.getElementById('app-save-graph') as HTMLButtonElement | null;
  // The page markup says "Expand" in text; swap in the icon before any host context.
  const labelExpand = (label: 'Expand' | 'Collapse') => {
    if (expand.getAttribute('aria-label') === label) return;
    expand.setAttribute('aria-label', label);
    expand.title = label;
    expand.innerHTML = label === 'Collapse' ? COLLAPSE_ICON : EXPAND_ICON;
  };
  labelExpand('Expand');
  const configuredOrigin = document.querySelector<HTMLMetaElement>('meta[name="equation-origin"]')!.content;
  const origin = configuredOrigin === '__EQUATION_ORIGIN__' ? location.origin : new URL(configuredOrigin).origin;
  if (fallback) fallback.href = origin;
  // Optional ChatGPT persistence; all communication uses the standard bridge.
  const openai = (
    window as Window & {
      openai?: {
        widgetState?: WidgetState;
        setWidgetState?: (state: WidgetState) => void;
      };
    }
  ).openai;
  const restored = openai?.widgetState?.privateContent;
  let source = '';
  let connected = false;
  let hasResult = false;
  let inputSource: string | undefined;
  let previewSource: string | undefined;
  let previewTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingPreview: string[] | undefined;
  let context: McpUiHostContext = {};
  let closing = false;
  let changingMode = false;
  let attaching = false;
  let saving = false;
  let opening = false;
  let viewportDirty = false;
  let attached: GraphAttachment | undefined;
  let attachmentRevision = 0;
  let contextWrites = Promise.resolve();
  let teardown: Promise<{}> | undefined;
  const events = new AbortController();
  let intersecting = true;
  const visibility = () => editor?.setVisible(intersecting && !document.hidden);
  const observer = new IntersectionObserver(entries => {
    intersecting = entries.some(entry => entry.isIntersecting);
    visibility();
  });
  document.addEventListener('visibilitychange', visibility, { signal: events.signal });
  const fonts = document.createElement('style');
  fonts.id = 'equation-host-fonts';
  document.head.append(fonts);

  function link(rows: string[]) {
    open.href = `${origin}/g/${encodePayload(rows)}`;
    if (fallback) fallback.href = open.href;
  }

  function originalRows(): string[] | undefined {
    if (!hasResult || !source) return;
    try {
      const rows = JSON.parse(source);
      return strings(rows) ? rows : undefined;
    } catch {
      return;
    }
  }

  function syncReset() {
    const original = originalRows();
    reset.hidden = !original || (!viewportDirty && JSON.stringify(editor.getRows()) === source);
    if (openBrowser) {
      openBrowser.hidden = !hasResult;
      openBrowser.disabled = opening;
    }
    if (attach) {
      attach.hidden = !hasResult;
      attach.disabled = attaching;
    }
    if (save) {
      save.hidden = !hasResult;
      save.disabled = saving;
    }
  }

  function resetGraph() {
    const rows = originalRows();
    if (closing || !rows) return;
    // Always rebuild so pan, zoom, and the animation clock return with the rows.
    viewportDirty = false;
    editor.setRows(rows);
    link(rows);
    syncReset();
    void publish(rows);
  }

  async function publish(rows: string[]) {
    link(rows);
    if (!connected || !hasResult) return;
    const publishedSource = source;
    try {
      openai?.setWidgetState?.({ privateContent: { source, equations: rows } });
    } catch {
      /* Persistence may be unavailable; the live graph still works. */
    }
    try {
      await syncModelContext(rows, open.href);
      if (!closing && hasResult && source === publishedSource) status.textContent = '';
    } catch {
      if (!closing && hasResult && source === publishedSource) status.textContent = 'Edits could not sync';
    }
  }

  function syncModelContext(rows: string[], shareUrl: string, attachment?: GraphAttachment) {
    const writeSource = source;
    // 宿主每次用新消息替换此卡片的完整上下文。串行写入，防止旧的编辑消息抢在截图之后覆盖它。
    const write = contextWrites.then(async () => {
      if (!connected || !hasResult || source !== writeSource || (attachment && closing)) return false;
      const revision = attachmentRevision;
      const snapshot = attachment ?? attached;
      const modalities = app.getHostCapabilities()?.updateModelContext;
      await app.updateModelContext({
        ...(snapshot && {
          content: modalities?.structuredContent
            ? [snapshot.image]
            : [snapshot.image, { type: 'text', text: JSON.stringify({ graph_snapshot: snapshot.state }) }],
        }),
        structuredContent: {
          equations: rows,
          share_url: shareUrl,
          ...(snapshot && { graph_snapshot: snapshot.state }),
        },
      });
      if (attachment && attachmentRevision === revision) attached = attachment;
      return true;
    });
    contextWrites = write.then(
      () => {},
      () => {},
    );
    return write;
  }

  async function attachCurrentGraph() {
    if (!hasResult || closing || attaching) return;
    if (!app.getHostCapabilities()?.updateModelContext?.image) {
      status.textContent = '当前宿主未声明支持图片附件。';
      return;
    }
    attaching = true;
    syncReset();
    const captureSource = source;
    status.textContent = '正在附上图表…';
    try {
      const { state, png } = editor.captureSnapshot();
      const image = await imageContent(await png);
      if (closing || !hasResult || captureSource !== source) return;
      const rows = editor.getRows();
      link(rows);
      if (await syncModelContext(rows, open.href, { state, image })) {
        if (!closing && hasResult && captureSource === source)
          status.textContent = '已附上当前图，可以在对话中继续提问。';
      }
    } catch {
      if (!closing && hasResult && captureSource === source) status.textContent = '未能附上当前图，请重试。';
    } finally {
      attaching = false;
      if (!closing) syncReset();
    }
  }

  async function openInBrowser() {
    if (!hasResult || closing || opening) return;
    opening = true;
    syncReset();
    const openSource = source;
    try {
      editor.flush();
      const rows = editor.getRows();
      link(rows);
      const url = open.href;
      // 在等待宿主打开链接之前发起复制，保留本次点击提供的浏览器权限。
      const copying = copyGraphLink(url).then(copied => {
        if (!closing && hasResult && source === openSource) {
          status.textContent = copied ? '已复制图表链接。' : '无法复制图表链接，请使用下方链接。';
          if (!copied && fallback) fallback.hidden = false;
        }
        return copied;
      });
      let opened = false;
      if (connected && app.getHostCapabilities()?.openLinks) {
        try {
          const { isError } = await app.openLink({ url });
          opened = !isError;
        } catch {
          opened = false;
        }
      }
      if (!opened && !closing) {
        try {
          opened = window.open(url, '_blank', 'noopener,noreferrer') !== null;
        } catch {
          opened = false;
        }
      }
      const copied = await copying;
      if (!closing && hasResult && source === openSource && fallback) fallback.hidden = opened && copied;
    } finally {
      opening = false;
      if (!closing) syncReset();
    }
  }

  async function saveCurrentGraph() {
    if (!hasResult || closing || saving) return;
    if (!app.getHostCapabilities()?.downloadFile) {
      status.textContent = '当前宿主不支持保存图片。可以打开独立网页后导出。';
      if (fallback) fallback.hidden = false;
      return;
    }

    saving = true;
    syncReset();
    status.textContent = '正在准备 PNG…';
    const captureSource = source;
    try {
      const { png } = editor.captureSnapshot(Infinity);
      const { data } = await imageContent(await png);
      if (closing) return;
      const { isError } = await app.downloadFile({
        contents: [
          { type: 'resource', resource: { uri: 'file:///bytemath-graph.png', mimeType: 'image/png', blob: data } },
        ],
      });
      if (!closing && source === captureSource) status.textContent = isError ? '图片未保存。' : 'PNG 已交给宿主下载。';
    } catch {
      if (!closing && source === captureSource) status.textContent = '未能保存图片，请重试。';
    } finally {
      saving = false;
      if (!closing) syncReset();
    }
  }

  function hostContext(update: McpUiHostContext) {
    if (closing) return;
    if (update['openai/modelContext'] === null) {
      attached = undefined;
      attachmentRevision++;
    }
    const styles = update.styles
      ? {
          ...mergeDefined(context.styles, update.styles),
          variables: mergeDefined(context.styles?.variables, update.styles.variables),
          css: mergeDefined(context.styles?.css, update.styles.css),
        }
      : context.styles;
    context = mergeDefined(context, update)!;
    context.styles = styles;
    if (context.theme) {
      applyDocumentTheme(context.theme);
      setHostTheme(context.theme);
    }
    const root = document.documentElement;
    if (styles?.variables) {
      applyHostStyleVariables(styles.variables);
      for (const [name, value] of Object.entries(styles.variables)) {
        if (value === undefined) root.style.removeProperty(name);
      }
      const mapped: Record<string, string> = {
        '--page-bg': '--color-background-primary',
        '--panel-bg': '--color-background-secondary',
        '--text': '--color-text-primary',
        '--muted': '--color-text-secondary',
        '--summary': '--color-text-secondary',
        '--info': '--color-text-secondary',
        '--panel-border': '--color-border-primary',
        '--accent': '--color-text-info',
      };
      for (const [local, host] of Object.entries(mapped)) {
        const value = styles.variables[host as keyof typeof styles.variables];
        if (value !== undefined) root.style.setProperty(local, `var(${host})`);
        else root.style.removeProperty(local);
      }
    }
    if (styles?.css?.fonts !== undefined) fonts.textContent = styles.css.fonts;
    for (const edge of ['top', 'right', 'bottom', 'left'] as const) {
      const inset = context.safeAreaInsets?.[edge];
      root.style.setProperty(`--host-safe-${edge}`, `${Number.isFinite(inset) ? Math.max(0, inset!) : 0}px`);
    }
    const nextMode = context.displayMode === 'fullscreen' ? 'inline' : 'fullscreen';
    expand.hidden = !context.availableDisplayModes?.includes(nextMode);
    labelExpand(context.displayMode === 'fullscreen' ? 'Collapse' : 'Expand');
    if (connected && context.displayMode !== 'fullscreen') {
      const dims = context.containerDimensions;
      const height = dims && 'height' in dims ? dims.height : Math.min(520, dims?.maxHeight ?? 520);
      void app.sendSizeChanged({ height }).catch(() => {});
    }
  }

  app.onhostcontextchanged = hostContext;
  function cancelPreview() {
    clearTimeout(previewTimer);
    previewTimer = undefined;
    pendingPreview = undefined;
  }
  function inputRows(args: Record<string, unknown> | undefined) {
    return strings(args?.equations) ? args.equations.map(row => row.trim()).filter(Boolean) : undefined;
  }
  function showRows(rows: string[]) {
    if (JSON.stringify(editor.getRows()) !== JSON.stringify(rows)) {
      viewportDirty = false;
      editor.setRows(rows);
    }
    link(rows);
  }
  function withEditor(consume: () => void, args?: unknown) {
    if (closing) return;
    if (editorFailed || pendingEditorEvents) {
      pendingEditorEvents?.push(consume);
      if (strings(args)) link(args);
    } else consume();
  }
  app.ontoolinputpartial = params =>
    withEditor(() => {
      if (closing) return;
      const rows = inputRows(params.arguments);
      if (!rows?.length) return;
      hasResult = false; // Streamed previews must not be persisted as confirmed results.
      inputSource = undefined;
      pendingPreview = rows;
      syncReset();
      status.textContent = 'Drawing graph…';
      // Coalesce token bursts. The editor already tolerates unfinished equations.
      if (previewTimer !== undefined) return;
      previewTimer = setTimeout(() => {
        const latest = pendingPreview!;
        cancelPreview();
        const key = JSON.stringify(latest);
        if (key !== previewSource) showRows(latest);
        previewSource = key;
      }, 32);
    });
  app.ontoolinput = params =>
    withEditor(() => {
      if (closing) return;
      cancelPreview();
      const rows = inputRows(params.arguments);
      if (!rows) return;
      const key = JSON.stringify(rows);
      // Hosts can replay complete input after its result. Keep confirmation,
      // validation feedback, and any user edits for that same graph.
      if (hasResult && key === source) return;
      hasResult = false;
      syncReset();
      if (key !== inputSource) {
        const wanted = restored?.source === key && strings(restored.equations) ? restored.equations : rows;
        showRows(wanted);
      }
      inputSource = key;
      previewSource = undefined;
      // Rendering is ready now. Result delivery is host-controlled and may
      // never happen, so it must not leave a permanent progress indicator.
      status.textContent = '';
    }, params.arguments?.equations);
  app.ontoolresult = result => {
    const data = result.structuredContent as Record<string, unknown> | undefined;
    const rows = Array.isArray(data?.rows)
      ? data.rows.map((row: unknown) => (row && typeof row === 'object' && 'text' in row ? row.text : null))
      : null;
    withEditor(() => {
      if (closing) return;
      cancelPreview();
      previewSource = undefined;
      hasResult = false;
      if (result.isError) {
        // The rendered rows were only a preview of the failed input; leaving
        // them live would invite edits that never publish (hasResult stays false).
        showRows([]);
        inputSource = undefined;
        syncReset();
        status.textContent = 'Could not load this graph. Ask to try again.';
        return;
      }
      if (!strings(rows)) {
        inputSource = undefined;
        syncReset();
        status.textContent = 'No graph equations received.';
        return;
      }
      source = JSON.stringify(rows);
      // Matching results confirm the already-rendered graph without resetting
      // animation, undo history, or slider edits made while validation ran.
      const wanted =
        inputSource === source
          ? editor.getRows()
          : restored?.source === source && strings(restored.equations)
            ? restored.equations
            : rows;
      showRows(wanted);
      inputSource = undefined;
      hasResult = true;
      syncReset();
      link(wanted);
      status.textContent = data?.valid === false ? 'Check the highlighted equations' : '';
      if (JSON.stringify(wanted) !== source) void publish(wanted);
    }, rows);
  };
  app.ontoolcancelled = () =>
    withEditor(() => {
      if (closing) return;
      cancelPreview();
      hasResult = false;
      inputSource = previewSource = undefined;
      syncReset();
      status.textContent = 'Graph request cancelled.';
    });

  reset.addEventListener('click', resetGraph, { signal: events.signal });
  openBrowser?.addEventListener('click', () => void openInBrowser(), { signal: events.signal });
  attach?.addEventListener('click', () => void attachCurrentGraph(), { signal: events.signal });
  save?.addEventListener('click', () => void saveCurrentGraph(), { signal: events.signal });
  async function requestMode(mode: 'inline' | 'fullscreen') {
    if (closing || !connected || changingMode || !context.availableDisplayModes?.includes(mode)) return;
    changingMode = true;
    expand.disabled = true;
    try {
      const result = await app.requestDisplayMode({ mode });
      hostContext({ displayMode: result.mode });
    } catch {
      status.textContent = 'Could not change display size.';
    } finally {
      changingMode = false;
      expand.disabled = false;
    }
  }
  expand.addEventListener(
    'click',
    () => {
      void requestMode(context.displayMode === 'fullscreen' ? 'inline' : 'fullscreen');
    },
    { signal: events.signal },
  );
  document.addEventListener(
    'keydown',
    event => {
      if (event.key === 'Escape' && context.displayMode === 'fullscreen') {
        void requestMode('inline');
      }
    },
    { signal: events.signal },
  );
  app.onteardown = () =>
    (teardown ??= (async () => {
      closing = true;
      cancelPreview();
      events.abort();
      observer.disconnect();
      pendingEditorEvents = undefined;
      if (!editor) {
        connected = false;
        return {};
      }
      editor.onChange(() => {});
      try {
        editor.flush();
        const rows = editor.getRows();
        editor.dispose();
        await publish(rows);
      } finally {
        editor.dispose();
        connected = false;
      }
      return {};
    })());
  await app.connect();
  if (closing) return;
  connected = true;
  hostContext(app.getHostContext() ?? {});
  try {
    editor = await loadEditor();
    if (closing) {
      editor.dispose();
      return;
    }
    editor.onEdit(() => {
      if (!closing) syncReset();
    });
    editor.onViewportMove?.(() => {
      if (closing) return;
      viewportDirty = true;
      syncReset();
    });
    editor.onChange(rows => {
      if (!closing) void publish(rows);
    });
    if (context.theme) setHostTheme(context.theme);
    observer.observe(document.getElementById('gl')!);
    visibility();
    const events = pendingEditorEvents!;
    pendingEditorEvents = undefined;
    for (const consume of events) consume();
  } catch (error) {
    if (closing) return;
    console.error('图表编辑器启动失败', error);
    editorFailed = true;
    pendingEditorEvents = undefined;
    status.textContent = '图表编辑器加载失败。';
    if (fallback) fallback.hidden = false;
  }
}
