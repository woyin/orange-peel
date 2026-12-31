import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = await mkdtemp(join(tmpdir(), 'orange-release-'));
const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const run = (cmd, args, input) => execFileSync(cmd, args, {
  cwd: root, encoding: 'utf8', timeout: 30000, input, stdio: ['pipe', 'pipe', 'pipe'],
});
try {
  const npm = process.env.npm_execpath;
  assert.ok(npm, 'Run via npm run test:package');
  const archive = execFileSync(process.execPath, [npm, 'pack', '--silent', '--pack-destination', root], { encoding: 'utf8' }).trim();
  await writeFile(join(root, 'package.json'), '{"private":true}');
  run(process.execPath, [npm, 'install', '--offline', '--no-audit', '--no-fund', `./${archive}`]);
  const installed = join(root, 'node_modules', 'pi-orange-peel');
  const { bin } = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'));
  const skill = await readFile(join(installed, 'skills', 'orange-peel-verify', 'SKILL.md'), 'utf8');
  assert.match(skill, /scripts\/verify-impact\.mjs/);
  const cli = (name, args, input) => process.platform === 'win32'
    ? run(process.execPath, [join(installed, bin[name]), ...args], input)
    : run(join(root, 'node_modules', '.bin', name), args, input);
  await writeFile(join(root, 'base.ts'), 'export const base = 1;');
  await writeFile(join(root, 'demo.test.ts'), 'import "./base.ts";');
  const scope = 'orange-peel-scope';
  assert.equal(cli(scope, ['affected', '--quiet', 'base.ts']), 'demo.test.ts\n');
  await writeFile(join(root, 'tests.json'), '["demo.test.ts"]');
  const map = run(process.execPath, [join(installed, 'scripts', 'v8-test-map.mjs'), 'tests.json', 'missing-coverage']);
  assert.deepEqual(JSON.parse(map), {});
  await writeFile(join(root, 'coverage.json'), map);
  const selected = JSON.parse(cli(scope, ['affected', '--json', '--test-list', 'tests.json', '--coverage-map', 'coverage.json', 'base.ts']));
  assert.deepEqual(selected.runnableTests, ['demo.test.ts']);
  assert.deepEqual(selected.unmeasuredTests, ['demo.test.ts']);
  assert.deepEqual(selected.coverageOrder, selected.runnableTests);
  assert.equal(selected.coverageStatus, 'unverified');
  run(process.execPath, [join(installed, 'scripts', 'refresh-coverage.mjs'), 'tests.json', 'snapshot.json', '--', process.execPath]);
  const refreshed = JSON.parse(cli(scope, ['affected', '--json', '--test-list', 'tests.json', '--coverage-map', 'snapshot.json', '--coverage-function', 'absent', 'base.ts']));
  assert.equal(refreshed.coverageStatus, 'fresh');
  assert.deepEqual(refreshed.functionHits, []);
  assert.deepEqual(refreshed.coverageOrder, selected.runnableTests);
  assert.throws(() => cli(scope, ['affected', '--strict', 'gone.ts']), { status: 1 });
  assert.throws(() => cli(scope, ['affected', '--depth', '0']), { status: 2 });
  cli('orange-peel', ['--help']);
  const input = ['initialize', 'tools/list', 'tools/call'].map((method, i) => JSON.stringify({
    jsonrpc: '2.0', id: i + 1, method, params: i === 2 ? { name: 'index_overview', arguments: {} } : {},
  })).join('\n') + '\n';
  const messages = cli('orange-peel-mcp', [], input).trim().split('\n').map(JSON.parse);
  const reply = id => messages.find(m => m.id === id).result;
  assert.equal(reply(1).serverInfo.version, version);
  assert.deepEqual(reply(2).tools.map(t => t.name).sort(), ['index_change_scope', 'index_deps', 'index_flow', 'index_folder', 'index_health', 'index_history', 'index_impact', 'index_overview', 'index_refresh', 'index_refs', 'index_routes', 'index_search']);
  assert.match(reply(3).content[0].text, /2 files/);
  run('git', ['init', '-q']);
  await writeFile(join(root, '.gitignore'), 'node_modules/\n.pi/\n*.tgz\n');
  run('git', ['add', '-A']);
  run('git', ['-c', 'user.name=Package Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'baseline']);
  await writeFile(join(root, 'base.ts'), 'export const base = 2;');
  run('git', ['add', '-A']);
  run('git', ['-c', 'user.name=Package Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'touch base']);
  await writeFile(join(root, 'extra.test.ts'), 'import "./base.ts";');
  const mcpCalls = [
    ['index_search', { query: 'base' }],
    ['index_search', { query: 'base', limit: 1 }],
    ['index_impact', { paths: ['base.ts'], explain: true, limit: 1 }],
    ['index_history', { path: 'base.ts' }],
    ['index_history', { path: 'base.ts', limit: 1 }],
    ['index_change_scope', { path: 'base.ts', detail: 'summary' }],
    ['index_change_scope', { path: 'base.ts', detail: 'standard' }],
  ];
  const agentInput = [
    JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} }),
    ...mcpCalls.map(([name, args], i) => JSON.stringify({
      jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name, arguments: args },
    })),
  ].join('\n') + '\n';
  const agentMessages = cli('orange-peel-mcp', [], agentInput).trim().split('\n').map(JSON.parse);
  const agentText = id => agentMessages.find(m => m.id === id).result.content[0].text;
  const searchAll = JSON.parse(agentText(1));
  const searchPage = JSON.parse(agentText(2));
  assert.ok(searchAll.totalMatches >= 2);
  assert.equal(searchPage.results.length, 1);
  assert.equal(searchPage.matchesTruncated, true);
  const impact = JSON.parse(agentText(3));
  assert.equal(impact.mode, 'paths');
  assert.equal(impact.limit, 1);
  assert.equal(impact.affectedTests.length, 1);
  assert.equal(impact.counts.affectedTests, 2);
  assert.equal(impact.truncated, true);
  const historyAll = JSON.parse(agentText(4));
  const historyPage = JSON.parse(agentText(5));
  assert.equal(historyAll.commitCount, 2);
  assert.equal(historyAll.truncated, false);
  assert.ok(historyAll.coChanges.some(row => row.path === 'demo.test.ts'));
  assert.equal(historyPage.commitCount, 1);
  assert.equal(historyPage.truncated, true);
  const scopeSummary = JSON.parse(agentText(6));
  const scopeStandard = JSON.parse(agentText(7));
  assert.equal(scopeSummary.detail, 'summary');
  assert.equal(scopeStandard.detail, 'standard');
  assert.equal(scopeSummary.status, 'matched');
  assert.equal(scopeStandard.status, 'matched');
  assert.equal(scopeSummary.candidates.items[0].evidence, undefined);
  assert.ok(Array.isArray(scopeStandard.candidates.items[0].evidence));
  await rm(join(root, 'extra.test.ts'));
  await rm(join(root, 'base.ts'));
  const report = JSON.parse(cli(scope, ['impact', '--baseline', '--explain', '-j']));
  assert.deepEqual(report.baseline.evidence.paths[0].chain, ['demo.test.ts', 'base.ts']);
  assert.deepEqual(report.changeSet.deleted, ['base.ts']);
  console.log(`Verified pi-orange-peel@${version} on ${process.version}: offline install, CLI, MCP`);
} finally {
  await rm(root, { recursive: true, force: true });
}
