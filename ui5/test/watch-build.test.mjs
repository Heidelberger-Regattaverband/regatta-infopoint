import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { synchronizeTypes } from "../scripts/generate-types.mjs";
import { createBuildQueue, watchFrontend } from "../scripts/watch-build.mjs";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

test("watch builds serialize and coalesce changes received during an active build", async () => {
  const finishes = [deferred(), deferred(), deferred()];
  const starts = [deferred(), deferred(), deferred()];
  let builds = 0;
  let active = 0;
  let maximum = 0;
  const queue = createBuildQueue(async () => {
    const index = builds++;
    active++;
    maximum = Math.max(maximum, active);
    starts[index].resolve();
    await finishes[index].promise;
    active--;
  }, assert.fail);

  const running = queue.request();
  queue.request();
  queue.request();
  queue.request();
  assert.equal(builds, 1);
  finishes[0].resolve();
  await starts[1].promise;
  assert.equal(builds, 2, "a burst becomes one follow-up build");
  assert.equal(maximum, 1);
  finishes[1].resolve();
  await running;
  assert.equal(builds, 2);

  const next = queue.request();
  await starts[2].promise;
  finishes[2].resolve();
  await next;
  assert.equal(builds, 3, "a later edit still rebuilds after the queue becomes idle");
  assert.equal(maximum, 1);
});

test("a failed watch build reports its error and preserves queued and later rebuilds", async () => {
  const first = deferred();
  const second = deferred();
  const secondStarted = deferred();
  const errors = [];
  let builds = 0;
  const queue = createBuildQueue(
    async () => {
      builds++;
      if (builds === 1) await first.promise;
      if (builds === 2) {
        secondStarted.resolve();
        await second.promise;
      }
    },
    (error) => errors.push(error)
  );
  const failure = new Error("Build failed");
  const running = queue.request();
  queue.request();
  first.reject(failure);
  await secondStarted.promise;
  assert.deepEqual(errors, [failure]);
  second.resolve();
  await running;
  await queue.request();
  assert.equal(builds, 3);
});

test("stopping the watch queue drops follow-up work and ignores further requests", async () => {
  const finish = deferred();
  let builds = 0;
  const queue = createBuildQueue(async () => {
    builds++;
    await finish.promise;
  }, assert.fail);
  const running = queue.request();
  queue.request();
  queue.stop();
  finish.resolve();
  await running;
  await queue.request();
  assert.equal(builds, 1);
});

test(
  "actual watch mode ignores regenerated, created, and removed contracts but rebuilds source edits",
  {
    timeout: 10000
  },
  async (t) => {
    const projectDir = await mkdtemp(join(tmpdir(), "regatta-watch-test-"));
    const webapp = join(projectDir, "webapp");
    const generated = join(webapp, "model/generated");
    const source = join(projectDir, "exported");
    const controller = join(webapp, "controller.ts");
    const output = join(projectDir, "dist/build.txt");
    const initial = deferred();
    let watcher;
    t.after(async () => {
      watcher?.stop();
      await rm(projectDir, { recursive: true, force: true });
    });
    await mkdir(generated, { recursive: true });
    await mkdir(source);
    await mkdir(join(projectDir, "dist"));
    await writeFile(controller, "export const value = 1;\n");
    for (const name of ["First", "Second"]) {
      await writeFile(join(source, `${name}.ts`), `export type ${name} = { id: number };\n`);
      await writeFile(join(generated, `${name}.ts`), `export type ${name} = { id: string };\n`);
    }
    let builds = 0;
    const errors = [];
    watcher = await watchFrontend({
      projectDir,
      interval: 0.02,
      build: async () => {
        builds++;
        await synchronizeTypes(source, generated, false);
        await writeFile(output, `Completed build ${builds}\n`);
        initial.resolve();
      },
      onError: (error) => {
        errors.push(error);
        initial.reject(error);
      }
    });
    const events = [];
    watcher.monitor.on("changed", (file) => events.push(file));
    await initial.promise;
    assert.equal(
      Object.keys(watcher.monitor.files).some((file) => file === generated || file.startsWith(`${generated}${sep}`)),
      false,
      "generated contracts are excluded from the actual watched file set"
    );
    await writeFile(join(generated, "New.ts"), "export type New = string;\n");
    await rm(join(generated, "First.ts"));
    // Observe several polling cycles: generated-only changes must not start another build.
    await delay(150);
    assert.equal(builds, 1);
    assert.deepEqual(events, []);

    const changed = once(watcher.monitor, "changed");
    await writeFile(controller, "export const value = 2;\n");
    assert.equal((await changed)[0], controller);
    await delay(150);
    assert.equal(builds, 2);
    assert.equal(await readFile(output, "utf8"), "Completed build 2\n");

    // A neighboring source with a similar name is not part of the excluded directory.
    const sibling = join(webapp, "model/generated-extra.ts");
    const created = once(watcher.monitor, "created");
    await writeFile(sibling, "export const value = 3;\n");
    assert.equal((await created)[0], sibling);
    await delay(150);
    assert.equal(builds, 3);
    const removed = once(watcher.monitor, "removed");
    await rm(sibling);
    assert.equal((await removed)[0], sibling);
    await delay(150);
    assert.equal(builds, 4);
    assert.equal(await readFile(output, "utf8"), "Completed build 4\n");
    assert.deepEqual(errors, []);
  }
);
