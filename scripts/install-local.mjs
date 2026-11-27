import { cp, mkdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(SCRIPT_DIR, '..');

function resolvePluginInstallDir() {
  const explicit = process.argv[2] || process.env.SYNAPSE_PLUGIN_DIR;
  if (explicit && explicit.trim()) return resolve(explicit.trim());
  return join(homedir(), '.gemini', 'config', 'plugins', 'synapse-map');
}

const RUNTIME_ITEMS = [
  'plugin.json',
  'mcp_config.json',
  'hooks.json',
  'README.md',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'assets',
  'skills',
  'server',
  join('scripts', 'hook-index.mjs'),
  join('dist', 'synapse-app.html'),
];

async function main() {
  const destRoot = resolvePluginInstallDir();
  await mkdir(destRoot, { recursive: true });

  for (const rel of RUNTIME_ITEMS) {
    const src = join(PROJECT_ROOT, rel);
    const dst = join(destRoot, rel);
    await rm(dst, { recursive: true, force: true }).catch(() => {});
    await mkdir(dirname(dst), { recursive: true });
    await cp(src, dst, { recursive: true, force: true });
  }

  process.stdout.write(`Installed synapse-map plugin to: ${destRoot}\n`);
}

await main();
