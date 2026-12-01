// Read only the bundle, never a similarly named resource in the session's cwd.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const bundleRoot = fileURLToPath(new URL('../plugin/', import.meta.url));
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const id = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function packNames(root = bundleRoot) {
  return readdirSync(resolve(root, '../packs'), { withFileTypes: true })
    .filter(e => e.isDirectory() && id.test(e.name)).map(e => e.name).sort();
}

// Used in the native filesystem provider config. Curated is a dependency graph,
// not another directory of copied SKILL.md files.
export function skillDirs(pack = 'core', root = bundleRoot) {
  if (pack === 'core') return [join(root, 'skills')];
  const known = packNames(root);
  const dirs = new Set();
  function visit(name, visiting) {
    if (!known.includes(name) || visiting.includes(name)) throw new Error(`Invalid pack dependency: ${[...visiting, name].join(' -> ')}`);
    const base = resolve(root, '../packs', name);
    const manifest = json(join(base, '.claude-plugin/plugin.json'));
    if (manifest.name !== name) throw new Error(`Pack name mismatch: ${name}`);
    if (readdirSync(base).includes('skills')) dirs.add(join(base, 'skills'));
    for (const dep of manifest.dependencies ?? []) visit(dep, [...visiting, name]);
  }
  visit(pack, []);
  return [...dirs];
}

export function mcpNames(root = bundleRoot) {
  return Object.keys(json(join(root, '.mcp.json')).mcpServers);
}

export function mcpUrl(name, root = bundleRoot) {
  const servers = json(join(root, '.mcp.json')).mcpServers;
  const server = Object.hasOwn(servers, name) && servers[name];
  if (!server || server.type !== 'http' || !/^https:\/\//.test(server.url) ||
      Object.keys(server).some(k => !['type','url'].includes(k))) {
    throw new Error(`Unsupported MCP definition: ${name}`);
  }
  return server.url;
}

// The command/agent manifests in this package use top-level scalar fields only.
// Do not silently accept future YAML lists, flags or block scalars as plain text.
// Skill YAML (including nested metadata) is parsed by DSH itself.
export function markdown(root, kind) {
  if (!['commands', 'agents'].includes(kind)) throw new Error(`Unknown resource type: ${kind}`);
  return readdirSync(join(root, kind), { withFileTypes: true }).filter(e => e.isFile() && e.name.endsWith('.md')).sort((a,b) => a.name.localeCompare(b.name)).map(file => {
    const path = join(root, kind, file.name);
    const text = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
    const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
    if (!match) throw new Error(`Missing frontmatter: ${path}`);
    const fields = Object.create(null);
    for (const line of match[1].split('\n')) {
      const kv = /^([a-z-]+): (.+)$/.exec(line);
      if (!kv || Object.hasOwn(fields, kv[1]) || /^[>|[{	]/.test(kv[2])) throw new Error(`Unsupported field in ${path}: ${line}`);
      fields[kv[1]] = kv[2][0] === '"' ? JSON.parse(kv[2]) : kv[2];
    }
    const name = file.name.slice(0, -3);
    if (!id.test(name) || !fields.description || (kind === 'agents' && fields.name !== name)) throw new Error(`Invalid ${kind} manifest: ${path}`);
    return { name, fields, path, body: match[2].trim() };
  });
}

export const roleIds = (root = bundleRoot) => markdown(root, 'agents').map(a => `bp-${a.name}`);
export const cliNames = (root = bundleRoot) => readdirSync(join(root, 'bin')).filter(n => /^claude-bp(?:-[a-z]+)?$/.test(n) && n !== 'claude-bp-statusline').sort();
