import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(SCRIPT_DIR, '..');
const UI_DIR = join(PROJECT_ROOT, 'ui');
const DIST_HTML = join(PROJECT_ROOT, 'dist', 'synapse-app.html');
const MAX_HTML_BYTES = 10 * 1024 * 1024;

function escapeInlineScript(js) {
  return js.replace(/<\/script/gi, '<\\/script');
}

function wrapVendoredExtApps(source) {
  const idx = source.lastIndexOf('export{');
  if (idx === -1) {
    throw new Error('Expected trailing export{...} in ui/vendor/ext-apps.mjs');
  }
  const head = source.slice(0, idx);
  const tail = source.slice(idx);
  const match = /^export\{([^}]*)\}\s*;?\s*$/.exec(tail);
  if (!match) {
    throw new Error('Failed to parse trailing export{...} clause in ui/vendor/ext-apps.mjs');
  }

  const mappings = match[1]
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      const parts = item.split(/\s+as\s+/);
      if (parts.length === 2) {
        return `${parts[1].trim()}: ${parts[0].trim()}`;
      }
      return parts[0].trim();
    });

  return [
    'const __ExtApps = (() => {',
    head,
    `return { ${mappings.join(', ')} };`,
    '})();',
    'const { App, applyDocumentTheme, applyHostFonts, applyHostStyleVariables, McpUiOpenLinkResultSchema } = __ExtApps;',
  ].join('\n');
}

function stripLocalImportsAndExports(source, fileLabel) {
  let out = source
    // Remove multi-line or single-line relative imports
    .replace(/^\s*import\s+[\s\S]*?from\s+['"]\.\/[^'"]+['"];?\s*$/gm, '')
    // Turn `export function / async function / class / const / let` into plain declarations
    .replace(/^export\s+(?=(?:async\s+)?function\b|class\b|const\b|let\b|var\b)/gm, '');

  // Strip any trailing `export { ... };`
  out = out.replace(/^\s*export\s*\{[^}]*\};?\s*$/gm, '');
  return `// === ${fileLabel} ===\n${out.trim()}\n`;
}

async function checkJsSyntax(code) {
  const tempFile = join(tmpdir(), `synapse-ui-check-${process.pid}-${Date.now()}.mjs`);
  await writeFile(tempFile, code, 'utf8');
  try {
    const res = spawnSync(process.execPath, ['--check', tempFile], { encoding: 'utf8' });
    if (res.status !== 0) {
      throw new Error(`Bundled UI syntax check failed:\n${res.stderr || res.stdout}`);
    }
  } finally {
    const { unlink } = await import('node:fs/promises');
    await unlink(tempFile).catch(() => {});
  }
}

export async function buildUiBundle({ write = true } = {}) {
  const [templateHtml, css, vendorRaw, cacheRaw, markdownRaw, graphRaw, morphRaw, mainRaw] = await Promise.all([
    readFile(join(UI_DIR, 'index.html'), 'utf8'),
    readFile(join(UI_DIR, 'styles.css'), 'utf8'),
    readFile(join(UI_DIR, 'vendor', 'ext-apps.mjs'), 'utf8'),
    readFile(join(UI_DIR, 'cache.mjs'), 'utf8'),
    readFile(join(UI_DIR, 'markdown.mjs'), 'utf8'),
    readFile(join(UI_DIR, 'graph.mjs'), 'utf8'),
    readFile(join(UI_DIR, 'morph.mjs'), 'utf8'),
    readFile(join(UI_DIR, 'main.mjs'), 'utf8'),
  ]);

  const jsBundle = [
    wrapVendoredExtApps(vendorRaw),
    stripLocalImportsAndExports(cacheRaw, 'ui/cache.mjs'),
    stripLocalImportsAndExports(markdownRaw, 'ui/markdown.mjs'),
    stripLocalImportsAndExports(graphRaw, 'ui/graph.mjs'),
    stripLocalImportsAndExports(morphRaw, 'ui/morph.mjs'),
    stripLocalImportsAndExports(mainRaw, 'ui/main.mjs'),
  ].join('\n\n');

  await checkJsSyntax(jsBundle);

  const safeCss = css.replace(/<\/style/gi, '<\\/style');
  const safeJs = escapeInlineScript(jsBundle);

  if (!templateHtml.includes('/* __SYNAPSE_CSS__ */') || !templateHtml.includes('/* __SYNAPSE_JS__ */')) {
    throw new Error('ui/index.html is missing /* __SYNAPSE_CSS__ */ or /* __SYNAPSE_JS__ */ markers');
  }

  const outputHtml = templateHtml
    .replace('/* __SYNAPSE_CSS__ */', () => safeCss)
    .replace('/* __SYNAPSE_JS__ */', () => safeJs)
    .replace(/\r\n/g, '\n');

  const bytes = Buffer.byteLength(outputHtml, 'utf8');
  if (bytes >= MAX_HTML_BYTES) {
    throw new Error(`Bundled HTML exceeds 10 MiB Antigravity limit (${bytes} bytes)`);
  }

  if (write) {
    await mkdir(dirname(DIST_HTML), { recursive: true });
    await writeFile(DIST_HTML, outputHtml, 'utf8');
  }

  return { outputHtml, bytes, path: DIST_HTML };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const checkOnly = process.argv.includes('--check');
  const { outputHtml, bytes, path } = await buildUiBundle({ write: !checkOnly });
  if (checkOnly) {
    let existing = '';
    try {
      existing = (await readFile(path, 'utf8')).replace(/\r\n/g, '\n');
    } catch {
      throw new Error(`Missing built bundle at ${path}. Run build first.`);
    }
    if (existing !== outputHtml) {
      throw new Error(`Built bundle at ${path} is out of date. Run node scripts/build-ui.mjs`);
    }
    process.stdout.write(`UI bundle check passed (${bytes} bytes).\n`);
  } else {
    process.stdout.write(`Built ${path} (${bytes} bytes).\n`);
  }
}
