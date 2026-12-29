import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { cpus, tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const entry = 'src/web/features/browsing/query.js';
const baseline = process.argv[2];
if (!baseline || process.argv.length !== 3)
  throw new Error('Usage: npm run benchmark:browsing -- <baseline-commit>');
const revision = execFileSync('git', ['rev-parse', '--verify', `${baseline}^{commit}`], {
  encoding: 'utf8',
  shell: false,
}).trim();
async function load(readSource) {
  const root = await mkdtemp(path.join(tmpdir(), 'flowslate-browsing-'));
  try {
    await writeFile(path.join(root, 'package.json'), '{"type":"module"}');
    const modules = new Set([entry]);
    for (const file of modules) {
      const text = await readSource(file.replace(/\.js$/, '.ts'));
      const { outputText } = ts.transpileModule(text, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      });
      for (const { fileName } of ts.preProcessFile(outputText).importedFiles) {
        if (fileName.startsWith('.'))
          modules.add(path.posix.resolve('/', path.posix.dirname(file), fileName).slice(1));
      }
      const target = path.join(root, file);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, outputText);
    }
    return (await import(pathToFileURL(path.join(root, entry)))).evaluateFlows;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const before = await load((source) =>
  execFileSync('git', ['show', `${revision}:${source}`], { encoding: 'utf8', shell: false }),
);
const after = await load((source) => readFile(source, 'utf8'));
const query = {
  search: '',
  ownership: 'all',
  state: 'all',
  solution: 'all',
  sort: 'modified-desc',
  favoritesOnly: false,
};
function sample(flowCount, solutionCount) {
  const flows = Array.from({ length: flowCount }, (_, index) => ({
    id: `flow-${index}`,
    workflowId: `workflow-${index}`,
    name: `Approval ${(index * 7919) % flowCount}`,
    state: index % 3 ? 'active' : 'draft',
    modifiedOn: new Date(Date.UTC(2026, 0, 1 + (index % 365))).toISOString(),
    createdOn: index % 7 ? '2025-01-01T00:00:00Z' : undefined,
    owner: 'Finance',
    ownerId: 'owner',
    owned: index % 2 === 0,
  }));
  const solutions = flows.flatMap((flow, index) =>
    [0, 1, 2].map((offset) => {
      const solutionId = `solution-${(index + offset) % solutionCount}`;
      return { workflowId: flow.workflowId, solutionId, name: solutionId, uniqueName: solutionId };
    }),
  );
  return {
    flows,
    options: {
      locale: 'ja',
      metadata: { solutions, solutionsAvailable: true, currentUserId: 'owner' },
      isFavorite: (flow) => Number(flow.id.slice(5)) % 4 === 0,
    },
  };
}
function measure(evaluate, flows, options) {
  const start = performance.now();
  const result = evaluate(flows, query, options);
  return { milliseconds: performance.now() - start, result };
}
function summary(times) {
  const sorted = [...times].sort((a, b) => a - b);
  return { median: sorted[2], min: sorted[0], max: sorted.at(-1) };
}
const results = [];
for (const [flowCount, solutionCount] of [
  [250, 10],
  [5000, 200],
]) {
  const { flows, options } = sample(flowCount, solutionCount);
  const a = [];
  const b = [];
  for (let round = 0; round < 7; round++) {
    const previous = measure(before, flows, options);
    const current = measure(after, flows, options);
    assert.deepEqual(current.result, previous.result);
    assert.equal(current.result.visible.length, flowCount);
    assert.equal(current.result.facets.solutions[0].count, flowCount);
    if (round >= 2) {
      a.push(previous.milliseconds);
      b.push(current.milliseconds);
    }
  }
  results.push({ flowCount, solutionCount, beforeMs: summary(a), afterMs: summary(b) });
}
console.log(
  JSON.stringify(
    {
      baseline: revision,
      node: process.version,
      cpu: cpus()[0]?.model,
      rounds: 5,
      errors: 0,
      scope: 'Pure query projection, including search, sort and facets; excludes DOM and network.',
      results,
    },
    null,
    2,
  ),
);
