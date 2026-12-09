import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { findRouteClients } from "../src/api-clients.ts";
import { ProjectIndexer } from "../src/indexer.ts";

async function project(t: TestContext, files: Record<string, string>): Promise<ProjectIndexer> {
  const root = await mkdtemp(path.join(tmpdir(), "orange-peel-api-clients-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [file, source] of Object.entries(files)) {
    await writeFile(path.join(root, file), source);
  }
  const indexer = new ProjectIndexer(root);
  await indexer.refresh();
  return indexer;
}

test("finds HTTP clients and reads methods from inline options", async t => {
  const indexer = await project(t, {
    "orders.ts": [
      '  fetch("/api/orders")',
      'fetch("/api/orders", {',
      '  headers: { method: "GET" },',
      '  "method": "post",',
      '})',
      'axios.post("/api/orders")',
      'axios({ method: "patch", url: "https://shop.example/api/orders?sort=asc#top" })',
      'api.delete("/api/orders")',
      '$fetch("/api/orders", { method: "PUT" })',
      'ky.head("/api/orders")',
      'http.options("/api/orders")',
      'client.get("/api/orders")',
      'request.put("/api/orders")',
      'fetch("/api/orders", { method: verb })',
      'fetch("/api/orders" + suffix)',
      'axios({ url: "/api/orders" + suffix })',
      'fetch(buildUrl("/api/orders"))',
    ].join("\n"),
  });
  const matches = await findRouteClients(indexer, "/api/orders");
  assert.deepEqual(matches.map(match => match.method), ["GET", "POST", "POST", "PATCH", "DELETE", "PUT", "HEAD", "OPTIONS", "GET", "PUT", undefined]);
  assert.deepEqual(matches[0], {
    file: "orders.ts", line: 1, kind: "http", method: "GET", rawUrl: "/api/orders", snippet: 'fetch("/api/orders")',
  });
  assert.equal(matches[3].rawUrl, "https://shop.example/api/orders?sort=asc#top");
  assert.deepEqual((await findRouteClients(indexer, "/api/orders", "post")).map(match => match.line), [2, 6]);
  assert.deepEqual((await findRouteClients(indexer, "/api/orders", "GET")).map(match => match.line), [1, 12]);
});

test("matches parameter segments on either side and preserves URL literals", async t => {
  const indexer = await project(t, {
    "users.js": [
      'fetch(`/api/users/${id}`)',
      'fetch(`https://example.test/api/users/${id ?? pick({ fallback: "a/b" })}?q=${x}#top`)',
      'fetch("/api/users/42?tab=info")',
      'fetch("/api/users/{slug}")',
      'fetch("/api/users")',
      'fetch("/api/users/42/details")',
      'fetch("/other/users/42")',
      'fetch("/api/v1/orders")',
      'fetch("/api/orders")',
    ].join("\n"),
  });
  for (const parameter of [":id", "{id}", "[id]", "<int:id>", "*"]) {
    const matches = await findRouteClients(indexer, `/api/users/${parameter}`, "GET");
    assert.deepEqual(matches.map(match => match.line), [1, 2, 3, 4], parameter);
    assert.equal(matches[0].rawUrl, "/api/users/${id}");
    assert.equal(matches[1].rawUrl, 'https://example.test/api/users/${id ?? pick({ fallback: "a/b" })}?q=${x}#top');
  }
  assert.deepEqual((await findRouteClients(indexer, "/api/users/7")).map(match => match.line), [1, 2, 4]);
  assert.deepEqual((await findRouteClients(indexer, "https://example.test/api/v1/orders?sort=asc#top")).map(match => match.line), [8]);
  assert.deepEqual(await findRouteClients(indexer, "/api/v2/orders"), []);
});

test("finds navigation in JSX, Vue and Svelte only for unfiltered or GET searches", async t => {
  const indexer = await project(t, {
    "links.tsx": [
      'const links = <><Link to="/orders"/><Link href="/orders"/>',
      '  <NavLink to={"/orders"}/><Link to={dynamic}/></>;',
      'router.push("/orders")',
      'router.replace("/orders")',
      'navigate("/orders")',
      'fetch("/orders", { method: "POST" })',
    ].join("\n"),
    "other.svelte": '<script>navigate("/orders")</script>',
    "page.vue": '<template><NuxtLink to="/orders" />\n<RouterLink to="/orders" /></template>',
  });
  const get = await findRouteClients(indexer, "/orders", "GET");
  assert.deepEqual(get.map(({ file, line, kind, method }) => [file, line, kind, method]), [
    ...[1, 2, 3, 4, 5].map(line => ["links.tsx", line, "navigation", undefined]),
    ["other.svelte", 1, "navigation", undefined],
    ["page.vue", 1, "navigation", undefined],
    ["page.vue", 2, "navigation", undefined],
  ]);
  assert.deepEqual((await findRouteClients(indexer, "/orders", "POST")).map(match => match.line), [6]);
  assert.equal((await findRouteClients(indexer, "/orders")).length, get.length + 1);
});

test("ignores comments, strings, test files and oversized files, then sorts and caps results", async t => {
  const indexer = await project(t, {
    "z.js": 'fetch("/orders")',
    "a.tsx": [
      '// fetch("/orders")',
      '/* axios.post("/orders")',
      '   router.push("/orders") */',
      'const code = `fetch("/orders")`;',
      'const moreCode = \'<Link to="/orders">\';',
      '  fetch(/* url */ "/orders"); fetch("/orders"); // ' + 'x'.repeat(145),
      'fetch("/orders?fresh")',
    ].join("\r\n"),
    "page.vue": '<!-- <Link to="/orders" /> -->',
    "a.test.ts": 'fetch("/orders")',
    "big.js": 'fetch("/orders");\n//' + 'x'.repeat(512 * 1024),
  });
  await writeFile(path.join(indexer.root, "unindexed.js"), 'fetch("/orders")');
  const matches = await findRouteClients(indexer, "/orders");
  assert.deepEqual(matches.map(match => [match.file, match.line, match.rawUrl]), [
    ["a.tsx", 6, "/orders"], ["a.tsx", 7, "/orders?fresh"], ["z.js", 1, "/orders"],
  ]);
  assert.equal(matches[0].snippet.length, 140);
  assert.ok(matches[0].snippet.startsWith("fetch("));
  assert.deepEqual(await findRouteClients(indexer, "/orders", undefined, 2), matches.slice(0, 2));
  assert.deepEqual(await findRouteClients(indexer, "/orders", undefined, 0), []);
});

test("caps unfiltered results at 25 by default", async t => {
  const indexer = await project(t, { "app.ts": 'fetch("/orders")\n'.repeat(30) });
  assert.equal((await findRouteClients(indexer, "/orders")).length, 25);
  assert.equal((await findRouteClients(indexer, "/orders", undefined, 30)).length, 30);
});
