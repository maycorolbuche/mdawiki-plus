import { statSync } from 'node:fs';
import { copyFile, cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readOptional, renderCatalog, renderPage } from './render.mjs';

const output = 'dist';
const buildVersion = Date.now();
const local = process.argv.includes('--local');
const githubPages = process.argv.includes('--github-pages');
const localUrl = 'http://localhost:8006';
const maxAssetSize = 25 * 1024 * 1024;
const maxAssetCount = 20_000;
const siteUrl = new URL(
  githubPages ? process.env.PUBLIC_SITE_URL || 'https://plus.mda.wiki.br/' : local ? localUrl : process.env.CF_PAGES_BRANCH === 'main'
    ? process.env.PUBLIC_SITE_URL || process.env.CF_PAGES_URL || localUrl
    : process.env.CF_PAGES_URL || process.env.PUBLIC_SITE_URL || localUrl,
);
const origin = siteUrl.origin;
const basePath = githubPages ? siteUrl.pathname.replace(/\/+$/, '') : '';
const siteRoot = origin + basePath;
const catalog = [];
const manifest = { byCode: Object.create(null), bySlug: Object.create(null) };

async function listFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  return (await Promise.all(entries.map((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? listFiles(path) : path;
  }))).flat();
}

await rm(output, { recursive: true, force: true });
await mkdir(output);
await copyFile('favicon.png', join(output, 'favicon.png'));

const dirs = await readdir('views', { withFileTypes: true });
for (const dir of dirs.sort((a, b) => a.name.localeCompare(b.name))) {
  if (!dir.isDirectory() || dir.name.startsWith('.')) continue;
  const slug = dir.name;
  const sourceDir = join('views', slug);
  const html = await readOptional(join(sourceDir, 'index.html'));
  const rawMeta = await readOptional(join(sourceDir, 'meta.json'));
  const meta = rawMeta === null ? null : JSON.parse(rawMeta);
  if (meta?.code != null) {
    manifest.byCode[meta.code] = { ...meta, view: slug };
  }
  if (html === null) continue;
  if (['meta', 'meta.json', 'views', '_worker.js', 'index.html', '404.html', 'favicon.png', '_metadata.json', '_headers'].includes(slug)) throw new Error('Slug reservado: ' + slug);
  if (local) catalog.push({ slug, meta: meta ?? {} });
  manifest.bySlug[slug] = meta ?? [];
  const pageDir = join(output, slug);
  await cp(sourceDir, pageDir, {
    recursive: true,
    filter: (path) => {
      const parts = path.split(/[\\/]/);
      if (parts.some((part) => part.startsWith('.') || /\.(?:php\d*|phtml|phar)$/i.test(part))) return false;
      if (parts.length !== 3) return true;

      const filename = parts[2];
      if (filename === 'index.html' || filename === 'meta.json') return false;
      if (filename === 'style.css' || filename === 'scripts.css') {
        const minified = path.replace(/\.css$/, '.min.css');
        return !statSync(minified, { throwIfNoEntry: false })?.isFile();
      }
      return true;
    },
  });
  const versionedHtml = html.replace(
    /(<link\b[^>]*?\shref\s*=\s*)(["'])((?:\.\/)?style\.min\.css)(?:\?[^"'#]*)?(#[^"']*)?\2/gi,
    (_, prefix, quote, stylesheet, fragment = '') => prefix + quote + stylesheet + '?v=' + buildVersion + fragment + quote,
  );
  await writeFile(join(pageDir, 'index.html'), renderPage(versionedHtml, slug, meta ?? {}, origin, basePath));
  await writeFile(join(pageDir, 'meta.json'), JSON.stringify(manifest.bySlug[slug]));
}

if (local) await writeFile(join(output, 'index.html'), await renderCatalog(catalog));
const notFound = await readFile(new URL('./404.html', import.meta.url), 'utf8');
await writeFile(join(output, '404.html'), notFound.replace('href="/"', () => 'href="' + basePath + '/"'));

if (githubPages) {
  const byCode = Object.fromEntries(Object.entries(manifest.byCode).map(([code, meta]) => [
    code, { ...meta, url: siteRoot + '/' + encodeURIComponent(meta.view) + '/' },
  ]));
  await writeFile(join(output, 'meta.json'), JSON.stringify(byCode));
  await mkdir(join(output, 'meta'));
  for (const [code, meta] of Object.entries(byCode)) {
    if (!/^[A-Za-z0-9_-]+$/.test(code)) throw new Error('Código inválido para publicação: ' + code);
    await writeFile(join(output, 'meta', code + '.json'), JSON.stringify(meta));
  }
  await copyFile(new URL('./redirect.html', import.meta.url), join(output, 'index.html'));
  await writeFile(join(output, '.nojekyll'), '');
} else {
  await writeFile(join(output, '_metadata.json'), JSON.stringify(manifest));
  await copyFile(new URL('./worker.js', import.meta.url), join(output, '_worker.js'));
  await copyFile(new URL('./headers', import.meta.url), join(output, '_headers'));
}

const files = await listFiles(output);
const assets = files.filter((path) => !['_worker.js', '_headers'].includes(path.slice(output.length + 1)));
const sizes = await Promise.all(assets.map(async (path) => ({ path, size: (await stat(path)).size })));
sizes.sort((a, b) => b.size - a.size);
console.log(assets.length + ' arquivos publicáveis. Maior arquivo: ' + sizes[0].path + ' (' + sizes[0].size + ' bytes).');
if (githubPages) {
  const total = sizes.reduce((sum, { size }) => sum + size, 0);
  console.log('Tamanho total: ' + total + ' bytes.');
  if (total > 1_000_000_000 || sizes[0].size > 100 * 1024 * 1024) {
    throw new Error('O build excede os limites do GitHub Pages ou da branch dist.');
  }
  process.exit(0);
}
const oversized = sizes.filter(({ size }) => size > maxAssetSize);
if (oversized.length) {
  throw new Error('Arquivos acima de 25 MiB. Mova-os para o R2 antes de publicar:\n' +
    oversized.map(({ path }) => path).join('\n'));
}
if (assets.length > maxAssetCount) {
  throw new Error('O build excede 20.000 arquivos, limite do plano gratuito do Pages.');
}
