import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { ProjectIndexer } from "../src/indexer.ts";
import { rustImports } from "../src/rust-layout.ts";

test("Rust expands grouped use and pub use while ignoring comments and literals", () => {
  const source = `
/* /* use wrong::nested; */ mod missing; */
const DOC: &str = r#"mod false_positive; use wrong::string;"#;
pub(crate) mod outer;
pub use crate::{outer::{self, child::Action as Run}, other::*};
use self::inner::Function;
`;
  assert.deepEqual(rustImports(source), ["crate::other::*", "crate::outer", "crate::outer::child::Action", "mod outer", "self::inner::Function"]);
});

test("Cargo resolves inherited path dependencies and nested modules with custom crate roots", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "orange-peel-cargo-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sources = {
    "Cargo.toml": '[workspace]\nmembers = ["client", "shared"]\n[workspace.dependencies]\nshared-api = { path = "shared", package = "shared" }\n',
    "client/Cargo.toml": '[package]\nname = "client"\n[dependencies]\nshared-api = { workspace = true }\n',
    "client/src/main.rs": "use shared_api::widgets::{button::Button, self};\nuse unrelated::name;\n",
    "shared/Cargo.toml": '[package]\nname = "shared"\n[lib]\npath = "code/entry.rs"\n',
    "shared/code/entry.rs": "pub mod widgets;\npub mod common;\n",
    "shared/code/widgets.rs": "pub mod button;\n",
    "shared/code/widgets/button.rs": "use super::super::common::Helper;\npub struct Button;\n",
    "shared/code/common/mod.rs": "pub struct Helper;\n",
  };
  for (const [file, text] of Object.entries(sources)) {
    const absolute = path.join(root, file);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, text);
  }
  const index = new ProjectIndexer(root);
  await index.refresh();
  assert.deepEqual(index.getDependencies("client/src/main.rs", "imports").resolvedImports,
    ["shared/code/widgets.rs", "shared/code/widgets/button.rs"]);
  assert.deepEqual(index.getDependencies("shared/code/widgets/button.rs", "imports").resolvedImports,
    ["shared/code/common/mod.rs"]);
  assert.deepEqual(index.getDependencies("shared/code/common/mod.rs", "importedBy").importedBy,
    ["shared/code/entry.rs", "shared/code/widgets/button.rs"]);
});
