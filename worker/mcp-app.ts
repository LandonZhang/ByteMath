/** Version this URI when the embedded UI contract changes; hosts cache it. */
export const GRAPH_UI_URI = 'ui://equation/graph-v13.html';
export const LEGACY_GRAPH_UI_URIS = [
  'ui://equation/graph-v2.html',
  'ui://equation/graph-v3.html',
  'ui://equation/graph-v4.html',
  'ui://equation/graph-v5.html',
  'ui://equation/graph-v6.html',
  'ui://equation/graph-v7.html',
  'ui://equation/graph-v8.html',
  'ui://equation/graph-v9.html',
  'ui://equation/graph-v10.html',
];
export const GRAPH_UI_MIME = 'text/html;profile=mcp-app';
export const graphResource = {
  uri: GRAPH_UI_URI,
  name: 'graph',
  title: 'Interactive equation.io graph',
  mimeType: GRAPH_UI_MIME,
};

/** The iframe has a host-owned origin. Resolve built assets against ours. */
export function graphResourceContents(html: string, origin: string, uri = GRAPH_UI_URI) {
  const escaped = origin.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const inline = html.includes('data-mcp-app data-mcp-inline');
  const page = html.replace('__EQUATION_ORIGIN__', escaped);
  return {
    ...graphResource,
    uri,
    text: inline ? page : page.replace(/\b(src|href)="\/(?!\/)/g, `$1="${escaped}/`),
    _meta: {
      ui: {
        prefersBorder: true,
        permissions: { clipboardWrite: {} },
        // Let the host choose its sandbox origin; domain formats are host-specific.
        csp: { resourceDomains: inline ? ['blob:'] : [origin, 'blob:'], connectDomains: [] },
      },
      // ChatGPT's supported alias preserves its unique submission origin
      // without imposing a ChatGPT domain format on Claude's sandbox.
      ...(!inline && { 'openai/widgetDomain': origin }),
      'openai/widgetDescription':
        'Interactive 2D and 3D graph with editable equations, parameter sliders, pan and zoom. Edits update the conversation context. Open in equation.io to share the current graph.',
    },
  };
}
