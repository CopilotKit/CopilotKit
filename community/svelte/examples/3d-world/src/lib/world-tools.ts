import { z } from "zod";
import type { SvelteFrontendTool } from "@copilotkit/svelte";
import {
  MAX_OBJECTS,
  world,
} from "./world-store.svelte";
import { WORLD_SHAPES } from "./world";

/**
 * `registerFrontendTools` accepts a homogeneous `SvelteFrontendTool[]`, which
 * erases the per-tool argument type. Strongly type each definition here and
 * widen only at the array boundary so handlers still get editor help.
 */
function defineWorldTool<T extends Record<string, unknown>>(
  tool: SvelteFrontendTool<T>,
): SvelteFrontendTool {
  return tool as unknown as SvelteFrontendTool;
}

const targetSchema = z
  .string()
  .min(1)
  .describe(
    "Object id from the scene snapshot (for example obj-4) or a label to match by name.",
  );

export const worldTools: SvelteFrontendTool[] = [
  defineWorldTool({
    name: "addShape",
    description: [
      "Add one 3D primitive to the user's Three.js world.",
      "The ground plane is y = 0, y is up, and the world spans roughly x/z -13 to 13.",
      "Omit y to sit the shape on the ground. Omit scale for 1x size.",
      "Use several calls in one turn to build a scene.",
    ].join(" "),
    parameters: z.object({
      shape: z
        .enum(WORLD_SHAPES)
        .describe("Primitive to add to the scene."),
      color: z
        .string()
        .optional()
        .describe("Hex color (#38bdf8) or a basic CSS color name."),
      label: z
        .string()
        .optional()
        .describe("Short human-readable name shown in the scene list."),
      x: z.number().min(-13).max(13).optional().describe("Horizontal position."),
      y: z
        .number()
        .min(0)
        .max(14)
        .optional()
        .describe("Vertical center. Omit to rest on the ground."),
      z: z.number().min(-13).max(13).optional().describe("Depth position."),
      scale: z
        .number()
        .min(0.2)
        .max(8)
        .optional()
        .describe("Uniform size multiplier."),
      rotationY: z
        .number()
        .optional()
        .describe("Rotation around the vertical axis, in degrees."),
    }),
    handler: async (args) => {
      const result = world.addObject(args);
      if (!result.ok) {
        return `Could not add the shape: ${result.error}`;
      }
      const { object } = result;
      return `Added ${object.label} (${object.shape}, ${object.color}) at x=${object.position.x.toFixed(2)}, y=${object.position.y.toFixed(2)}, z=${object.position.z.toFixed(2)} with id ${object.id}.`;
    },
  }),
  defineWorldTool({
    name: "removeShape",
    description:
      "Remove one object from the 3D world by its id or label. Use the scene snapshot in agent context to pick the target.",
    parameters: z.object({
      target: targetSchema,
    }),
    handler: async ({ target }) => {
      const result = world.removeObject(target);
      return result.ok
        ? `Removed ${result.object.label} (${result.object.id}).`
        : result.error;
    },
  }),
  defineWorldTool({
    name: "moveShape",
    description:
      "Move an existing object to new coordinates. Only the axes you pass change.",
    parameters: z.object({
      target: targetSchema,
      x: z.number().min(-13).max(13).optional(),
      y: z.number().min(0).max(14).optional(),
      z: z.number().min(-13).max(13).optional(),
    }),
    handler: async ({ target, x, y, z }) => {
      if (x === undefined && y === undefined && z === undefined) {
        return "Pass at least one of x, y, or z.";
      }
      const result = world.moveObject(target, { x, y, z });
      if (!result.ok) return result.error;
      return `Moved ${result.object.label} (${result.object.id}) to x=${result.object.position.x.toFixed(2)}, y=${result.object.position.y.toFixed(2)}, z=${result.object.position.z.toFixed(2)}.`;
    },
  }),
  defineWorldTool({
    name: "setWorldEnvironment",
    description:
      "Change the scene backdrop, distance fog, and ground. Use a hex color for the background.",
    parameters: z.object({
      background: z
        .string()
        .optional()
        .describe("Background color as #rrggbb or a basic CSS color name."),
      fog: z.boolean().optional().describe("Toggle distance fog."),
      ground: z.boolean().optional().describe("Toggle the ground and grid."),
    }),
    handler: async (args) => {
      if (
        args.background === undefined &&
        args.fog === undefined &&
        args.ground === undefined
      ) {
        return "Pass background, fog, or ground to change the environment.";
      }
      const environment = world.setEnvironment(args);
      return `Environment is now background=${environment.background}, fog=${environment.fog ? "on" : "off"}, ground=${environment.ground ? "on" : "off"}.`;
    },
  }),
  defineWorldTool({
    name: "clearWorld",
    description: `Remove every object from the scene. The world holds at most ${MAX_OBJECTS} objects.`,
    parameters: z.object({}),
    handler: async () => {
      const removed = world.clearWorld();
      return `Cleared ${removed} object${removed === 1 ? "" : "s"}.`;
    },
  }),
  defineWorldTool({
    name: "resetWorld",
    description:
      "Restore the three starter shapes and the default environment.",
    parameters: z.object({}),
    handler: async () => {
      world.setEnvironment({});
      const restored = world.resetWorld();
      return `Restored the starter world with ${restored} objects.`;
    },
  }),
];
