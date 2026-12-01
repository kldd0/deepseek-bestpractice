const local = '@local/deepseek-bestpractice';

export function rolePreset({ name, fields, body }) {
  const wants = fields.tools.split(/,\s*/);
  const known = { Glob: 'glob', Grep: 'grep', Read: 'read', Bash: process.platform === 'win32' ? 'pwsh' : 'bash', Write: 'write', Edit: 'edit', WebSearch: 'web_search', WebFetch: 'web_fetch' };
  const allow = [];
  for (const src of wants) {
    if (src === 'LSP' || (src === 'Bash' && name === 'independent-reviewer')) continue;
    const mapped = known[src] ?? (/^mcp__plugin_bestpractice_[a-z]+__[a-z_]+$/.test(src) ? src.replace('mcp__plugin_bestpractice_', 'mcp__') : undefined);
    if (!mapped) throw new Error(`No DSH tool mapping for ${name}: ${src}`);
    allow.push(mapped);
  }
  const plugins = [];
  const row = (id, config) => plugins.push({ id, name: `@deepseek-ai/dsh-${id}`, ...(config && { config }) });
  row('tool-executor-native');
  const limitations = name === 'independent-reviewer' ? 'DSH has no read-only shell in this preset. Use the supplied diff and read/glob/grep; mark tests not independently run, never claim they passed.' : '';
  row('persona', { prefix: body + (limitations && `\n\nDSH adaptation: ${limitations}`) });
  if (allow.includes('read')) row('tool-fs', { read: true, readImage: false, write: allow.includes('write'), edit: allow.includes('edit'), applyPatch: false });
  if (allow.includes('grep') || allow.includes('glob')) row('tool-fs-search', { sampleOverCapGlobResults: false });
  if (allow.includes('bash')) row('tool-bash');
  if (allow.includes('pwsh')) row('tool-pwsh');
  if (allow.includes('web_search') || allow.includes('web_fetch')) row('tool-web', { search: allow.includes('web_search'), fetch: allow.includes('web_fetch') });
  plugins.push({ id: 'role-tools', name: `${local}/role-tools`, config: { allow } });
  return { id: `bp-${name}`, name: `Bestpractice: ${name}`, description: `${fields.description} Source model: ${fields.model}; effort: ${fields.effort}. DSH uses the selected route.`, plugins };
}
