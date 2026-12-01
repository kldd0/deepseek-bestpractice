// This row belongs inside a role preset. A host-level guard would affect every agent.
export const inject = ['tools'];
export function apply(ctx, { allow }) {
  if (!Array.isArray(allow) || !allow.length || allow.some(x => typeof x !== 'string')) throw new Error('Role needs an explicit nonempty tool allowlist');
  const names = new Set(allow);
  ctx.tools.guard(exec => names.has(exec.name) ? undefined : `Tool ${exec.name} is outside this bestpractice role.`);
  // restrict() accepts only currently registered inherited names. A deny mask (not an
  // allow mask) leaves the role's own preset rows visible in its agents. The guard
  // closes the dispatch window while global names are being added/removed (e.g. MCP).
  let key, release;
  const refresh = () => {
    const deny = ctx.tools.definitions().map(t => t.name).filter(n => !names.has(n)).sort();
    const next = JSON.stringify(deny);
    if (next === key) return;
    key = next; // registering and releasing a mask both emit tools/change synchronously
    const previous = release;
    release = deny.length ? ctx.tools.restrict({ deny }) : undefined;
    previous?.();
  };
  refresh();
  ctx.on('tools/change', refresh);
}
