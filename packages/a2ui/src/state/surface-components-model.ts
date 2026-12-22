import {
  A2uiIntegrityError,
  A2uiRecursionError,
  A2uiStateError,
  A2uiValidationError,
} from "../errors";
import { EventEmitter } from "../events";
import type { EventSource } from "../events";
import type { ComponentRefMap } from "../types";
import { isRecord } from "../utils";
import type { ComponentModel } from "./component-model";

/** Default depth limit of the component tree. */
export const MAX_GLOBAL_DEPTH = 50;

/**
 * One child reference of a component: the referenced id and where it sits
 * in the props, for example `["body", "tabs[1].child"]`.
 */
export type ChildReference = [referencedId: string, propertyPath: string];

/** Options of {@link SurfaceComponentsModel.detectCycles}. */
export interface DetectCyclesOptions {
  /** The id the walk starts from. Defaults to `"root"`. */
  rootId?: string;
  /** Depth limit. Defaults to {@link MAX_GLOBAL_DEPTH}. */
  maxDepth?: number;
  /** When true, walks from every component instead of from the root. */
  allowMissingRoot?: boolean;
}

/** Options of {@link SurfaceComponentsModel.validateReferences}. */
export interface ValidateReferencesOptions extends DetectCyclesOptions {
  /** When true, a reference to a missing id is not an error. */
  allowDanglingReferences?: boolean;
  /** When true, a component that the root cannot reach is not an error. */
  allowOrphanComponents?: boolean;
}

/**
 * The components of one surface, keyed by id, and the links between them.
 * Child links come from a {@link ComponentRefMap}: for each component type,
 * the prop paths that hold child ids. A type with no entry has no children.
 *
 * @example
 * ```ts
 * const refMap: ComponentRefMap = new Map([
 *   ["Column", [{ path: ["children"], kind: "list" }]],
 * ]);
 * const components = new SurfaceComponentsModel(refMap);
 * components.addComponent(new ComponentModel("root", "Column", { children: ["a"] }));
 * components.getChildIds("root"); // ["a"]
 * ```
 */
export class SurfaceComponentsModel {
  private readonly components = new Map<string, ComponentModel>();
  private refMap: ComponentRefMap | undefined;
  private readonly _onCreated = new EventEmitter<ComponentModel>();
  private readonly _onDeleted = new EventEmitter<string>();

  /** Fires with each component after it is added. */
  readonly onCreated: EventSource<ComponentModel> = this._onCreated;
  /** Fires with the id of each component after it is removed. */
  readonly onDeleted: EventSource<string> = this._onDeleted;

  /** @param refMap - The child references of each component type. */
  constructor(refMap?: ComponentRefMap) {
    this.refMap = refMap;
  }

  /** Replaces the child references used to find children. */
  setRefMap(refMap: ComponentRefMap) {
    this.refMap = refMap;
  }

  get(id: string) {
    return this.components.get(id);
  }

  /** A copy of the id-to-component map. */
  getAll() {
    return new Map(this.components);
  }

  has(id: string) {
    return this.components.has(id);
  }

  get size() {
    return this.components.size;
  }

  get entries() {
    return this.components.entries();
  }

  get keys() {
    return this.components.keys();
  }

  get values() {
    return this.components.values();
  }

  /** The live id-to-component map. Read it; change it only through this model. */
  get componentsMap() {
    return this.components;
  }

  /**
   * Adds a component and fires `onCreated`.
   *
   * @param component - The component to add.
   * @throws A2uiStateError when a component with the same id exists.
   */
  addComponent(component: ComponentModel) {
    if (this.components.has(component.id)) {
      throw new A2uiStateError(
        `Component with id '${component.id}' already exists.`,
      );
    }
    this.components.set(component.id, component);
    this._onCreated.emit(component);
  }

  /**
   * Removes a component, disposes it and fires `onDeleted`. An unknown id
   * does nothing.
   *
   * @param id - The id of the component to remove.
   */
  removeComponent(id: string) {
    const component = this.components.get(id);
    if (!component) return;
    this.components.delete(id);
    component.dispose();
    this._onDeleted.emit(id);
  }

  /**
   * The child references of a component, in ref-map order. A `"*"` path
   * segment walks array items. At the end of a path, a string is one id, an
   * array gives its string items, and a template `{ componentId, path }`
   * gives its `componentId`. Bound or computed values give nothing.
   *
   * @param componentId - The component to read. An unknown id gives `[]`.
   */
  getChildReferences(componentId: string) {
    const references: ChildReference[] = [];
    const component = this.components.get(componentId);
    const refs = component && this.refMap?.get(component.type);
    if (!component || !refs) return references;
    const collect = (value: unknown, at: string) => {
      if (typeof value === "string") references.push([value, at]);
      else if (Array.isArray(value)) {
        value.forEach(
          (id, i) =>
            typeof id === "string" && references.push([id, `${at}[${i}]`]),
        );
      } else if (isRecord(value) && typeof value.componentId === "string") {
        references.push([value.componentId, `${at}.componentId`]);
      }
    };
    const visit = (value: unknown, path: readonly string[], at: string) => {
      const [head, ...rest] = path;
      if (head === undefined) return collect(value, at);
      if (head === "*") {
        if (Array.isArray(value)) {
          value.forEach((item, i) => visit(item, rest, `${at}[${i}]`));
        }
        return;
      }
      if (isRecord(value) && Object.hasOwn(value, head)) {
        visit(value[head], rest, at === "" ? head : `${at}.${head}`);
      }
    };
    for (const ref of refs) visit(component.properties, ref.path, "");
    return references;
  }

  /** The ids from {@link getChildReferences}, without their paths. */
  getChildIds(componentId: string) {
    return this.getChildReferences(componentId).map(([id]) => id);
  }

  /**
   * Walks the tree from the root and returns the ids it reached. References
   * to missing ids are skipped.
   *
   * @param options - Root id, depth limit, and whether to walk from every component.
   * @throws A2uiRecursionError on a cycle (a self reference included) or when the depth limit is passed.
   */
  detectCycles(options: DetectCyclesOptions = {}) {
    const {
      rootId = "root",
      maxDepth = MAX_GLOBAL_DEPTH,
      allowMissingRoot = false,
    } = options;
    const ids = [...this.components.keys()];
    for (const id of ids) {
      const self = this.getChildReferences(id).find(
        ([childId]) => childId === id,
      );
      if (self) {
        throw new A2uiRecursionError(
          `Circular reference detected: Component '${id}' references itself in field '${self[1]}'`,
          { ids: [id] },
        );
      }
    }
    const visited = new Set<string>();
    const stack = new Set<string>();
    const walk = (id: string, depth: number) => {
      if (depth > maxDepth) {
        throw new A2uiRecursionError(
          `Global recursion limit exceeded: logical depth > ${maxDepth}`,
          { depth },
        );
      }
      visited.add(id);
      stack.add(id);
      const childIds = this.getChildIds(id);
      for (const childId of childIds) {
        if (!this.components.has(childId)) continue;
        if (stack.has(childId)) {
          throw new A2uiRecursionError(
            `Circular reference detected involving component '${childId}'`,
            { ids: [childId] },
          );
        }
        if (!visited.has(childId)) walk(childId, depth + 1);
      }
      stack.delete(id);
    };
    if (allowMissingRoot) {
      const sorted = ids.sort();
      for (const id of sorted) if (!visited.has(id)) walk(id, 0);
    } else if (this.components.has(rootId)) {
      walk(rootId, 0);
    }
    return visited;
  }

  /**
   * Checks the tree and returns what is wrong, without throwing: a missing
   * root, references to missing ids (one error per reference), then a cycle
   * or depth error, then components the root cannot reach. An empty model is
   * valid.
   *
   * @param options - Root id, depth limit, and which checks to relax.
   */
  validateReferences(options: ValidateReferencesOptions = {}) {
    const errors: A2uiValidationError[] = [];
    if (this.components.size === 0) return errors;
    const {
      rootId = "root",
      allowMissingRoot = false,
      allowDanglingReferences = false,
      allowOrphanComponents = false,
    } = options;
    if (!allowMissingRoot && !this.components.has(rootId)) {
      errors.push(
        new A2uiIntegrityError(
          `Missing root component: No component has id='${rootId}'`,
          { ids: [rootId] },
        ),
      );
      return errors;
    }
    if (!allowDanglingReferences) {
      const ids = [...this.components.keys()];
      for (const id of ids) {
        const references = this.getChildReferences(id);
        for (const [childId, field] of references) {
          if (this.components.has(childId)) continue;
          errors.push(
            new A2uiIntegrityError(
              `Component '${id}' references non-existent component '${childId}' in field '${field}'`,
              { ids: [id, childId], field },
            ),
          );
        }
      }
      if (errors.length > 0) return errors;
    }
    let visited: Set<string>;
    try {
      visited = this.detectCycles(options);
    } catch (error) {
      if (!(error instanceof A2uiValidationError)) throw error;
      errors.push(error);
      return errors;
    }
    if (allowOrphanComponents || allowMissingRoot) return errors;
    const orphan = [...this.components.keys()]
      .filter((id) => !visited.has(id))
      .sort()[0];
    if (orphan !== undefined) {
      errors.push(
        new A2uiIntegrityError(
          `Component '${orphan}' is not reachable from '${rootId}'`,
          { ids: [orphan] },
        ),
      );
    }
    return errors;
  }

  /** Disposes and removes every component, firing `onDeleted` for each, then removes every listener. */
  dispose() {
    const ids = [...this.components.keys()];
    for (const component of this.components.values()) component.dispose();
    this.components.clear();
    for (const id of ids) this._onDeleted.emit(id);
    this._onCreated.dispose();
    this._onDeleted.dispose();
  }
}
