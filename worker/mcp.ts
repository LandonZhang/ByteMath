/**
 * Stateless MCP server (Streamable HTTP, JSON responses) at /mcp.
 *
 * encode_graph_url builds a shareable link from equation rows,
 * validates every row through the app's own parser; decode_graph_url decodes an existing link
 * back into rows so an assistant can edit a user's graph. show_graph adds
 * the interactive MCP Apps UI to the same validation/link result. The full syntax
 * manual is the "syntax" resource — served from the same /llms.txt asset the
 * site publishes — because a manual inlined in the tool description gets
 * truncated by clients, and truncation cuts exactly the advanced material
 * (domain(), iter(), ODEs) that makes the grapher worth knowing.
 * No sessions, no SSE — each POST is a complete JSON-RPC exchange, which is
 * all these tools need and keeps the Worker stateless.
 */
import { dragAxes } from '../lib/drag.ts';
import { sliderForm } from '../lib/slider.ts';
import { definitionDependencies } from '../lib/defs.ts';
import { freeVars } from '../lib/expr.ts';
import { decodePayload, encodePayload } from '../lib/link.ts';
import { rowKind } from '../lib/row-kind.ts';
import { splitStatements } from '../lib/statements.ts';
import { publicKind } from '../lib/plot.ts';
import { analyze } from './graph.ts';
import { type CallStats, type Tool, TOOL_NAMES, ToolError, recordToolCall } from './mcp-usage.ts';
import { GRAPH_UI_URI, LEGACY_GRAPH_UI_URIS, graphResource, graphResourceContents } from './mcp-app.ts';
import type { JsonSchema, ObjectSchema } from '../lib/json-schema.ts';

export const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

/** A tool as tools/list describes it. */
interface McpTool {
  name: string;
  title?: string;
  description: string;
  /** Every hint is explicit: ChatGPT's review rejects a hint left null. */
  annotations: {
    title?: string;
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
  inputSchema: ObjectSchema;
  outputSchema?: ObjectSchema;
  _meta?: Record<string, unknown>;
}

/** What encode_graph_url returns; show_graph returns it without the static-preview fields.
 *  `preview` and `preview_omits` are kept in the schema but no longer returned:
 *  share links have no rendered preview since the og:image renderer was removed. */
const ENCODE_RESULT: ObjectSchema & { properties: Record<string, JsonSchema> } = {
  type: 'object',
  properties: {
    valid: { type: 'boolean' },
    url: { type: 'string', description: 'Graph URL using a #-fragment.' },
    share_url: { type: 'string', description: 'Shareable /g/ graph URL.' },
    preview: { type: 'string', description: 'Static preview availability and limitations.' },
    preview_omits: {
      type: 'array',
      items: {
        type: 'object',
        properties: { row: { type: 'string' }, why: { type: 'string' } },
        required: ['row', 'why'],
        additionalProperties: false,
      },
    },
    rows: {
      type: 'array',
      items: {
        anyOf: [
          {
            type: 'object',
            properties: {
              text: { type: 'string' },
              status: { type: 'string', enum: ['ok'] },
              kind: { type: 'string' },
              animated: { type: 'boolean' },
              value: { type: 'string' },
              note: { type: 'string' },
              draggable: { type: 'boolean' },
            },
            required: ['text', 'status', 'kind'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              text: { type: 'string' },
              status: { type: 'string', enum: ['error'] },
              error: { type: 'string' },
            },
            required: ['text', 'status', 'error'],
            additionalProperties: false,
          },
        ],
      },
    },
  },
  required: ['valid', 'url', 'share_url', 'rows'],
  additionalProperties: false,
};

// Kept concise and capability-focused so clients never truncate tool descriptions;
// rich workflow and syntax guidance belongs in the companion ByteMath skill.
const ENCODE_TOOL: McpTool = {
  name: 'encode_graph_url',
  title: 'Create a graph link',
  annotations: {
    title: 'Create a graph link',
    readOnlyHint: true,
    openWorldHint: false,
    destructiveHint: false,
    idempotentHint: true,
  },
  description:
    'Validate a complete ByteMath graph and build shareable links without opening an interactive widget. Pass the COMPLETE graph in "equations": a flat array of strings, one equation, definition, label, framing row (view, camera, axes3d), or split divider (---) per string, preserving unchanged rows when editing. Supports 2D/3D curves, regions, surfaces, symbolic calculus and vector calculus (d/dx, int, grad, div, curl, hessian), geometry, matrices, ODEs/simulations, complex plots, probability, and Fourier analysis. Returns per-row validation ("ok" or "error"), share_url, and url; no image is returned.',
  inputSchema: {
    type: 'object',
    properties: {
      equations: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Every equation in the graph, in display order. One equation or definition per string — do not join rows with ";" (inside quoted text a ";" is data, and kept).',
      },
    },
    required: ['equations'],
    additionalProperties: false,
  },
  outputSchema: ENCODE_RESULT,
};

const DECODE_TOOL: McpTool = {
  name: 'decode_graph_url',
  title: 'Read a graph link',
  annotations: {
    title: 'Read a graph link',
    readOnlyHint: true,
    openWorldHint: false,
    destructiveHint: false,
    idempotentHint: true,
  },
  description:
    'Decode a ByteMath graph URL (/g/... or /#...) into its "equations" array so you can inspect or modify rows and resubmit the complete graph with show_graph, render_graph_preview, or encode_graph_url.',
  inputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'A ByteMath graph URL (/g/... or /#...).' },
    },
    required: ['url'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      equations: { type: 'array', items: { type: 'string' } },
    },
    required: ['equations'],
    additionalProperties: false,
  },
};

const TOOLS: McpTool[] = [ENCODE_TOOL, DECODE_TOOL];

// Keep validation/link-only calls separate from rendering a new chat widget.
// Static share-card fields (`preview`, `preview_omits`) stay on encode_graph_url:
// the widget is the picture, and "not attached" reads as a missing graph.
const showGraphOutputProperties = Object.fromEntries(
  Object.entries(ENCODE_RESULT.properties).filter(([key]) => key !== 'preview' && key !== 'preview_omits'),
);
const SHOW_GRAPH_TOOL: McpTool = {
  ...ENCODE_TOOL,
  name: 'show_graph',
  title: 'Show an interactive graph',
  annotations: {
    title: 'Show an interactive graph',
    readOnlyHint: true,
    openWorldHint: false,
    destructiveHint: false,
    idempotentHint: true,
  },
  description:
    'Display an interactive ByteMath 2D/3D graph widget inside the conversation, supporting live equation editing, sliders, draggable 2D points, pan/zoom, 3D orbit, bidirectional highlighting, PNG export, and user-attached graph snapshots. Pass the COMPLETE graph in "equations" (one statement per string), including definitions, framing rows (view, camera, axes3d), labels, or split dividers (---), preserving unchanged rows when editing. Returns per-row validation and share links; rows with status "error" are not drawn until fixed and resubmitted. Use encode_graph_url for validation or link-only requests. In clients without UI support, share share_url.',
  outputSchema: {
    ...ENCODE_RESULT,
    properties: showGraphOutputProperties,
    required: ['valid', 'url', 'share_url', 'rows'],
  },
  _meta: { ui: { resourceUri: GRAPH_UI_URI } },
};

const PREVIEW_TOOL: McpTool = {
  name: 'render_graph_preview',
  title: 'Render a graph preview',
  annotations: {
    title: 'Render a graph preview',
    readOnlyHint: true,
    openWorldHint: false,
    destructiveHint: false,
    idempotentHint: true,
  },
  description:
    'Render a draft ByteMath graph to a PNG for visual inspection without opening an interactive widget. Send the same complete "equations" array as show_graph, including sliders and optional view(...), camera(...), or axes3d(...) rows. Inspect the rendered PNG and graph_snapshot (actual bounds, camera, coordinate_bounds, parameters), revise as needed, and call show_graph once with the final equations. Invalid rows are reported before rendering.',
  inputSchema: ENCODE_TOOL.inputSchema,
  outputSchema: {
    type: 'object',
    properties: {
      ...showGraphOutputProperties,
      rendered: { type: 'boolean' },
      graph_snapshot: {
        type: 'object',
        description:
          'State captured with the PNG, including equations, parameter values, image size, and per-panel 2D view ranges or 3D camera and coordinate_bounds.',
      },
    },
    required: ['valid', 'url', 'share_url', 'rows', 'rendered'],
    additionalProperties: false,
  },
};

/**
 * The syntax manual as an MCP resource. Its uri is the real /llms.txt URL on
 * this origin, so even a client with no resource support can plainly fetch
 * it, and resources/read serves the same asset byte-for-byte — one document,
 * no drift.
 */
const syntaxResource = (origin: string) => ({
  uri: `${origin}/llms.txt`,
  name: 'syntax',
  title: 'Equation syntax reference',
  description:
    'The full equation language: operators and functions, every row type (curves, regions, scalar and vector fields, complex plots incl. domain coloring, conformal maps and fractals, ODEs, parametrics, 3D surfaces), definitions and sliders, polar coordinates, sums, derivatives — with paste-ready examples.',
  mimeType: 'text/markdown',
});

async function encodeGraphUrl(origin: string, args: Record<string, unknown>, toolName = 'encode_graph_url') {
  const equations = args.equations;
  if (!Array.isArray(equations) || !equations.every(e => typeof e === 'string')) {
    // Name what arrived, so a caller that guessed wrong fixes it in one retry
    // rather than probing. "rows" is the guess to expect: it reads naturally
    // and it is what this tool calls the per-equation results it returns.
    const got = Object.keys(args).filter(k => k !== 'equations');
    const hint = got.length ? ` Received ${got.map(k => `"${k}"`).join(', ')} instead.` : '';
    throw new ToolError(
      'arguments',
      `${toolName} takes "equations": a flat array of strings, one per equation, e.g. ` +
        `{"equations": ["y = x^2", "y = sin(x)"]}.${hint}`,
    );
  }
  const texts = (equations as string[]).map(t => t.trim()).filter(Boolean);
  // Two equations in one string is a mistake worth naming — but a `;` inside
  // quoted text (`p[p.city == "a;b"]`, a file named `sales;2026.csv`) is data,
  // and the splitter is what tells them apart. It is also what the app and the
  // link codec use, so all three agree on where a row ends. It splits on line
  // breaks too, so the message names what a row holds rather than a character
  // that may not be in it.
  const bad = texts.find(t => splitStatements(t).length > 1);
  if (bad) {
    throw new ToolError(
      'two-equations',
      `Row ${JSON.stringify(bad)} holds more than one equation` +
        " (';' and line breaks each separate rows) — send each as its own array item.",
    );
  }
  const analysis = analyze(texts);
  const needs3D = analysis.rows.some(r => r.cls?.needs3D);

  // Mirror the app's drag test (web/main.ts pointWriter/defPointWriter) so
  // "draggable" reports what the app will actually let the user grab: 2D
  // graphs only, and only coordinates that are plain numbers or slider names.
  const sliderRow = (name: string) =>
    analysis.rows.find(
      r =>
        r.def?.kind === 'const' &&
        r.def.name === name &&
        !r.def.draw &&
        !r.error &&
        sliderForm(r.def.rhs, analysis.document.fnNames),
    );
  const draggable = (row: (typeof analysis.rows)[number]): boolean | undefined => {
    const coordinates = row.cpu?.type === 'system' ? row.cpu.coordinates : undefined;
    const pair = coordinates
      ? row.text.slice(row.text.indexOf('=') + 1)
      : row.cpu?.type === 'point'
        ? row.text
        : row.def?.kind === 'const' && analysis.defs.points.has(row.def.name)
          ? row.def.rhs
          : null;
    if (pair === null) return undefined;
    // A binder's point is a draw, not a position: the app gives it no handle.
    if (row.def?.kind === 'const' && row.def.draw) return false;
    const pinned = coordinates
      ? definitionDependencies(
          coordinates.flatMap(c => [...freeVars(c)]),
          analysis.defs,
        )
      : undefined;
    return !needs3D && dragAxes(pair, sliderRow, pinned) !== null;
  };

  const rows = analysis.rows.map(row => {
    const drag = row.error ? undefined : draggable(row);
    return {
      text: row.text,
      ...(row.error
        ? { status: 'error' as const, error: row.error }
        : {
            status: 'ok' as const,
            kind: rowKind(row, analysis.defs)!,
            ...(row.cls?.animated ? { animated: true } : {}),
            ...(row.info ? { value: row.info } : {}),
            ...(row.dataLocal ? { note: row.dataLocal } : {}),
            ...(drag === undefined ? {} : { draggable: drag }),
          }),
    };
  });
  const payload = encodePayload(texts);

  return {
    value: {
      valid: rows.every(row => row.status === 'ok'),
      url: `${origin}/#${payload}`,
      share_url: `${origin}/g/${payload}`,
      rows,
    },
    /** What the rows draw, for usage counts (worker/mcp-usage.ts). */
    types: analysis.rows.flatMap(r => (r.cls && !r.error ? [publicKind(r.cls.object)] : [])),
  };
}

function decodeGraphUrl(args: Record<string, unknown>) {
  if (typeof args.url !== 'string') throw new ToolError('arguments', 'url must be a string');
  let url: URL;
  try {
    url = new URL(args.url);
  } catch {
    throw new ToolError('bad-url', `Not a URL: ${args.url}`);
  }
  const payload = url.hash.length > 1 ? url.hash.slice(1) : url.pathname.startsWith('/g/') ? url.pathname.slice(3) : '';
  if (!payload) throw new ToolError('no-equations', 'No equations found in that URL (expected /#... or /g/... form).');
  try {
    return { equations: decodePayload(payload) };
  } catch (e) {
    throw new ToolError('bad-payload', e instanceof Error ? e.message : String(e));
  }
}

// --- JSON-RPC plumbing ---

interface RpcRequest {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface RpcContext {
  origin: string;
  /** Reads the /llms.txt asset backing the "syntax" resource. */
  syntaxText: () => Promise<string>;
  graphHtml: () => Promise<string>;
  previewGraph?: (equations: string[]) => Promise<{ data: string; state: Record<string, unknown> }>;
  recordCall: (tool: Tool, stats: CallStats) => void;
}

async function handleRpc(req: RpcRequest, ctx: RpcContext): Promise<object | null> {
  const { id, method, params = {} } = req;
  const { origin } = ctx;
  const result = (r: object) => ({ jsonrpc: '2.0', id, result: r });
  const error = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });

  // A notification is a request with NO id member (JSON-RPC 2.0). `id: null`
  // is a valid (if discouraged) request id and must still get a response.
  if (id === undefined) return null;

  switch (method) {
    case 'initialize': {
      const requested = (params as { protocolVersion?: string }).protocolVersion;
      return result({
        protocolVersion: PROTOCOL_VERSIONS.includes(requested ?? '') ? requested : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'equation', title: 'ByteMath', version: '1.0.1' },
        instructions:
          'ByteMath interactive 2D/3D graphing server whose graph state lives in its equations list and URL. ' +
          (ctx.previewGraph
            ? 'Use render_graph_preview to visually inspect and refine draft graphs before calling show_graph with the final equations. '
            : '') +
          'Use show_graph to display an interactive graph in the conversation, encode_graph_url to validate or build links without a widget, and decode_graph_url to read an existing link before editing.',
      });
    }
    case 'ping':
      return result({});
    case 'tools/list':
      return result({ tools: [...TOOLS, SHOW_GRAPH_TOOL, ...(ctx.previewGraph ? [PREVIEW_TOOL] : [])] });
    case 'resources/list':
      return result({ resources: [syntaxResource(origin), graphResource] });
    case 'resources/templates/list':
      return result({ resourceTemplates: [] });
    case 'resources/read': {
      const uri = (params as { uri?: string }).uri;
      if (uri && (uri === GRAPH_UI_URI || LEGACY_GRAPH_UI_URIS.includes(uri))) {
        try {
          return result({ contents: [graphResourceContents(await ctx.graphHtml(), origin, uri)] });
        } catch (e) {
          return error(-32603, e instanceof Error ? e.message : String(e));
        }
      }
      const expected = syntaxResource(origin).uri;
      if (uri !== expected)
        return error(-32002, `Unknown resource: ${uri}. Available resources: ${expected}, ${GRAPH_UI_URI}.`);
      try {
        return result({ contents: [{ uri: expected, mimeType: 'text/markdown', text: await ctx.syntaxText() }] });
      } catch (e) {
        return error(-32603, e instanceof Error ? e.message : String(e));
      }
    }
    case 'tools/call': {
      const { name, arguments: args = {} } = params as { name?: string; arguments?: Record<string, unknown> };
      // Accept former names for clients with cached tool definitions.
      const tool: Tool | undefined =
        name === 'create_graph'
          ? 'encode_graph_url'
          : name === 'read_graph'
            ? 'decode_graph_url'
            : TOOL_NAMES.find(t => t === name);
      try {
        if (name === PREVIEW_TOOL.name && ctx.previewGraph) {
          const { value } = await encodeGraphUrl(origin, args, PREVIEW_TOOL.name);
          if (!value.rows.length) throw new ToolError('no-equations', 'Graph preview needs at least one equation row.');
          if (!value.valid) {
            const structuredContent = { ...value, rendered: false };
            return result({ content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent });
          }
          const { data, state } = await ctx.previewGraph(value.rows.map(row => row.text));
          const structuredContent = { ...value, rendered: true, graph_snapshot: state };
          return result({
            content: [
              { type: 'image', mimeType: 'image/png', data },
              { type: 'text', text: JSON.stringify(structuredContent) },
            ],
            structuredContent,
          });
        }
        let value: object;
        const content: object[] = [];
        if (tool === 'encode_graph_url' || tool === 'show_graph') {
          const made = await encodeGraphUrl(origin, args);
          ctx.recordCall(tool, {
            rows: made.value.rows.length,
            errorRows: made.value.rows.filter(r => r.status === 'error').length,
            types: made.types,
          });
          value = made.value;
          content.push({ type: 'text', text: JSON.stringify(value, null, 2) });
        } else if (tool === 'decode_graph_url') {
          const decoded = decodeGraphUrl(args);
          ctx.recordCall(tool, { rows: decoded.equations.length, errorRows: 0, types: [] });
          value = decoded;
          content.push({ type: 'text', text: JSON.stringify(value, null, 2) });
        } else return error(-32602, `Unknown tool: ${name}`);
        return result({ content, structuredContent: value });
      } catch (e) {
        if (tool)
          ctx.recordCall(tool, {
            rows: 0,
            errorRows: 0,
            types: [],
            failed: e instanceof ToolError ? e.reason : 'internal',
          });
        return result({
          content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }],
          isError: true,
        });
      }
    }
    default:
      return error(-32601, `Method not found: ${method}`);
  }
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  // GET and DELETE return 405 today, but the MCP Streamable HTTP transport
  // uses them (GET opens a server-initiated SSE stream, DELETE ends a
  // session). Browsers cache preflight results per URL, so advertising the
  // full transport method set now means an already-cached preflight stays
  // valid if we ever add sessions — old clients won't need a cache expiry to
  // reach the new methods.
  'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version',
};

export async function handleMcp(
  request: Request,
  url: URL,
  env: Env & { GRAPH_PREVIEW_ENDPOINT?: string; GRAPH_PREVIEW_TOKEN?: string; MCP_USAGE?: AnalyticsEngineDataset },
): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      // Our CORS policy is static and permissive, so let browsers cache the
      // preflight as long as they will (Chromium clamps to 2h, Firefox 24h).
      headers: { ...CORS_HEADERS, 'Access-Control-Max-Age': '86400' },
    });
  }
  if (request.method !== 'POST') {
    // No server-initiated streams (GET) and no sessions to delete.
    return new Response(
      'ByteMath MCP server\n\n' +
        `To create and edit graphs with an AI assistant, add ${url.origin}/mcp ` +
        'to your MCP client using Streamable HTTP. No API key is required.\n\n' +
        `For the graphing calculator, visit ${url.origin}/\n` +
        `Expression syntax: ${url.origin}/llms.txt\n\n` +
        'MCP requests use HTTP POST. This endpoint does not offer a GET event stream.\n',
      {
        status: 405,
        headers: { ...CORS_HEADERS, Allow: 'POST, OPTIONS', 'Content-Type': 'text/plain; charset=utf-8' },
      },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json(
      { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
      { status: 400, headers: CORS_HEADERS },
    );
  }

  const ctx: RpcContext = {
    origin: url.origin,
    recordCall: (tool, stats) => recordToolCall(env.MCP_USAGE, request, tool, stats),
    graphHtml: async () => {
      const res = await env.ASSETS.fetch(new Request(new URL('/mcp-app/', url)));
      const html = await res.text();
      if (!res.ok || !html.includes('data-mcp-app')) throw new Error('Graph UI unavailable; rebuild the web assets.');
      return html;
    },
    syntaxText: async () => {
      const res = await env.ASSETS.fetch(new Request(new URL('/llms.txt', url)));
      if (!res.ok) throw new Error(`syntax reference unavailable (${res.status})`);
      return res.text();
    },
  };
  const { GRAPH_PREVIEW_ENDPOINT: endpoint, GRAPH_PREVIEW_TOKEN: token } = env;
  if (endpoint && token) {
    ctx.previewGraph = async equations => {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(equations),
        signal: AbortSignal.timeout(25_000),
      });
      if (!response.ok) throw new Error(await response.text());
      return response.json();
    };
  }
  const responses = (
    await Promise.all((Array.isArray(body) ? body : [body]).map(r => handleRpc(r as RpcRequest, ctx)))
  ).filter((r): r is object => r !== null);

  if (!responses.length) return new Response(null, { status: 202, headers: CORS_HEADERS });
  const payload = Array.isArray(body) ? responses : responses[0];
  return Response.json(payload, { headers: CORS_HEADERS });
}
