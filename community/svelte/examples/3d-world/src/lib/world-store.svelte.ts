import {
  DEFAULT_ENVIRONMENT,
  clamp,
  createStarterObjects,
  defaultObjectHeight,
  describeShape,
  normalizeBackgroundColor,
  normalizeColor,
  type WorldEnvironment,
  type WorldObject,
  type WorldShape,
} from "./world";

/** Upper bound so a runaway agent loop cannot allocate unbounded meshes. */
export const MAX_OBJECTS = 80;
/** The visible ground disc is 24 units across, so keep objects well inside it. */
const HORIZONTAL_BOUND = 13;
const MAX_HEIGHT = 14;
const MAX_SCALE = 8;
const MIN_SCALE = 0.2;

let objects = $state<WorldObject[]>(createStarterObjects());
let environment = $state<WorldEnvironment>({ ...DEFAULT_ENVIRONMENT });
let selectedId = $state<string | null>(objects[0]?.id ?? null);
let nextId = 1 + objects.length;

export interface AddObjectInput {
  shape: WorldShape;
  color?: string;
  label?: string;
  x?: number;
  y?: number;
  z?: number;
  scale?: number;
  rotationY?: number;
}

export type AddObjectResult =
  | { ok: true; object: WorldObject }
  | { ok: false; error: string };

export type RemoveObjectResult =
  | { ok: true; object: WorldObject }
  | { ok: false; error: string };

function findObjectIndex(identifier: string): number {
  const needle = identifier.trim().toLowerCase();
  if (!needle) return -1;

  const exactId = objects.findIndex((object) => object.id.toLowerCase() === needle);
  if (exactId !== -1) return exactId;

  const exactLabel = objects.findIndex(
    (object) => object.label.toLowerCase() === needle,
  );
  if (exactLabel !== -1) return exactLabel;

  return objects.findIndex((object) => object.label.toLowerCase().includes(needle));
}

function cloneObject(object: WorldObject): WorldObject {
  return {
    ...object,
    position: { ...object.position },
    rotation: { ...object.rotation },
  };
}

export const world = {
  get objects(): WorldObject[] {
    return objects;
  },
  get environment(): WorldEnvironment {
    return environment;
  },
  get selectedId(): string | null {
    return selectedId;
  },
  get count(): number {
    return objects.length;
  },
  get isFull(): boolean {
    return objects.length >= MAX_OBJECTS;
  },

  select(id: string | null): void {
    selectedId = id;
  },

  addObject(input: AddObjectInput): AddObjectResult {
    if (world.isFull) {
      return {
        ok: false,
        error: `The world is full (${MAX_OBJECTS} objects). Remove something first.`,
      };
    }

    const scale = clamp(input.scale ?? 1, MIN_SCALE, MAX_SCALE);
    const id = `obj-${nextId}`;
    nextId += 1;

    const object: WorldObject = {
      id,
      label:
        input.label?.trim().slice(0, 60) ||
        `${describeShape(input.shape)} ${nextId - 1}`,
      shape: input.shape,
      color: normalizeColor(input.color, objects.length),
      position: {
        x: clamp(input.x ?? 0, -HORIZONTAL_BOUND, HORIZONTAL_BOUND),
        y: clamp(
          input.y ?? defaultObjectHeight(input.shape, scale),
          0,
          MAX_HEIGHT,
        ),
        z: clamp(input.z ?? 0, -HORIZONTAL_BOUND, HORIZONTAL_BOUND),
      },
      rotation: {
        x: 0,
        y: input.rotationY ?? 0,
        z: 0,
      },
      scale,
    };

    objects = [...objects, object];
    selectedId = object.id;
    return { ok: true, object: cloneObject(object) };
  },

  removeObject(identifier: string): RemoveObjectResult {
    const index = findObjectIndex(identifier);
    if (index === -1) {
      return { ok: false, error: `No object matches "${identifier}".` };
    }
    const [removed] = objects.splice(index, 1);
    if (selectedId === removed.id) {
      selectedId = objects[0]?.id ?? null;
    }
    return { ok: true, object: cloneObject(removed) };
  },

  moveObject(
    identifier: string,
    position: { x?: number; y?: number; z?: number },
  ): RemoveObjectResult {
    const index = findObjectIndex(identifier);
    if (index === -1) {
      return { ok: false, error: `No object matches "${identifier}".` };
    }

    const current = objects[index];
    const moved: WorldObject = {
      ...current,
      position: {
        x: clamp(position.x ?? current.position.x, -HORIZONTAL_BOUND, HORIZONTAL_BOUND),
        y: clamp(position.y ?? current.position.y, 0, MAX_HEIGHT),
        z: clamp(position.z ?? current.position.z, -HORIZONTAL_BOUND, HORIZONTAL_BOUND),
      },
    };
    objects[index] = moved;
    selectedId = moved.id;
    return { ok: true, object: cloneObject(moved) };
  },

  clearWorld(): number {
    const removed = objects.length;
    objects = [];
    selectedId = null;
    return removed;
  },

  resetWorld(): number {
    objects = createStarterObjects();
    selectedId = objects[0]?.id ?? null;
    nextId = objects.length + 1;
    return objects.length;
  },

  setEnvironment(patch: Partial<WorldEnvironment>): WorldEnvironment {
    environment = {
      background:
        patch.background === undefined
          ? environment.background
          : normalizeBackgroundColor(patch.background),
      fog: patch.fog ?? environment.fog,
      ground: patch.ground ?? environment.ground,
    };
    return { ...environment };
  },

  /** Plain serializable snapshot handed to the agent as context. */
  snapshot(): {
    objects: WorldObject[];
    environment: WorldEnvironment;
    selectedId: string | null;
  } {
    return {
      objects: objects.map(cloneObject),
      environment: { ...environment },
      selectedId,
    };
  },
};
