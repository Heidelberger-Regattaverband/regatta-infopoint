import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { synchronizeTypes } from "../scripts/generate-types.mjs";

test("contract verification detects missing, changed, and obsolete files without modifying them", async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "regatta-types-test-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const source = join(temporary, "source");
  const destination = join(temporary, "destination");
  await mkdir(join(source, "rest"), { recursive: true });
  await mkdir(join(destination, "rest"), { recursive: true });
  await writeFile(join(source, "rest/Changed.ts"), "export type Changed={id:number};");
  await writeFile(join(source, "rest/Missing.ts"), "export type Missing=string;");
  const stale = "export type Changed = { id: string };\n";
  await writeFile(join(destination, "rest/Changed.ts"), stale);
  await writeFile(join(destination, "rest/Obsolete.ts"), "export type Obsolete = string;\n");
  await writeFile(join(destination, "README.md"), "Not a contract.\n");

  const verified = await synchronizeTypes(source, destination, true);
  assert.equal(verified.count, 2);
  assert.deepEqual(verified.changes, ["rest/Changed.ts", "rest/Missing.ts", "rest/Obsolete.ts (obsolete)"]);
  assert.equal(await readFile(join(destination, "rest/Changed.ts"), "utf8"), stale);
  assert.deepEqual(await readdir(join(destination, "rest")), ["Changed.ts", "Obsolete.ts"]);

  const generated = await synchronizeTypes(source, destination, false);
  assert.deepEqual(generated, verified);
  assert.equal(await readFile(join(destination, "rest/Changed.ts"), "utf8"), "export type Changed = { id: number };\n");
  assert.equal(await readFile(join(destination, "rest/Missing.ts"), "utf8"), "export type Missing = string;\n");
  assert.deepEqual(await readdir(join(destination, "rest")), ["Changed.ts", "Missing.ts"]);
  assert.equal(await readFile(join(destination, "README.md"), "utf8"), "Not a contract.\n");
  assert.deepEqual(await synchronizeTypes(source, destination, true), { count: 2, changes: [] });
});

test("empty generation cannot remove existing contracts", async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), "regatta-types-test-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const source = join(temporary, "source");
  const destination = join(temporary, "destination");
  await mkdir(source);
  await mkdir(destination);
  await writeFile(join(destination, "Existing.ts"), "export type Existing = string;\n");
  await assert.rejects(synchronizeTypes(source, destination, false), /exported no TypeScript contracts/);
  assert.deepEqual(await readdir(destination), ["Existing.ts"]);
});
