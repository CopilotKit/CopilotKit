export const WORLD_SHAPES = [
  "box",
  "sphere",
  "cylinder",
  "cone",
  "torus",
  "octahedron",
  "dodecahedron",
] as const;

export type WorldShape = (typeof WORLD_SHAPES)[number];

export const WORLD_SHAPE_LABELS: Record<WorldShape, string> = {
  box: "Box",
  sphere: "Sphere",
  cylinder: "Cylinder",
  cone: "Cone",
  torus: "Torus",
  octahedron: "Octahedron",
  dodecahedron: "Dodecahedron",
};

/** Palette used for manual adds and as a fallback for unknown model colors. */
export const WORLD_PALETTE = [
  "#38bdf8",
  "#f472b6",
  "#fbbf24",
  "#34d399",
  "#a78bfa",
  "#fb7185",
  "#22d3ee",
  "#f97316",
] as const;

export interface WorldVec3 {
  x: number;
  y: number;
  z: number;
}

export interface WorldObject {
  id: string;
  label: string;
  shape: WorldShape;
  color: string;
  /** Position in world units; y is up and the ground plane sits at y = 0. */
  position: WorldVec3;
  /** Rotation in degrees; only the y axis is exposed to the model for now. */
  rotation: WorldVec3;
  scale: number;
}

export interface WorldEnvironment {
  background: string;
  fog: boolean;
  ground: boolean;
}

export interface WorldSnapshot {
  objects: WorldObject[];
  environment: WorldEnvironment;
}

export const DEFAULT_ENVIRONMENT: WorldEnvironment = {
  background: "#0b1220",
  fog: true,
  ground: true,
};

const NAMED_COLORS = new Set([
  "black",
  "white",
  "gray",
  "grey",
  "red",
  "orange",
  "yellow",
  "green",
  "teal",
  "cyan",
  "blue",
  "indigo",
  "violet",
  "purple",
  "pink",
  "brown",
  "lime",
  "gold",
  "silver",
  "tomato",
  "salmon",
  "turquoise",
  "magenta",
]);

/**
 * Accepts hex colors and a small set of CSS names. Anything else falls back to
 * a palette color so a hallucinated color never blanks the scene.
 */
export function normalizeColor(input: string | undefined, index = 0): string {
  const fallback = WORLD_PALETTE[index % WORLD_PALETTE.length];
  if (!input) return fallback;
  const value = input.trim().toLowerCase();
  if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)) return value;
  if (NAMED_COLORS.has(value)) return value;
  return fallback;
}

/** Backgrounds may be darker than the object palette; keep an invalid value dark. */
export function normalizeBackgroundColor(input: string | undefined): string {
  const fallback = DEFAULT_ENVIRONMENT.background;
  if (!input) return fallback;
  const value = input.trim().toLowerCase();
  if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)) return value;
  if (NAMED_COLORS.has(value)) return value;
  return fallback;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Half-height of a primitive at scale 1, measured from its center. Used to sit
 * new objects on the ground plane instead of half-burying them.
 */
export function defaultObjectHeight(shape: WorldShape, scale = 1): number {
  const halfHeight: Record<WorldShape, number> = {
    box: 0.5,
    sphere: 0.5,
    cylinder: 0.5,
    cone: 0.5,
    torus: 0.2,
    octahedron: 0.5,
    dodecahedron: 0.55,
  };
  return halfHeight[shape] * scale;
}

export function describeShape(shape: WorldShape): string {
  return WORLD_SHAPE_LABELS[shape] ?? shape;
}

export function createStarterObjects(): WorldObject[] {
  return [
    {
      id: "obj-1",
      label: "Starter cube",
      shape: "box",
      color: "#f472b6",
      position: { x: 0, y: 0.8, z: 0 },
      rotation: { x: 0, y: 18, z: 0 },
      scale: 1.6,
    },
    {
      id: "obj-2",
      label: "Starter sphere",
      shape: "sphere",
      color: "#38bdf8",
      position: { x: 2.6, y: 0.7, z: 0.6 },
      rotation: { x: 0, y: 0, z: 0 },
      scale: 1.4,
    },
    {
      id: "obj-3",
      label: "Starter cone",
      shape: "cone",
      color: "#fbbf24",
      position: { x: -2.4, y: 0.75, z: -0.5 },
      rotation: { x: 0, y: -20, z: 0 },
      scale: 1.5,
    },
  ];
}
