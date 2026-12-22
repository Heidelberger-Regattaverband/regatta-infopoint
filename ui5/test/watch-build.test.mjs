import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { synchronizeTypes } from "../scripts/generate-types.mjs";

const require = createRequire(import.meta.url);

// Exercise the configured standard CLI with mock builds, never real application assets.
for (const backend of ["polling", "native"]) {
  test(
    `onchange ignores generated/metadata/directory events and queues source builds without overlap (${backend})`,
    {
      timeout: 15000
    },
    async (t) => {
      const { scripts } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
      const [command, ...args] = scripts.watch.match(/"[^"]*"|\S+/g).map((arg) => arg.replace(/^"|"$/g, ""));
      assert.equal(command, "onchange");
      assert.ok(args.includes("--initial"));
      assert.ok(args.includes("--verbose"));
      assert.deepEqual(
        args.flatMap((arg, index) => (arg === "--filter" ? [args[index + 1]] : [])),
        ["add", "change", "unlink"]
      );
      assert.equal(args[args.indexOf("--await-write-finish") + 1], "300");
      assert.equal(args[args.indexOf("--jobs") + 1], "1");
      const separator = args.indexOf("--");
      assert.deepEqual(args.slice(separator + 1), ["npm", "run", "build"]);

      const projectDir = await mkdtemp(join(tmpdir(), "regatta-onchange-test-"));
      const generated = join(projectDir, "webapp/model/generated");
      const source = join(projectDir, "exported");
      const controller = join(projectDir, "webapp/controller.ts");
      const helper = join(projectDir, "webapp/helper.ts");
      const extra = join(projectDir, "webapp/extra.ts");
      const mock = join(projectDir, "mock-build.cjs");
      let watcher;
      let phase = "initial startup";
      let output = "";
      let completed = false;
      t.after(async () => {
        if (!completed) t.diagnostic(`${phase}\n${output}`);
        if (watcher?.exitCode === null && watcher?.signalCode === null) {
          const exited = once(watcher, "exit");
          // The detached process group contains only this test's CLI and mock builds.
          process.kill(-watcher.pid, "SIGTERM");
          await exited;
        }
        await rm(projectDir, { recursive: true, force: true });
      });
      await mkdir(generated, { recursive: true });
      await mkdir(source);
      await mkdir(join(projectDir, "dist"));
      await mkdir(join(projectDir, "control"));
      await writeFile(controller, "controller 1\n");
      await writeFile(helper, "helper 1\n");
      await writeFile(extra, "extra 1\n");
      for (const name of ["First", "Second"]) {
        await writeFile(join(source, `${name}.ts`), `export type ${name} = { id: number };\n`);
        await writeFile(join(generated, `${name}.ts`), `export type ${name} = { id: string };\n`);
      }
      await writeFile(
        mock,
        `
    const fs = require("node:fs");
    const control = "control/" + process.pid;
    fs.watchFile(control, { interval: 20 }, (current) => {
      if (current.nlink === 0) return;
      fs.unwatchFile(control);
      const code = fs.readFileSync(control, "utf8").trim() === "fail" ? 1 : 0;
      if (code === 0) {
        fs.writeFileSync("dist/result.txt", fs.readFileSync("webapp/controller.ts", "utf8") + fs.readFileSync("webapp/helper.ts", "utf8") + fs.readFileSync("webapp/extra.ts", "utf8"));
      }
      fs.writeFileSync("webapp/.DS_Store", "metadata from build " + process.pid);
      fs.writeSync(1, JSON.stringify({ event: "end", pid: process.pid, code }) + "\\n");
      process.exit(code);
    });
    fs.writeSync(1, JSON.stringify({ event: "start", pid: process.pid }) + "\\n");
  `
      );

      const events = new EventEmitter();
      const starts = [];
      const active = new Set();
      let maximum = 0;
      const initialized = Promise.all([once(events, "start"), once(events, "ready")]);
      watcher = spawn(
        process.execPath,
        [
          require.resolve("onchange/dist/bin.js"),
          ...args.slice(0, separator),
          ...(backend === "polling" ? ["--poll", "20"] : []),
          "--",
          process.execPath,
          mock
        ],
        { cwd: projectDir, detached: true, stdio: ["ignore", "pipe", "pipe"] }
      );
      let pending = "";
      watcher.stderr.on("data", (chunk) => {
        output += chunk.toString();
      });
      watcher.stdout.on("data", (chunk) => {
        output += chunk.toString();
        pending += chunk.toString();
        const lines = pending.split("\n");
        pending = lines.pop();
        for (const line of lines) {
          if (line.includes("watcher ready")) events.emit("ready");
          if (line.startsWith("{")) {
            const message = JSON.parse(line);
            if (message.event === "start") {
              starts.push(message.pid);
              active.add(message.pid);
              maximum = Math.max(maximum, active.size);
            } else active.delete(message.pid);
            events.emit(message.event, message);
          }
          const change = line.match(/^onchange: (.*): change$/);
          if (change) events.emit("change", change[1]);
        }
      });
      await initialized;
      phase = "generated changes";
      assert.equal((await synchronizeTypes(source, generated, false)).changes.length, 2);
      await writeFile(join(generated, "New.ts"), "export type New = string;\n");
      await rm(join(generated, "First.ts"));
      await mkdir(join(projectDir, "webapp/empty-folder"));
      await mkdir(join(generated, "new-contracts"));
      await writeFile(join(generated, "new-contracts/Nested.ts"), "export type Nested = string;\n");
      await writeFile(join(projectDir, "webapp/.DS_Store"), "metadata 1\n");
      const initialFinished = once(events, "end");
      await writeFile(join(projectDir, "control", String(starts[0])), "finish\n");
      await initialFinished;
      // Observe several polling cycles: none of these changes may queue another build.
      await delay(backend === "native" ? 1200 : 200);
      assert.equal(starts.length, 1);
      await writeFile(join(projectDir, "webapp/.DS_Store"), "metadata 2\n");
      await rmdir(join(projectDir, "webapp/empty-folder"));
      await delay(backend === "native" ? 1200 : 200);
      assert.equal(starts.length, 1);
      await rm(join(projectDir, "webapp/.DS_Store"));

      phase = "source changes";
      const secondStarted = once(events, "start");
      await writeFile(controller, "controller 2\n");
      await secondStarted;
      phase = "queued changes";
      const queuedChanges = new Promise((resolve) => {
        const remaining = new Set(["webapp/helper.ts", "webapp/extra.ts"]);
        const listener = (file) => {
          remaining.delete(file);
          if (remaining.size === 0) {
            events.off("change", listener);
            resolve();
          }
        };
        events.on("change", listener);
      });
      await Promise.all([writeFile(helper, "helper 2\n"), writeFile(extra, "extra 2\n")]);
      await queuedChanges;
      phase = "failed build and queued builds";
      assert.equal(starts.length, 2, "source edits queue while the current build is active");

      // A failed build must still release the single execution slot for queued work.
      const failed = once(events, "end");
      const thirdStarted = once(events, "start");
      await writeFile(join(projectDir, "control", String(starts[1])), "fail\n");
      assert.equal((await failed)[0].code, 1);
      await thirdStarted;
      const thirdFinished = once(events, "end");
      const fourthStarted = once(events, "start");
      await writeFile(join(projectDir, "control", String(starts[2])), "finish\n");
      await thirdFinished;
      await fourthStarted;
      const fourthFinished = once(events, "end");
      await writeFile(join(projectDir, "control", String(starts[3])), "finish\n");
      await fourthFinished;
      await delay(backend === "native" ? 1200 : 200);
      assert.equal(starts.length, 4);
      assert.equal(maximum, 1);
      assert.equal(active.size, 0);
      assert.equal(await readFile(join(projectDir, "dist/result.txt"), "utf8"), "controller 2\nhelper 2\nextra 2\n");
      completed = true;
    }
  );
}

test("VS Code watch task tracks onchange build completion, including failed builds", async () => {
  const { tasks } = JSON.parse(await readFile(new URL("../../.vscode/tasks.json", import.meta.url), "utf8"));
  const task = tasks.find(({ label }) => label === "watch");
  assert.ok(task);
  assert.equal(task.type, "npm");
  assert.equal(task.script, "watch");
  assert.equal(task.path, "ui5");
  assert.equal(task.runOptions.instanceLimit, 1);
  assert.equal(task.isBackground, true);
  const [matcher] = task.problemMatcher;
  assert.equal(matcher.base, "$tsc");
  assert.deepEqual(matcher.fileLocation, ["relative", "${workspaceFolder}/ui5"]);
  assert.equal(matcher.background.activeOnStart, true);
  const begins = new RegExp(matcher.background.beginsPattern);
  const ends = new RegExp(matcher.background.endsPattern);
  assert.ok(begins.test('onchange: executing command "npm run build"'));
  for (const line of [
    "onchange: command completed with 0",
    "onchange: command completed with 1",
    "onchange: command exited with SIGTERM"
  ]) {
    assert.ok(ends.test(line), line);
  }
  assert.equal(ends.test("onchange: watcher ready"), false);
});
