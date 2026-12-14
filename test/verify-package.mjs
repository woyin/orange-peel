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
  const archive = execFileSync('npm', ['pack', '--silent', '--pack-destination', root], { encoding: 'utf8' }).trim();
  await writeFile(join(root, 'package.json'), '{"private":true}');
  run('npm', ['install', '--offline', '--no-audit', '--no-fund', `./${archive}`]);
  const bin = name => join(root, 'node_modules', '.bin', name);
  await writeFile(join(root, 'base.ts'), 'export const base = 1;');
  await writeFile(join(root, 'demo.test.ts'), 'import "./base.ts";');
  const scope = bin('orange-peel-scope');
  assert.equal(run(scope, ['affected', '--quiet', 'base.ts']), 'demo.test.ts\n');
  assert.throws(() => run(scope, ['affected', '--strict', 'gone.ts']), { status: 1 });
  assert.throws(() => run(scope, ['affected', '--depth', '0']), { status: 2 });
  run(bin('orange-peel'), ['--help']);
  const input = ['initialize', 'tools/list', 'tools/call'].map((method, i) => JSON.stringify({
    jsonrpc: '2.0', id: i + 1, method, params: i === 2 ? { name: 'index_overview', arguments: {} } : {},
  })).join('\n') + '\n';
  const messages = run(bin('orange-peel-mcp'), [], input).trim().split('\n').map(JSON.parse);
  const reply = id => messages.find(m => m.id === id).result;
  assert.equal(reply(1).serverInfo.version, version);
  assert.deepEqual(reply(2).tools.map(t => t.name).sort(), ['index_change_scope', 'index_deps', 'index_flow', 'index_folder', 'index_health', 'index_overview', 'index_refresh', 'index_refs', 'index_routes']);
  assert.match(reply(3).content[0].text, /2 files/);
  run('git', ['init', '-q']);
  await writeFile(join(root, '.gitignore'), 'node_modules/\n.pi/\n*.tgz\n');
  run('git', ['add', '-A']);
  run('git', ['-c', 'user.name=Package Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'baseline']);
  await rm(join(root, 'base.ts'));
  const report = JSON.parse(run(scope, ['impact', '--baseline', '--explain', '-j']));
  assert.deepEqual(report.baseline.evidence.paths[0].chain, ['demo.test.ts', 'base.ts']);
  assert.deepEqual(report.changeSet.deleted, ['base.ts']);
  console.log(`Verified pi-orange-peel@${version} on ${process.version}: offline install, CLI, MCP`);
} finally {
  await rm(root, { recursive: true, force: true });
}
