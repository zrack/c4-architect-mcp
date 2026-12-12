import assert from 'node:assert/strict';
import { mkdtemp, cp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analyzeDirectory } from '../dist/parsers/astParser.js';
import { compareArchitectureGraphs as compare, writeArchitectureGraph } from '../dist/model/graph.js';
import { checkRules } from '../dist/model/rules.js';
import { writeArchitectureReview } from '../dist/renderers/review.js';
import { writeWalkthroughReview } from '../dist/renderers/walkthroughReview.js';
import { generateDocuments } from '../dist/renderers/document.js';
import { findConflicts } from '../dist/model/consistency.js';

const load = async file => JSON.parse(await readFile(file, 'utf8'));
const configPath = 'examples/c4-architect.config.json';
const options = { configPath };
const rulesPath = 'examples/order-rules.json';
const rules = await load(rulesPath);
async function temporary(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'c4-review-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('regrouping identical code cannot silently present 14 graph changes as new imports', async t => {
  const root = 'examples/order-service/src';
  const files = await analyzeDirectory(root, 'Component');
  const groups = await analyzeDirectory(root, 'Component', options);
  assert.throws(() => compare(files, groups), /mapping.*unchanged.*allow-model-changes/);
  const diff = compare(files, groups, { allowModelChanges: true, maxBytes: 2048 });
  assert.equal(diff.comparison.status, 'different-settings');
  assert.equal(diff.comparison.imports, 'unchanged');
  assert.deepEqual(diff.edges.counts, { added: 5, removed: 9, changed: 0 });
  assert.ok(Buffer.byteLength(JSON.stringify(diff)) <= 2048);
  const dir = await temporary(t);
  const [a, b, output] = ['a.json', 'b.json', 'report.md'].map(file => path.join(dir, file));
  await writeArchitectureGraph(a, files);
  await writeArchitectureGraph(b, groups);
  await assert.rejects(writeArchitectureReview(a, b, output), /mapping/);
  await writeArchitectureReview(a, b, output, undefined, undefined, true, { allowModelChanges: true });
  const report = await readFile(output, 'utf8');
  assert.match(report, /Comparison caution.*mapping/);
  assert.match(report, /before grouping · \*\*unchanged/);
  assert.match(report, /Graph edges across different settings/);
  assert.doesNotMatch(report, /## Dependency changes/);
  delete groups.metadata.scanProfile;
  delete files.metadata.scanProfile;
  assert.throws(() => compare(files, groups), /mapping/);
  assert.equal(compare(files, files).comparison.status, 'unverified');
});

test('comparison tracks inherited resolution options and ignores checkout paths and display labels', async t => {
  const dir = await temporary(t);
  const a = path.join(dir, 'a'), b = path.join(dir, 'b');
  await cp('examples/order-service', a, { recursive: true });
  await cp(a, b, { recursive: true });
  const scan = (dir, opts) => analyzeDirectory(path.join(dir, 'src'), 'Component', opts);
  const base = await scan(a, options);
  const config = await load(configPath);
  config.components[0].label = 'Renamed API';
  const renamed = await scan(b, { config });
  assert.equal(compare(base, renamed).comparison.status, 'matched');
  assert.throws(() => compare(base, { ...renamed, metadata: { ...renamed.metadata,
    scanProfile: { ...renamed.metadata.scanProfile, analyzer: 'other' } } }), /analyzer/);
  const scoped = await scan(b, { config, scope: 'another-project' });
  assert.throws(() => compare(base, scoped), /scope/);
  const tsconfig = await load(path.join(b, 'tsconfig.json'));
  await writeFile(path.join(b, 'tsconfig.json'), '{"extends":"./common.json"}');
  await writeFile(path.join(b, 'common.json'), JSON.stringify(tsconfig));
  const first = await scan(b, options);
  tsconfig.compilerOptions.paths['@unused'] = ['other'];
  await writeFile(path.join(b, 'common.json'), JSON.stringify(tsconfig));
  const second = await scan(b, options);
  assert.throws(() => compare(first, second), /resolution/);
  assert.throws(() => compare(first, asContext(base), { allowModelChanges: true }), /same abstraction/);
});

function asContext(base) {
  return { ...base, metadata: { ...base.metadata, abstractionLevel: 'Context' } };
}

test('direct rules report source evidence, reject missing coverage and support warnings and import kinds', async t => {
  const dir = await temporary(t);
  await cp('examples/order-service', dir, { recursive: true });
  const scan = () => analyzeDirectory(path.join(dir, 'src'), 'Component', options);
  const base = await scan();
  assert.equal(checkRules(base, rules).status, 'passed');
  const target = path.join(dir, 'src/api/orderController.ts');
  await writeFile(target, 'import {storedOrderCount} from "@storage/orderRepository.js";\n' + await readFile(target, 'utf8'));
  const head = await scan();
  const diff = compare(base, head);
  assert.equal(diff.comparison.imports, 'changed');
  assert.equal(diff.edges.counts.added, 1);
  const result = checkRules(head, rules);
  assert.equal(result.status, 'failed');
  assert.equal(result.counts.errors, 1);
  assert.equal(result.violations[0].edge, diff.edges.added[0]);
  const [item] = result.violations[0].evidence;
  assert.equal(item.line, 1);
  assert.equal(item.path, 'api/orderController.ts');
  const withRule = overrides => checkRules(head, { ...rules, forbidden: [{ ...rules.forbidden[0], ...overrides }] });
  assert.equal(withRule({ severity: 'warning' }).status, 'passed');
  assert.equal(withRule({ severity: 'warning' }).counts.warnings, 1);
  assert.equal(withRule({ to: 'component:typo' }).status, 'incomplete');
  assert.equal(withRule({ kinds: ['type-import'] }).counts.errors, 0);
  assert.throws(() => withRule({ kinds: ['typo'] }));
  assert.throws(() => checkRules(head, { ...rules, forbidden: [...rules.forbidden, ...rules.forbidden] }), /Duplicate rule/);
  assert.throws(() => checkRules(asContext(head), rules), /Component/);
  const [a, b, out] = ['base.json', 'head.json', 'review.md'].map(name => path.join(dir, name));
  base.metadata.commit = 'a'.repeat(40);
  head.metadata.commit = 'b'.repeat(40);
  await writeArchitectureGraph(a, base);
  await writeArchitectureGraph(b, head);
  const review = await writeArchitectureReview(a, b, out, undefined, { repository: 'example/project', sourceRoot: 'src' }, true, { rulesPath });
  assert.equal(review.rules.status, 'failed');
  assert.match(await readFile(out, 'utf8'), /Architecture rules[\s\S]+api-through-orders[\s\S]+b{40}\/src\/api\/orderController.ts#L1/);
  await writeFile(target, 'import "./missing";');
  const partial = await scan();
  assert.equal(checkRules(partial, rules).status, 'incomplete');
  assert.equal(compare(base, partial).comparison.imports, 'unknown');
});

test('the Oracle deployment conflict is reported even if the scenario changes only the upstream producer', async t => {
  const dir = await temporary(t);
  await cp('examples/three-tier-kafka-oracle', dir, { recursive: true });
  const manifestPath = path.join(dir, 'walkthrough.json');
  const deployment = path.join(dir, 'walkthrough/models/06-deployment.json');
  const model = await load(deployment);
  model.nodes.find(n => n.id === 'store').technology = 'PostgreSQL 17';
  await writeFile(deployment, JSON.stringify(model));
  const report = path.join(dir, 'conflict.md');
  const review = await writeWalkthroughReview(manifestPath, path.join(dir, 'walkthrough/bridge-before-kafka.json'), report);
  assert.deepEqual(review.conflicts.map(item => item.entity), ['store']);
  assert.match(await readFile(report, 'utf8'), /Cross-view conflicts[\s\S]+Oracle RAC.*PostgreSQL 17/);
  await assert.rejects(generateDocuments({ manifestPath, outputDirectory: path.join(dir, 'draft') }), /PostgreSQL 17/);
});

test('owner consistency uses cross-view identities and ignores omitted owners', () => {
  const node = { entityId: 'shared', type: 'Container', label: 'Orders' };
  const diagrams = new Map([
    ['container', { nodes: [{ ...node, id: 'a', owner: 'Team A' }] }],
    ['deployment', { nodes: [{ ...node, id: 'b', owner: 'Team B' }] }],
    ['flow', { nodes: [{ ...node, id: 'c' }] }],
  ]);
  assert.deepEqual(findConflicts(diagrams).map(c => c.field), ['owner']);
  diagrams.get('deployment').nodes[0].owner = ' TEAM A ';
  assert.deepEqual(findConflicts(diagrams), []);
});
