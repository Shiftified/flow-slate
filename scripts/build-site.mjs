import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SITE_LANGUAGE_ORDER, SITE_LOCALES } from '../site/locales.mjs';
import { renderSitePage } from '../site/template.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

export async function buildSite(root = ROOT, { outDir = path.join(root, '.cache/site') } = {}) {
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const declaration = JSON.parse(
    await readFile(path.join(root, 'distribution/release.json'), 'utf8'),
  );
  if (
    !/^\d+\.\d+\.\d+$/.test(pkg.version) ||
    declaration.version !== pkg.version ||
    !['candidate', 'release'].includes(declaration.channel)
  ) {
    throw new Error('Package version and release declaration must agree.');
  }

  await rm(outDir, { recursive: true, force: true });
  const assetsDir = path.join(outDir, 'assets');
  await mkdir(assetsDir, { recursive: true });

  await copyFile(
    path.join(root, 'src/web/assets/flowslate-icon.png'),
    path.join(assetsDir, 'icon.png'),
  );

  for (const lang of SITE_LANGUAGE_ORDER) {
    await copyFile(
      path.join(root, `site/posters/poster-${lang}.jpg`),
      path.join(assetsDir, `poster-${lang}.jpg`),
    );
    await copyFile(
      path.join(root, `docs/img/download-${lang}.png`),
      path.join(assetsDir, `download-${lang}.png`),
    );
    await copyFile(
      path.join(root, `docs/img/diagram-${lang}.png`),
      path.join(assetsDir, `diagram-${lang}.png`),
    );
    await copyFile(
      path.join(root, `docs/img/editor-${lang}.png`),
      path.join(assetsDir, `editor-${lang}.png`),
    );
  }

  await writeFile(path.join(outDir, '.nojekyll'), '');

  const pages = [];
  for (const lang of SITE_LANGUAGE_ORDER) {
    const locale = SITE_LOCALES[lang];
    const relPage = locale.outSubdir ? `${locale.outSubdir}/index.html` : 'index.html';
    const pagePath = path.join(outDir, relPage);
    await mkdir(path.dirname(pagePath), { recursive: true });
    await writeFile(pagePath, renderSitePage(locale, { version: declaration.version }));
    pages.push(relPage);
  }

  return { outDir, version: declaration.version, pages };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await buildSite(), null, 2));
}
