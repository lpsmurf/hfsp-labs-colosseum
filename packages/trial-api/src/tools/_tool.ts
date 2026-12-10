import { createTool as createMastraTool } from '@mastra/core/tools';

/**
 * Mastra's createTool constrains schemas to the zod copy it bundles (3.25.x).
 * Our schemas come from zod@4's "zod/v3" subpath — the same v3 API, but a
 * different type instantiation, so the `extends z.ZodSchema` constraint check
 * explodes (TS2589, heap OOM across the tool files). Erase the schema types at
 * this one boundary; runtime validation is unchanged.
 */
export function createTool(opts: {
  id: string;
  description: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  execute?: (params: any, context?: any) => unknown;
  [key: string]: unknown;
}) {
  return createMastraTool(opts as never);
}
