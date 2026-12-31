import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { normPath, parseJsonAnswer, parsePiJsonl, sameSet } from './run-ablation.mjs';

const root = resolve(import.meta.dirname, '../..');
const original = '83b83dfb9bd85976db36ecc07a5a7a391ab1f997';
const native = 'c86cb1a49374cc7d41f464e5f4c192436c4dceca';
const studies = [
  ['cases', '8e0843ecb581de76614712a4a8bd3231241b02dc', '8e635bbe2c3ceb3d8c1cc3e6cdaa039cac49a522'],
  ['heldout', original, '6fb6f8fdc00eb181a4b1a1c785a317fc92edfbee'],
  ['routing', original, '7b98dd81f909d0bb0212e1e066a34b1096be481a'],
  ['map', native, '92a3496fb04a5f3f6695aebe5ecf2411f8a98935'],
  ['gated', native, '92c803831454840c2b33d661fcdce47348775f39'],
  ['gated', native, '8f88491a4acc7e6becc30dd94f741ae2c16ad5a2'],
];
const [study, ...versions] = studies[Number(process.env.OP_HELDOUT ?? 0)];
const heldout = study !== 'cases';
const cases = JSON.parse(readFileSync(new URL(`./oss-${study}.json`, import.meta.url), 'utf8'));
const read = (file) => readFileSync(file, 'utf8');

export function mutate(text, before, after) {
  if (text.split(before).length !== 2 || before === after) throw new Error('Expected a unique mutation site');
  return text.replace(before, () => after);
}

export function grade(kind, expected, answer, tree) {
  if (kind === 'repair') return !!expected && tree === expected;
  const obj = parseJsonAnswer(answer);
  if (kind === 'locate') return normPath(obj?.path) === expected[0] && obj?.line === expected[1];
  return kind === 'impact' && sameSet(obj?.paths, expected) && obj.paths.length === expected.length;
}

function digest(dir) {
  const hash = createHash('sha256');
  function visit(folder, prefix) {
    for (const file of readdirSync(folder, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!file.isFile() && !file.isDirectory()) throw new Error('Unexpected link or special file');
      const key = prefix + file.name;
      if (key === '.pi/cache/project-index.json') continue;
      const full = join(folder, file.name);
      if (file.isDirectory()) visit(full, key + '/');
      else hash.update(JSON.stringify([key, createHash('sha256').update(readFileSync(full)).digest('hex')]));
    }
  }
  visit(dir, '');
  return hash.digest('hex');
}

function snapshot(repo, sha, dest) {
  mkdirSync(dest);
  const archive = execFileSync('git', ['archive', '--format=tar', sha], { cwd: repo, maxBuffer: 64 << 20 });
  execFileSync('tar', ['-xf', '-'], { input: archive, cwd: dest });
  for (const f of readdirSync(dest, { recursive: true, withFileTypes: true })) {
    if (f.isSymbolicLink()) rmSync(join(f.parentPath, f.name));
  }
  return dest;
}

function prepare(work, sources, cli, c) {
  const name = c.repo.split('/')[1];
  const source = snapshot(join(sources, name), c.sha, join(work, name));
  const tree = digest(source);
  const line = ([file, marker]) => {
    const lines = read(join(source, file)).split('\n');
    const i = lines.findIndex((s) => s.includes(marker));
    if (i < 0) throw new Error(`Missing ${marker} in ${file}`);
    return i + 1;
  };
  const [target, before, after, symptom] = c.repair ?? [];
  const broken = target && mutate(read(join(source, target)), before, after);
  const tasks = c.impact.map((paths, i) => {
    const result = JSON.parse(
      execFileSync(process.execPath, [cli, 'affected', '--strict', '--json', ...paths], {
        cwd: source,
        encoding: 'utf8',
      }),
    );
    if (result.inputStatus !== 'indexed') throw new Error('Unindexed input');
    const expected = result.affectedTests.map((t) => t.path).sort();
    return {
      kind: 'impact',
      id: `${name}/impact-${i + 1}`,
      expected,
      prompt: `请只读分析 ${paths.join('、')} 同时改动时，按 Orange Peel 静态文件图，哪些测试文件直接或间接受影响？列出全部去重的相对路径。只输出 JSON {"paths":[...]}，没有候选时用空数组。`,
    };
  });
  const anchor = c.anchor && {
    file: c.anchor[0],
    line: line(c.anchor),
    included: tasks[0].expected.includes(c.anchor[0]),
  };
  const locations = heldout ? c.locate : [c.locate];
  locations.forEach(([question, file, marker], i) => tasks.push({
    kind: 'locate',
    id: name + '/locate' + (heldout ? `-${i+1}` : ''),
    expected: [file, line([file, marker])],
    prompt: `只读定位${question.replace(/^定位/, '')}。只输出 JSON {"path":"项目相对路径","line":从1开始的声明行号}。`,
  }));
  if (target) tasks.push({
    kind: 'repair',
    id: name + '/repair',
    expected: tree,
    prompt: `${symptom} 只修改一行生产源码，保留原有格式。不要改测试或其他文件。`,
  });
  rmSync(join(source, '.pi'), { force: true, recursive: true });
  return { source, tree, target, broken, tasks, anchor };
}

async function measure(work, model, project, task, version) {
  const cwd = mkdtempSync(join(work, 'trial-'));
  try {
    cpSync(project.source, cwd, { recursive: true });
    const edit = task.kind === 'repair';
    if (edit) writeFileSync(join(cwd, project.target), project.broken);
    if ((digest(cwd) === project.tree) === edit) throw new Error('Unexpected initial tree');
    const args = [
      '-p',
      '--mode',
      'json',
      '--no-session',
      '--no-extensions',
      '--no-mcp',
      '--no-skills',
      '--no-context-files',
      '--tools',
      'read,grep,find,ls,index_*' + (edit ? ',edit' : ''),
      '--thinking',
      'low',
      '--model',
      model,
      '-e',
      join(homedir(), '.pi/agent/extensions/gateways.ts'),
      '-e',
      join(homedir(), '.pi/agent/extensions/antigravity-preamble.ts'),
      '-e',
      join(work, version, 'index.ts'),
      task.prompt,
    ];
    const start = performance.now();
    const child = promisify(execFile)('pi', args, {
      cwd,
      timeout: 150000,
      killSignal: 'SIGKILL',
      maxBuffer: 32 << 20,
      env: { ...process.env, ORANGE_PEEL_CONTEXT: 'full' },
    });
    child.child.stdin.end();
    const result = await child.catch((e) => e);
    const ms = Math.round(performance.now() - start);
    const stdout = result.stdout || '';
    const stats = parsePiJsonl(stdout);
    const messages = stdout.split('\n').flatMap((line) => {
      try {
        const e = JSON.parse(line);
        return e.type === 'message_end' && e.message?.role === 'assistant' ? [e.message] : [];
      } catch {
        return [];
      }
    });
    const tokens = stats.totalContextTokens + stats.outputTokens;
    const indexed = existsSync(join(cwd, '.pi/cache/project-index.json'));
    const complete =
      !result.code &&
      !result.signal &&
      indexed &&
      tokens > 0 &&
      messages.at(-1)?.stopReason === 'stop' &&
      messages.every((m) => m.model === model.split('/').slice(1).join('/'));
    const finalTree = digest(cwd);
    const pass =
      complete && finalTree === project.tree && grade(task.kind, task.expected, stats.finalText, finalTree);
    return {
      id: task.id,
      version: version.slice(0, 7),
      pass,
      complete,
      tokens,
      ms,
      calls: stats.toolCount,
      tools: stats.toolCalls.map((t) => t.tool),
      ...(!pass
        ? {
            reason: !complete
              ? String(result.signal || result.code || messages.at(-1)?.stopReason || 'incomplete')
              : finalTree !== project.tree
                ? 'tree mismatch'
                : 'answer mismatch',
            answer: stats.finalText.slice(0, 500),
          }
        : {}),
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

async function main(sources, model, output, flag) {
  const reverse = flag === '--reverse';
  if (flag && !reverse) throw new Error('Expected --reverse');
  if (!sources || !model || (model !== '--check' && !output))
    throw new Error(
      'Usage: node run-oss.mjs <source-parent> --check | <source-parent> <provider/model> <new-output.json>',
    );
  const work = mkdtempSync(join(tmpdir(), 'op-oss-'));
  try {
    for (const version of versions) {
      // Rejected prompts live only as experimental patches, so fresh clones can replay them.
      const patch = version === versions[1] && ['heldout', 'routing'].includes(study);
      const ext = snapshot(root, patch ? original : version, join(work, version));
      if (patch) execFileSync('git', ['apply', '--no-index', join(import.meta.dirname, `${study}.patch`)], {cwd:ext});
      symlinkSync(join(root, 'node_modules'), join(ext, 'node_modules'), 'dir');
    }
    const projects = cases.map((c) =>
      prepare(work, sources, join(work, versions[0], 'scripts/check-change-scope.mjs'), c),
    );
    const plan = projects.map(({ tasks, anchor }, i) => ({
      repo: cases[i].repo,
      sha: cases[i].sha,
      anchor,
      tasks,
    }));
    for (const p of plan)
      console.log(
        p.repo,
        p.tasks.slice(0, 2).map((t) => t.expected.length),
        p.anchor,
      );

    // The two revisions in this study must agree on the static reference set.
    for (const [i, project] of projects.entries()) {
      for (const [j, paths] of cases[i].impact.entries()) {
        const cli = join(work, versions[1], 'scripts/check-change-scope.mjs');
        const other = JSON.parse(
          execFileSync(process.execPath, [cli, 'affected', '--strict', '--json', ...paths], {
            cwd: project.source,
            encoding: 'utf8',
          }),
        );
        if (
          !sameSet(
            other.affectedTests.map((t) => t.path),
            project.tasks[j].expected,
          )
        )
          throw new Error(`Static reference differs for ${project.tasks[j].id}`);
      }
      rmSync(join(project.source, '.pi'), { force: true, recursive: true });
    }
    if (model === '--check') return;
    const runs = [];
    const save = () => JSON.stringify({ model, versions, reverse, plan, runs }, null, 2) + '\n';
    writeFileSync(output, save(), { flag: 'wx' });
    const queue = projects.flatMap((p, i) =>
      p.tasks.map((task, j) => [p, task, Boolean((i + j) % 2) !== reverse]),
    );
    const workers = await Promise.allSettled(
      Array.from({ length: 4 }, async () => {
        while (queue.length) {
          const [p, task, order] = queue.shift();
          for (const v of order ? [...versions].reverse() : versions) {
            const row = await measure(work, model, p, task, v);
            runs.push(row);
            writeFileSync(output, save());
            console.log(row.id, row.version, row.pass, row.tokens, row.calls, row.reason ?? '');
          }
        }
      }),
    );
    const failed = workers.find((w) => w.status === 'rejected');
    if (failed) throw failed.reason;
    if (runs.some((r) => !r.complete)) process.exitCode = 1;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function compare(a, b) {
  const { model, versions, plan } = a;
  if (
    a.reverse ||
    b.reverse !== true ||
    !model ||
    b.model !== model ||
    versions.length !== 2 ||
    JSON.stringify(versions) !== JSON.stringify(b.versions) ||
    !plan.length ||
    JSON.stringify(plan) !== JSON.stringify(b.plan)
  )
    throw new Error('Expected two opposite rounds with identical tasks, versions and model');
  const ids = plan.flatMap((p) => p.tasks.map((t) => t.id));
  const labels = versions.map((v) => v.slice(0, 7));
  for (const round of [a, b]) {
    const required = new Set(ids.flatMap((id) => labels.map((v) => id + '@' + v)));
    if (!ids.length || required.size !== ids.length * 2) throw new Error('Duplicate or empty plan');
    for (const r of round.runs) {
      if (
        !required.delete(r.id + '@' + r.version) ||
        r.complete !== true ||
        typeof r.pass !== 'boolean' ||
        ![r.ms, r.tokens, r.calls].every(Number.isSafeInteger) ||
        r.tokens <= 0 ||
        r.ms <= 0 ||
        r.calls < 0
      )
        throw new Error('Invalid run ' + r.id);
    }
    if (required.size) throw new Error('Missing runs');
  }
  const rows = [...a.runs, ...b.runs];
  const groups = new Set(['all', ...ids.flatMap((id) => [id.split('/')[0], id.split('/')[1].split('-')[0]])]);
  return Object.fromEntries(
    [...groups].map((group) => [
      group,
      labels.map((version) => {
        const subset = rows.filter(
          (r) =>
            r.version === version &&
            (group === 'all' || r.id.startsWith(group + '/') || r.id.split('/')[1].split('-')[0] === group),
        );
        const sum = (key) => subset.reduce((n, r) => n + r[key], 0);
        return {
          version,
          n: subset.length,
          passed: subset.filter((r) => r.pass).length,
          tokens: sum('tokens'),
          ms: sum('ms'),
          calls: sum('calls'),
        };
      }),
    ]),
  );
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv[2] === '--compare')
    console.log(
      JSON.stringify(compare(JSON.parse(read(process.argv[3])), JSON.parse(read(process.argv[4]))), null, 2),
    );
  else await main(...process.argv.slice(2));
}
