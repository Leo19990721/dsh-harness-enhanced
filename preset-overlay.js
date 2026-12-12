// Patch the installed declaration at resolution time, never the Loader's raw
// configuration. In particular do not ship a copy of an older Host's presets.
export const name = 'harness-enhanced-preset-overlay';
export const inject = ['loader'];
const presets = new Set(['standard', 'ptc', 'cordis', 'minimal']);
const ACTIVE = 2, LOADING = 1;

function preset(fiber, config) {
  const row = fiber.entry?.options;
  return row?.name === '@deepseek-ai/dsh-agent-preset' && presets.has(config?.id)
    && row.id === `preset-${config.id}` && fiber.parent.fiber.entry !== fiber.entry && Array.isArray(config.plugins);
}

function replace(rows, transform) {
  const next = rows.map(row => row && !row.disabled ? transform(row) : row);
  return next.some((row, index) => row !== rows[index]) ? next : rows;
}

function overlay(config) {
  const plugins = replace(config.plugins, row => {
    if (row.id === 'tool-goal' && row.name === '@deepseek-ai/dsh-tool-goal') {
      return { ...row, name: '@local/dsh-harness-enhanced/goal-tool-policy' };
    }
    if (row.id !== 'compaction' || row.name !== 'cordis:group' || !row.group
      || row.isolate?.compaction !== true || !Array.isArray(row.config)) return row;
    const children = replace(row.config, child => child.id === 'compaction-basic' && child.name === '@deepseek-ai/dsh-compaction-basic'
      ? { ...child, name: '@local/dsh-harness-enhanced/compaction' } : child);
    return children === row.config ? row : { ...row, config: children };
  });
  return plugins === config.plugins ? config : { ...config, plugins };
}

export async function apply(ctx) {
  const tree = ctx.loader;
  // Loader's traced service view and internal/config may wrap the same Fiber
  // differently. A uid belongs to one registration in this Cordis root.
  const changed = new Set();
  const off = ctx.on('internal/config', (fiber, next) => {
    const config = next();
    if (!preset(fiber, config)) return config;
    const result = overlay(config);
    if (result !== config) changed.add(fiber.uid);
    return result;
  });
  // If this row loads late (or is hot-disabled), refresh only the declaration.
  // The native registry keeps old generations alive for their existing Agents.
  // Never pin a stock preset to a service which could be disabled or removed.
  async function refresh(enabled) {
    const entries = [...tree.entries()].filter(entry => entry.options.name === '@deepseek-ai/dsh-agent-preset');
    await Promise.all(entries.map(async entry => {
      const fiber = entry.fiber;
      if (!fiber || !preset(fiber, entry.options.config)) return;
      if (fiber.state === LOADING) await fiber.inertia;
      if (entry.fiber !== fiber || !fiber.uid || entry.disabled || fiber.state !== ACTIVE || fiber.parent.fiber.state !== ACTIVE) return;
      if (enabled ? overlay(fiber.effectiveConfig) !== fiber.effectiveConfig : changed.has(fiber.uid)) await fiber.restart();
    }));
  }
  ctx.effect(() => async () => {
    off();
    await refresh(false);
  }, 'harness-enhanced: restore native declarations');
  await refresh(true);
}
