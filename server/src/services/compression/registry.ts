import type { CompressionEngine, ToolSchemaFilter } from './types.js';

const engines = new Map<string, CompressionEngine>();
const toolSchemaFilters = new Map<string, ToolSchemaFilter>();

export function registerEngine(engine: CompressionEngine): void {
  if (engines.has(engine.id)) throw new Error(`Compression engine already registered: ${engine.id}`);
  engines.set(engine.id, engine);
}

export function getEngine(id: string): CompressionEngine | undefined {
  return engines.get(id);
}

export function getRegisteredEngines(): CompressionEngine[] {
  return [...engines.values()].sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
}

export function registerToolSchemaFilter(filter: ToolSchemaFilter): void {
  if (toolSchemaFilters.has(filter.id)) throw new Error(`Tool schema filter already registered: ${filter.id}`);
  toolSchemaFilters.set(filter.id, filter);
}

export function getToolSchemaFilter(id: string): ToolSchemaFilter | undefined {
  return toolSchemaFilters.get(id);
}

export function getRegisteredToolSchemaFilters(): ToolSchemaFilter[] {
  return [...toolSchemaFilters.values()].sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
}

export function _clearRegistryForTesting(): void {
  engines.clear();
  toolSchemaFilters.clear();
}
