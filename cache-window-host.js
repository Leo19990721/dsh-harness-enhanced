import { createCacheWindowProjectionDefinition } from './cache-window.js';

export function registerCacheWindowHost(ctx) {
  ctx.inject(['sessionProjections'], async scope => {
    await scope.sessionProjections.register(createCacheWindowProjectionDefinition());
  });
}
