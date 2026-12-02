/**
 * Row colors: the palettes, which rows take a color from them, and which slot
 * each takes, for the app (web/main.ts, web/theme.ts).
 */
import type { CpuPlan } from './compiler.ts';
import { noteColor } from './statements.ts';

type RGB = [number, number, number];

/** 浅色主题的行调色板（现代科研风，Okabe-Ito × Observable 改良，8 色）。 */
export const LIGHT_PALETTE: RGB[] = [
  [0.145, 0.388, 0.922], // 钴蓝 #2563EB
  [0.863, 0.149, 0.149], // 朱红 #DC2626
  [0.051, 0.58, 0.533], // 苍绿 #0D9488
  [0.851, 0.467, 0.024], // 琥珀 #D97706
  [0.486, 0.227, 0.929], // 紫罗兰 #7C3AED
  [0.859, 0.153, 0.467], // 玫红 #DB2777
  [0.008, 0.518, 0.78], // 天青 #0284C7
  [0.2, 0.255, 0.333], // 炭灰 #334155
];

/** 深色主题对应的行调色板（8 色）。 */
export const DARK_PALETTE: RGB[] = [
  [0.376, 0.647, 0.98], // 钴蓝 #60A5FA
  [0.973, 0.443, 0.443], // 朱红 #F87171
  [0.176, 0.831, 0.749], // 苍绿 #2DD4BF
  [0.984, 0.749, 0.141], // 琥珀 #FBBF24
  [0.655, 0.545, 0.98], // 紫罗兰 #A78BFA
  [0.957, 0.447, 0.714], // 玫红 #F472B6
  [0.22, 0.741, 0.973], // 天青 #38BDF8
  [0.796, 0.835, 0.882], // 浅灰 #CBD5E1
];

export interface ColorRow {
  text: string;
  comment?: boolean;
  def?: unknown;
  /** The row names a point (`A = (1, 2)`): a definition, but it draws a dot. */
  point?: boolean;
  view?: unknown;
  cpu?: CpuPlan;
}

/**
 * Whether a row shows a palette color. Blank rows, definitions (other than
 * named points), comments, view/camera/grid rows and `---` dividers draw
 * nothing, a value row shows only its readout, and a `#hex` note picks its
 * own color, so none of them use up a slot. A row with an error does: it is
 * usually a curve being typed.
 */
export function takesColor(row: ColorRow): boolean {
  if (!row.text.trim() || row.comment || (row.def && !row.point) || row.view || noteColor(row.text)) return false;
  const plan = row.cpu;
  return !(plan?.type === 'note' || (plan?.type === 'value' && !plan.shade));
}

/**
 * Give each row that takes a color (`takes[i]`) but has none (colorIndex < 0)
 * a palette slot, in document order, and clear the slot of rows that don't.
 * A new row takes the slot the fewest colored rows use; on a tie, one its
 * nearest colored neighbours above and below don't use; then the earliest.
 * So a freshly loaded document runs through the palette in order, and a row
 * added later fills a gap rather than repeating the row beside it.
 */
export function assignColors(rows: { colorIndex: number }[], takes: boolean[], size: number): void {
  const counts = new Array<number>(size).fill(0);
  for (const [i, row] of rows.entries()) {
    if (takes[i] && row.colorIndex >= 0 && row.colorIndex < size) counts[row.colorIndex]++;
    else row.colorIndex = -1;
  }
  // The nearest colored row below each row, found before any are assigned:
  // rows still waiting for a slot are passed over.
  const below = new Array<number>(rows.length);
  for (let i = rows.length - 1, next = -1; i >= 0; i--) {
    below[i] = next;
    if (rows[i].colorIndex >= 0) next = rows[i].colorIndex;
  }
  let above = -1;
  for (const [i, row] of rows.entries()) {
    if (!takes[i]) continue;
    if (row.colorIndex < 0) {
      const fewest = Math.min(...counts);
      let pick = -1;
      for (let s = 0; s < size; s++) {
        if (counts[s] !== fewest) continue;
        if (pick < 0) pick = s;
        if (s !== above && s !== below[i]) {
          pick = s;
          break;
        }
      }
      row.colorIndex = pick;
      counts[pick]++;
    }
    above = row.colorIndex;
  }
}
