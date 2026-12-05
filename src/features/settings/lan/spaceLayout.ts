/**
 * Pure geometry for the LAN "space" view: this device sits in the centre, paired online
 * peers on the inner orbit, new nearby peers on the outer orbit. Returns `null` when the
 * nodes cannot be placed without overlapping, so the caller falls back to a compact list.
 */

export const SPACE_MAX_NODES = 6;
export const SPACE_MAX_WIDTH = 640;
export const SPACE_MIN_WIDTH = 300;

const NODE_LABEL_H = 18;
const NODE_GAP = 6;
const SELF_LABEL_H = 42;
const MARGIN = 4;

/** Node and centre sizes shrink one step on narrow phones so the orbits still fit. */
export type SpaceSizes = { nodeIcon: number; nodeWidth: number; selfIcon: number; selfWidth: number };
const REGULAR: SpaceSizes = { nodeIcon: 46, nodeWidth: 116, selfIcon: 64, selfWidth: 172 };
const COMPACT: SpaceSizes = { nodeIcon: 42, nodeWidth: 100, selfIcon: 56, selfWidth: 150 };

export type SpaceRing = "inner" | "outer";

export type SpacePlacement = { key: string; ring: SpaceRing; x: number; y: number };

export type SpaceLayout = {
  width: number;
  height: number;
  cx: number;
  cy: number;
  inner: { rx: number; ry: number };
  outer: { rx: number; ry: number };
  nodes: SpacePlacement[];
  sizes: SpaceSizes;
};

type Box = { x0: number; y0: number; x1: number; y1: number };

// Hand-picked, balanced angle sets (degrees, 0 = right, 90 = down) per node count.
const INNER_SLOTS: Record<number, number[]> = {
  1: [-90],
  2: [-140, -40],
  3: [-90, -155, -25],
  4: [-125, -55, 180, 0],
  5: [-90, -150, -30, 180, 0],
  6: [-90, -145, -35, 180, 0, 90],
};
const OUTER_SLOTS: Record<number, number[]> = {
  1: [-20],
  2: [-160, -20],
  3: [-160, -20, 90],
  4: [-160, -20, 140, 40],
  5: [-160, -20, 140, 40, 90],
  6: [-160, -20, 140, 40, -60, -120],
};

function nodeBox(x: number, y: number, z: SpaceSizes): Box {
  return {
    x0: x - z.nodeWidth / 2,
    x1: x + z.nodeWidth / 2,
    y0: y - z.nodeIcon / 2,
    y1: y + z.nodeIcon / 2 + NODE_GAP + NODE_LABEL_H,
  };
}

function overlaps(a: Box, b: Box): boolean {
  return a.x0 < b.x1 + MARGIN && b.x0 < a.x1 + MARGIN && a.y0 < b.y1 + MARGIN && b.y0 < a.y1 + MARGIN;
}

function point(cx: number, cy: number, rx: number, ry: number, deg: number) {
  const rad = (deg * Math.PI) / 180;
  return { x: Math.round(cx + rx * Math.cos(rad)), y: Math.round(cy + ry * Math.sin(rad)) };
}

/** Greedy search order: preferred angle first, then alternate outward in 5° steps. */
function searchAngles(start: number): number[] {
  const list = [start];
  for (let step = 5; step <= 180; step += 5) list.push(start - step, start + step);
  return list;
}

export function layoutSpace(measuredWidth: number, innerKeys: string[], outerKeys: string[]): SpaceLayout | null {
  if (innerKeys.length + outerKeys.length > SPACE_MAX_NODES) return null;
  const width = Math.round(Math.min(Math.max(measuredWidth, 0), SPACE_MAX_WIDTH));
  if (width < SPACE_MIN_WIDTH) return null;
  const z = width < 440 ? COMPACT : REGULAR;
  const height = width < 440 ? 344 : 360;
  const cx = Math.round(width / 2);
  const cy = Math.round(height / 2 - 18);

  const nodeBelow = z.nodeIcon / 2 + NODE_GAP + NODE_LABEL_H;
  const ryOuter = Math.min(cy - z.nodeIcon / 2 - 8, height - 8 - nodeBelow - cy);
  const rxOuter = Math.min(width / 2 - z.nodeWidth / 2 - MARGIN, Math.round(ryOuter * 1.6));
  const ryInner = Math.max(
    Math.round(ryOuter * 0.62),
    z.selfIcon / 2 + 6 + NODE_GAP + NODE_LABEL_H + z.nodeIcon / 2 + 12,
  );
  const rxInner = Math.min(rxOuter - 30, Math.max(Math.round(ryInner * (rxOuter / ryOuter)), Math.round(rxOuter * 0.75)));

  const occupied: Box[] = [
    {
      x0: cx - z.selfIcon / 2 - 6,
      x1: cx + z.selfIcon / 2 + 6,
      y0: cy - z.selfIcon / 2 - 6,
      y1: cy + z.selfIcon / 2,
    },
    {
      x0: cx - Math.min(z.selfWidth, width * 0.46) / 2,
      x1: cx + Math.min(z.selfWidth, width * 0.46) / 2,
      y0: cy + z.selfIcon / 2,
      y1: cy + z.selfIcon / 2 + 6 + SELF_LABEL_H,
    },
  ];
  const fits = (box: Box) =>
    box.x0 >= 2 && box.x1 <= width - 2 && box.y0 >= 2 && box.y1 <= height - 2 &&
    occupied.every((other) => !overlaps(box, other));

  const nodes: SpacePlacement[] = [];
  const place = (keys: string[], ring: SpaceRing): boolean => {
    const rx = ring === "inner" ? rxInner : rxOuter;
    const ry = ring === "inner" ? ryInner : ryOuter;
    const slots = (ring === "inner" ? INNER_SLOTS : OUTER_SLOTS)[keys.length] ?? [];
    for (let i = 0; i < keys.length; i++) {
      let placed = false;
      for (const deg of searchAngles(slots[i] ?? -90)) {
        const p = point(cx, cy, rx, ry, deg);
        const box = nodeBox(p.x, p.y, z);
        if (!fits(box)) continue;
        occupied.push(box);
        nodes.push({ key: keys[i], ring, x: p.x, y: p.y });
        placed = true;
        break;
      }
      if (!placed) return false;
    }
    return true;
  };

  if (!place(innerKeys, "inner") || !place(outerKeys, "outer")) return null;
  // Trim the empty band below the outer orbit when no node sits down there.
  const lowest = occupied.reduce((max, box) => Math.max(max, box.y1), cy + ryOuter);
  return {
    width,
    height: Math.min(height, Math.ceil(lowest + 10)),
    cx,
    cy,
    inner: { rx: rxInner, ry: ryInner },
    outer: { rx: rxOuter, ry: ryOuter },
    nodes,
    sizes: z,
  };
}
