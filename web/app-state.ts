/**
 * Mutable graph state shared by the session, the scene, and the editor.
 * A `let` binding cannot be reassigned from another ES module, so every
 * field that more than one of those files writes lives here.
 */
import { attachCapture } from './capture.ts';
import { emptyEnv, type Env } from '../lib/env.ts';
import type { GridField } from '../lib/grid.ts';
import type { StateSystem } from '../lib/state.ts';
import type { Camera3D } from './render3d.ts';
import type { View2D } from './render2d.ts';
import type { Grabbable, Panel } from './session.ts';

export const app = {
  nextId: 1,
  mode: '2d' as '2d' | '3d',
  defs: emptyEnv() as Env,
  /** Recolours names after `defs` changes. Set once the highlighter exists. */
  repaintHighlights: () => {},
  defsAnimated: false,
  constEnv: {} as Record<string, number>,
  /** Constants used as Σ/Π bounds; their sliders snap to integer steps. */
  sumBoundNames: new Set<string>(),
  runtimeSliders: new Set<string>(),
  /** Constants that are a whole-number distribution parameter. */
  wholeParamNames: new Set<string>(),
  /** The `a' = …` system being integrated. Null when no row defines a state. */
  stateSys: null as StateSystem | null,
  stateVals: {} as Record<string, number>,
  gridFields: [] as GridField[],
  /** The panel each coordinate field is defined in. */
  gridFieldPanels: new Map<string, number>(),
  /** Key of the point under the pointer, drawn with a ring. */
  hotPoint: null as string | null,
  /** 左侧列表当前鼠标悬停的表达式行 id（仅瞬态展示，不入历史或 URL）。 */
  hoverEqId: null as number | null,
  /** 左侧编辑器当前输入光标所在的行 id（失焦时清空）。 */
  focusEqId: null as number | null,
  /** 右侧画布当前悬停命中的表达式行 id（用于反向高亮左侧列表）。 */
  canvasHoverEqId: null as number | null,
  /** 截图或录屏渲染期间置为 true，避免导出结果带入瞬态聚光灯。 */
  capturing: false,
  activePanel: undefined as unknown as Panel,
  cur: undefined as unknown as Panel,
  view: undefined as unknown as View2D,
  camera: undefined as unknown as Camera3D,
  drops: undefined as unknown as Array<{ x: number; y: number }>,
  grabbable: undefined as unknown as Grabbable[],
  capture: undefined as ReturnType<typeof attachCapture> | undefined,
  refineTimer: null as ReturnType<typeof setTimeout> | null,
  rendererDisposed: false,
  viewportWriteTimer: null as ReturnType<typeof setTimeout> | null,
  graphChanged: undefined as ((rows: string[]) => void) | undefined,
  graphEdited: undefined as (() => void) | undefined,
  graphViewportMoved: undefined as (() => void) | undefined,
  traceWorker: undefined as Worker | undefined,
};
