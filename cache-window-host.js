import { createCacheWindowProjectionDefinition } from './cache-window.js';
import { tpsWindowProjection } from './tps-window-host.js';

export function registerCacheWindowHost(ctx) {
  ctx.inject(['sessionProjections'], async scope => {
    await scope.sessionProjections.register(createCacheWindowProjectionDefinition());
    await scope.sessionProjections.register(tpsWindowProjection);
  });
}
