import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ProjectIndexer } from '../src/indexer.ts';
import { findAffectedTests } from '../src/affected-tests.ts';
import { analyzeChangeImpact } from '../src/change-impact.ts';
import { analyzeDiffImpact } from '../src/diff-impact.ts';

for (const [target, spec, source, caller, unrelated] of [
  ['args.go', 'args_test.go', 'package cobra\nfunc minimum() int {return 1}', 'package cobra\nfunc TestArgs(){ minimum() }', 'package cobra\nfunc TestArgs(){ /* minimum() */ }'],
  ['Policy.java', 'PolicyTest.java', 'package demo; class Policy {static int value(){return 1;}}', 'package demo; class PolicyTest {int n = Policy.value();}', 'package demo; class PolicyTest {String s = "Policy.value()";}'],
]) {
  test(`same-package impact ${target} survives reload and drops stale edges`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'op-local-'));
    t.after(() => rm(root, {recursive:true,force:true}));
    await writeFile(join(root,target),source);
    await writeFile(join(root,spec),caller);
    const x = new ProjectIndexer(root);
    const result = await findAffectedTests(x,[target],{explain:true});
    assert.deepEqual(result.affectedTests,[{path:spec,hop:1,via:[target,spec]}]);
    const y = new ProjectIndexer(root);
    await y.loadCache();
    assert.equal(analyzeChangeImpact(y,target).impactedTestCount,1);
    await writeFile(join(root,spec),unrelated);
    await y.updateFile(join(root,spec));
    assert.equal(analyzeChangeImpact(y,target).impactedTestCount,0);
  });
}

test('inline Rust tests remain production dependencies and are reported at their true hop', async t => {
  const root = await mkdtemp(join(tmpdir(),'op-inline-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(join(root,'lib.rs'),'mod util;\n#[test] fn smoke(){ util::go() }');
  await writeFile(join(root,'util.rs'),'pub fn go(){}');
  const x = new ProjectIndexer(root);
  const item = {path:'lib.rs',hop:0,inline:true};
  assert.deepEqual((await findAffectedTests(x,['lib.rs'])).affectedTests,[item]);
  assert.deepEqual(analyzeChangeImpact(x,'lib.rs').impactedTests,[item]);
  assert.deepEqual((await analyzeDiffImpact(x,['lib.rs'])).impactedTests,[item]);
  const impact = analyzeChangeImpact(x,'util.rs');
  assert.ok(impact.directProduction.includes('lib.rs'));
  assert.deepEqual(impact.impactedTests,[{...item,hop:1}]);
});
