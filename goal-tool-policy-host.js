import * as native from '@deepseek-ai/dsh-tool-goal';

export const name = native.name;
export const inject = native.inject;
export const Config = native.Config;

// Keep the exported entrypoint for compatibility with existing preset overlays
// while delegating directly to DSH's native Codex-shaped goal tools and policy.
export function apply(ctx, config) {
  return native.apply(ctx, config);
}
