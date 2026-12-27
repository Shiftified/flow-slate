import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildSite } from '../../scripts/build-site.mjs';
import { SITE_LANGUAGE_ORDER, SITE_LOCALES } from '../../site/locales.mjs';

const ALLOW_EMPTY_PATHS = new Set(['outSubdir', 'steps[2].titleAfterCode']);
const DISALLOWED_TOKEN_DIGESTS = new Set([
  'd3bc9bd14ff82827399ca2cf48a4cdfd19cc4a876f81f5c4969d0a70afa54756',
  'c8006cb5b4eb6262d35ea63da1642cf74661f7c9dd2783677bf329a7ec4bb70d',
  '7246d2b2b9ceb9cbbf5b0c7612f3258b97856f6bdb57a79d935308fcbf08270d',
  '1051e9777bf787abf20a473ebff51e7416354624cf6071ad45127b069feb474f',
  'ad037a54fcac61a69b6cf3c04a1d6f5da0ccdcd2c488d78d05987ab6a046c9b0',
  'd1bd7a5bd6e1467f2b3853b1b00863e9fa4d67c5843f1aefe3a935a1e2972708',
]);

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function collectShapeAndStrings(value, prefix = '', entries = []) {
  if (Array.isArray(value)) {
    entries.push(`${prefix}:array(${value.length})`);
    value.forEach((item, index) => {
      collectShapeAndStrings(item, `${prefix}[${index}]`, entries);
    });
    return entries;
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    entries.push(`${prefix}:object(${keys.join(',')})`);
    for (const key of keys) {
      const next = prefix ? `${prefix}.${key}` : key;
      collectShapeAndStrings(value[key], next, entries);
    }
    return entries;
  }
  entries.push(`${prefix}:${typeof value}`);
  if (typeof value === 'string' && !ALLOW_EMPTY_PATHS.has(prefix)) {
    assert.ok(value.trim().length > 0, `Expected non-empty string at ${prefix}`);
  }
  return entries;
}

function collectText(value) {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap((item) => collectText(item));
  if (value && typeof value === 'object') {
    return Object.values(value).flatMap((item) => collectText(item));
  }
  return [];
}

function findDisallowedTokens(text, digests = DISALLOWED_TOKEN_DIGESTS) {
  const tokens = text.toLowerCase().match(/[a-z0-9-]+/g) ?? [];
  return tokens.filter((token) => digests.has(sha256(token)));
}

async function createFixtureRoot(
  rootDir,
  { pkgVersion = '2.4.1', releaseVersion = '2.4.1', channel = 'release' } = {},
) {
  await mkdir(path.join(rootDir, 'distribution'), { recursive: true });
  await mkdir(path.join(rootDir, 'src/web/assets'), { recursive: true });
  await mkdir(path.join(rootDir, 'site/posters'), { recursive: true });
  await mkdir(path.join(rootDir, 'docs/img'), { recursive: true });

  await writeFile(
    path.join(rootDir, 'package.json'),
    JSON.stringify({ name: 'flow-slate', version: pkgVersion }, null, 2),
  );
  await writeFile(
    path.join(rootDir, 'distribution/release.json'),
    JSON.stringify({ version: releaseVersion, channel }, null, 2),
  );
  await writeFile(path.join(rootDir, 'src/web/assets/flowslate-icon.png'), 'icon-bytes');

  for (const lang of SITE_LANGUAGE_ORDER) {
    await writeFile(path.join(rootDir, `site/posters/poster-${lang}.jpg`), `poster-${lang}`);
    await writeFile(path.join(rootDir, `docs/img/download-${lang}.png`), `download-${lang}`);
    await writeFile(path.join(rootDir, `docs/img/diagram-${lang}.png`), `diagram-${lang}`);
    await writeFile(path.join(rootDir, `docs/img/editor-${lang}.png`), `editor-${lang}`);
  }
}

test('SITE_LOCALES preserves key parity, Thai reviewed terms, and clean security vocabulary', () => {
  assert.deepEqual(SITE_LANGUAGE_ORDER, ['ja', 'th', 'en']);
  assert.deepEqual(Object.keys(SITE_LOCALES), SITE_LANGUAGE_ORDER);

  const baselineShape = collectShapeAndStrings(SITE_LOCALES.ja);
  for (const lang of ['th', 'en']) {
    assert.deepEqual(collectShapeAndStrings(SITE_LOCALES[lang]), baselineShape, lang);
  }

  const thaiJoined = collectText(SITE_LOCALES.th).join('\n');
  for (const term of ['Flow', 'Action', 'Prompt', 'Release Notes', 'Third-party Software']) {
    assert.ok(thaiJoined.includes(term), `Missing reviewed Thai term: ${term}`);
  }
  assert.equal(SITE_LOCALES.th.footer.releases, 'Release Notes');
  assert.equal(SITE_LOCALES.th.footer.notices, 'Third-party Software');
  assert.doesNotMatch(thaiJoined, /พรอมป์ต์/);

  assert.deepEqual(findDisallowedTokens('alpha beta', new Set([sha256('beta')])), ['beta']);
  for (const lang of SITE_LANGUAGE_ORDER) {
    const joined = collectText(SITE_LOCALES[lang]).join('\n');
    assert.deepEqual(findDisallowedTokens(joined), [], lang);
  }
});

test('buildSite stamps synthetic version 2.4.1 across all three locale HTML pages', async () => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'flowslate-site-fixture-'));
  try {
    const fixtureDir = path.join(tempRoot, 'repo');
    const outDir = path.join(tempRoot, 'out');
    await createFixtureRoot(fixtureDir, { pkgVersion: '2.4.1', releaseVersion: '2.4.1' });

    const built = await buildSite(fixtureDir, { outDir });
    assert.equal(built.version, '2.4.1');
    assert.deepEqual(built.pages, ['index.html', 'th/index.html', 'en/index.html']);

    const nojekyllStat = await stat(path.join(outDir, '.nojekyll'));
    assert.equal(nojekyllStat.size, 0);

    for (const relPage of built.pages) {
      const html = await readFile(path.join(outDir, relPage), 'utf8');
      assert.ok(html.includes('<code>v2.4.1</code>'), relPage);
      assert.ok(
        html.includes(
          'https://github.com/Shiftified/flow-slate/releases/download/v2.4.1/FlowSlate-v2.4.1.zip',
        ),
        relPage,
      );
      assert.ok(html.includes('<code>FlowSlate-v2.4.1.zip</code>'), relPage);
      assert.ok(
        html.includes(
          'https://github.com/Shiftified/flow-slate/releases/download/v2.4.1/FlowSlate-v2.4.1.zip.sha256',
        ),
        relPage,
      );
      assert.ok(!html.includes('1.2.0'), relPage);
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('buildSite rejects mismatched package.json and distribution/release.json declarations', async () => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'flowslate-site-mismatch-'));
  try {
    const fixtureDir = path.join(tempRoot, 'repo');
    const outDir = path.join(tempRoot, 'out');
    await createFixtureRoot(fixtureDir, { pkgVersion: '2.4.1', releaseVersion: '2.4.2' });

    await assert.rejects(
      () => buildSite(fixtureDir, { outDir }),
      /Package version and release declaration must agree\./,
    );

    await createFixtureRoot(fixtureDir, {
      pkgVersion: '2.4.1',
      releaseVersion: '2.4.1',
      channel: 'draft',
    });
    await assert.rejects(
      () => buildSite(fixtureDir, { outDir }),
      /Package version and release declaration must agree\./,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('real repository site build resolves all local assets and loads zero external subresources initially', async () => {
  const outDir = await mkdtemp(path.join(tmpdir(), 'flowslate-site-real-'));
  try {
    const built = await buildSite(process.cwd(), { outDir });
    assert.deepEqual(built.pages, ['index.html', 'th/index.html', 'en/index.html']);

    for (const relPage of built.pages) {
      const pagePath = path.join(outDir, relPage);
      const pageDir = path.dirname(pagePath);
      const html = await readFile(pagePath, 'utf8');

      for (const [tag] of html.matchAll(/<(?:img|script|link|video)\b[^>]*>/gi)) {
        const attrMatch = /(?<=\s)(?:src|href)="([^"]*)"/i.exec(tag);
        if (attrMatch) {
          assert.doesNotMatch(attrMatch[1], /^(?:https?:|\/\/)/i, `${relPage}: ${tag}`);
        }
        if (/^<video\b/i.test(tag)) {
          assert.doesNotMatch(tag, /(?<=\s)src=/i, `${relPage}: video must defer src until play`);
        }
      }

      const localRefs = [];
      for (const [, value] of html.matchAll(/(?<=\s)(?:src|href)="([^"]+)"/g)) {
        if (/^(?:https?:|#|mailto:)/i.test(value)) continue;
        localRefs.push(value);
      }
      assert.ok(localRefs.length > 0, relPage);

      for (const ref of localRefs) {
        const cleanRef = ref.split('#')[0];
        if (!cleanRef) continue;
        const resolved = cleanRef.endsWith('/')
          ? path.resolve(pageDir, cleanRef, 'index.html')
          : path.resolve(pageDir, cleanRef);
        assert.ok(
          resolved.startsWith(outDir + path.sep),
          `${relPage}: ${ref} escaped output directory (${resolved})`,
        );
        const info = await stat(resolved);
        assert.ok(info.isFile(), `${relPage}: ${ref} is not a file`);
        assert.ok(info.size > 0, `${relPage}: ${ref} is empty`);
      }
    }
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});
