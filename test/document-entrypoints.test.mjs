import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, cp, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const entry = path.resolve('dist/index.js');
const load = async p => JSON.parse(await readFile(p, 'utf8'));
const brief = await load('examples/order-brief.json');
const config = path.resolve('examples/c4-architect.config.json');
const rules = path.resolve('examples/order-rules.json');
const visibleTools = ['analyze_architectural_boundaries', 'get_architecture_summary', 'query_architecture_graph',
  'compare_architecture_graphs', 'render_architecture_graph', 'render_c4_mermaid'];
const timeout = 90000;

async function workspace(t, client) {
  const dir = await mkdtemp(path.join(tmpdir(), 'c4 new user '));
  t.after(async () => {
    // Windows keeps the server's working directory locked until the child exits.
    try { await client?.close(); }
    finally { await rm(dir, { recursive: true, force: true }); }
  });
  const cli = (args, code = 0, input = '') => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], { cwd: dir, signal: t.signal });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', text => { stdout += text; });
    child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
    child.on('error', reject);
    child.on('close', actual => {
      try {
        assert.equal(actual, code, stderr || stdout.slice(0, 400));
        resolve({ result: stdout && JSON.parse(stdout), stderr });
      } catch (e) { reject(e); }
    });
    child.stdin.end(input);
  });
  return { dir, cli };
}

test('guided answers create an editable, reusable walkthrough with offline previews', { timeout }, async t => {
  const { dir, cli } = await workspace(t);
  const answers = [brief.system, brief.purpose, brief.actor, brief.action, brief.web, brief.service,
    brief.request, brief.feed, brief.event, brief.store, brief.record];
  const { result, stderr } = await cli(['document', '--out', 'draft'], 0, answers.join('\n') + '\n');
  assert.match(stderr, /What is the system called/);
  assert.equal(result.published, false);
  assert.equal(result.views, 3);
  assert.deepEqual(await load(path.join(dir, 'draft/brief.json')), brief);
  const { diagrams } = await load(result.page);
  assert.deepEqual(diagrams.map(d => d.c4Level), ['C4Context', 'C4Container', 'DataFlow']);
  assert.deepEqual(diagrams[2].relationships.slice(-2).map(({ from, to, label }) => [from, to, label]),
    [['feed', 'service', 'Shipment confirmed'], ['service', 'store', 'Order status']]);
  for (const dest of ['ado-wiki', 'confluence', 'notion']) {
    const folder = path.join(dir, 'draft', dest, '.attachments');
    const files = (await readdir(folder)).sort();
    assert.equal(files.length, 3);
    assert.deepEqual(await readFile(path.join(folder, files[2])), await readFile(path.join(dir, 'draft/03-DataFlow.png')));
  }
  await writeFile(path.join(dir, 'scenario.json'), JSON.stringify({ title: 'Move the feed',
    changes: [{ claim: 'feed', value: 'Integration bridge', reason: 'Bridge delivers events.' }] }));
  const changed = await cli(['review-walkthrough', result.manifest, 'scenario.json', '--out', 'impact.md']);
  assert.equal(changed.result.views.filter(view => view.status === 'review').length, 3);
  const rerun = await cli(['document', '--manifest', result.manifest, '--out', 'again']);
  assert.deepEqual((await load(rerun.result.page)).diagrams, diagrams);
  const duplicate = await cli(['document', '--brief', path.resolve('examples/order-brief.json'), '--out', 'draft'], 1);
  assert.match(duplicate.stderr, /already exists/);
  assert.match((await cli(['document', '--out', 'unfinished'], 1, 'Only a title\n')).stderr, /Incomplete answers/);
  assert.match((await cli(['document', '--out', 'wrong', '--example', '--brief', 'missing.json'], 1)).stderr, /Choose only one/);
  assert.deepEqual((await readdir(dir)).sort(), ['again', 'draft', 'impact.md', 'scenario.json']);
});

test('example generates all seven views without publishing or needing credentials', { timeout }, async t => {
  const { dir, cli } = await workspace(t);
  const { result } = await cli(['document', '--example', '--out', 'packet']);
  assert.equal(result.questions, 6);
  const document = await load(result.page);
  assert.deepEqual(document.diagrams.map(d => d.c4Level),
    ['C4Context', 'C4Container', 'DataFlow', 'C4Component', 'C4Code', 'C4Deployment', 'C4Landscape']);
  const files = await readdir(path.join(dir, 'packet'));
  for (const suffix of ['.drawio', '.html', '.png', '.svg']) assert.equal(files.filter(f => f.endsWith(suffix)).length, 7);
  const scenario = path.resolve('examples/three-tier-kafka-oracle/walkthrough/bridge-after-kafka.json');
  const review = await cli(['review-walkthrough', result.manifest, scenario, '--out', 'impact.md']);
  assert.equal(review.result.views.filter(v => v.status === 'review').length, 6);
  const edited = path.join(dir, 'packet/06-C4Deployment.json');
  const model = await load(edited);
  model.nodes.find(n => n.id === 'store').technology = 'PostgreSQL';
  await writeFile(edited, JSON.stringify(model));
  const conflict = await cli(['review-walkthrough', result.manifest, scenario, '--out', 'conflict.md'], 1);
  assert.equal(conflict.result.conflicts[0].field, 'technology');
  assert.match((await cli(['doctor', '--manifest', result.manifest], 1)).result.issues.join(), /PostgreSQL/);
});

test('doctor verifies the installed server and distinguishes a stale client from unknown visibility', { timeout }, async t => {
  const { cli } = await workspace(t);
  const { result } = await cli(['doctor', path.resolve('examples/order-service/src'), '--config', config]);
  assert.equal(result.serverVersion, (await load('package.json')).version);
  assert.equal(result.ok, true);
  assert.equal(result.client.checked, false);
  assert.equal(result.scan.counts.edges, 5);
  const { result: mismatch } = await cli(['doctor', '--expected-version', 'wrong', '--visible-tools', visibleTools.join(',')], 1);
  assert.equal(mismatch.client.checked, true);
  assert.equal(mismatch.client.missing.length, mismatch.toolCount - 6);
  assert.ok(mismatch.client.missing.includes('analyze_file_impact'));
  assert.match(mismatch.issues.join(), /Expected wrong/);
  assert.match((await cli(['doctor', 'missing-input'], 1)).result.issues.join(), /Cannot analyze/);
});

test('CLI and stdio agree on comparison safeguards, rule failures and document generation', { timeout }, async t => {
  const client = new Client({ name: 'architecture-review', version: '1' });
  const { dir, cli } = await workspace(t, client);
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry], cwd: dir }));
  const call = (name, args) => client.callTool({ name, arguments: args });
  const list = (await client.listTools()).tools.map(tool => tool.name).sort();
  const doctor = await call('diagnose_setup', { visibleTools: list });
  assert.equal(doctor.structuredContent.ok, true);
  assert.deepEqual(doctor.structuredContent.tools, list);
  const { feed, event, store, record, web, ...minimal } = brief;
  const docs = await call('generate_architecture_docs', { brief: minimal, outputDirectory: 'minimal' });
  assert.equal(docs.structuredContent.views, 3);
  const page = await load(docs.structuredContent.page);
  assert.deepEqual(page.diagrams[2].nodes.map(n => n.id), ['actor', 'service']);
  assert.ok((await call('generate_architecture_docs', { brief: { ...minimal, feed }, outputDirectory: 'invalid' })).isError);
  await cp('examples/order-service', dir, { recursive: true });
  const scan = async (file, ...extra) => cli(['analyze', 'src', '--out', file, '--summary', ...extra]);
  await scan('files.json');
  await scan('base.json', '--config', config);
  const compare = ['diff', 'files.json', 'base.json'];
  assert.match((await cli(compare, 1)).stderr, /mapping/);
  const diagnostic = await cli([...compare, '--allow-model-changes']);
  const pair = { beforePath: 'files.json', afterPath: 'base.json' };
  assert.ok((await call('compare_architecture_graphs', pair)).isError);
  const acknowledged = await call('compare_architecture_graphs', { ...pair, allowModelChanges: true });
  assert.deepEqual(JSON.parse(acknowledged.content[0].text), diagnostic.result);
  const run = async (file, code = 0) => cli(['check-rules', file, '--rules', rules, '--out', 'check.md'], code);
  assert.equal((await run('base.json')).result.status, 'passed');
  const file = path.join(dir, 'src/api/orderController.ts');
  await writeFile(file, 'import "@storage/orderRepository.js";\n' + await readFile(file, 'utf8'));
  await scan('head.json', '--config', config);
  const failed = await run('head.json', 1);
  const mcp = await call('check_architecture_rules', { graphPath: 'head.json', rulesPath: rules, outputPath: 'check.md' });
  assert.deepEqual(mcp.structuredContent, failed.result);
  const review = await cli(['review', 'base.json', 'head.json', '--rules', rules, '--out', 'pr.md'], 1);
  assert.equal(review.result.rules.status, 'failed');
  assert.match(await readFile(review.result.reportPath, 'utf8'), /orderController.ts:1/);
  assert.equal((await run('files.json', 2)).result.status, 'incomplete');
});
