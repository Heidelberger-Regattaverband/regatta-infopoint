import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import * as prettier from "prettier";

const root = fileURLToPath(new URL("../../", import.meta.url));

async function typesIn(directory) {
  const files = [];
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return files;
    throw error;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await typesIn(path)));
    else if (entry.name.endsWith(".ts")) files.push(path);
  }
  return files.sort();
}

// Export the synchronizer so missing/changed/obsolete contracts can be tested in
// isolated directories without invoking Cargo or touching application sources.
export async function synchronizeTypes(source, destination, check) {
  const generated = await typesIn(source);
  if (generated.length === 0) throw new Error("Rust exported no TypeScript contracts.");
  const existing = new Set((await typesIn(destination)).map((path) => relative(destination, path)));
  const changes = [];
  const options = await prettier.resolveConfig(join(root, "ui5/.prettierrc.json"));
  for (const path of generated) {
    const name = relative(source, path);
    const target = join(destination, name);
    const content = await prettier.format(await readFile(path, "utf8"), { ...options, filepath: target });
    const current = existing.has(name) ? await readFile(target, "utf8") : undefined;
    existing.delete(name);
    if (current === content) continue;
    changes.push(name);
    if (!check) {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content);
    }
  }
  // This directory is generator-owned. Remove only obsolete .ts contracts, not other files.
  for (const name of existing) {
    changes.push(`${name} (obsolete)`);
    if (!check) await rm(join(destination, name));
  }
  return { count: generated.length, changes };
}

async function generate() {
  const destination = join(root, "ui5/webapp/model/generated");
  const check = process.argv.includes("--check");
  const temporary = await mkdtemp(join(tmpdir(), "regatta-types-"));
  try {
    const result = spawnSync(
      "cargo",
      ["test", "--locked", "-p", "db", "-p", "aquarius", "-p", "infoportal", "export_bindings"],
      {
        cwd: root,
        stdio: "inherit",
        env: { ...process.env, TS_RS_EXPORT_DIR: temporary, TS_RS_LARGE_INT: "number" }
      }
    );
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Rust type generation failed (${result.status}).`);

    const { count, changes } = await synchronizeTypes(temporary, destination, check);
    if (check && changes.length > 0) {
      console.error(`Stale Rust contracts; run npm run generate:types:\n${changes.join("\n")}`);
      process.exitCode = 1;
    } else {
      console.log(`${count} Rust contracts ${check ? "verified" : "generated"}.`);
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await generate();
