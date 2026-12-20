import { spawn } from "node:child_process";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import watch from "watch";

const projectDir = fileURLToPath(new URL("../", import.meta.url));

/** One active build plus at most one follow-up for changes received while it runs. */
export function createBuildQueue(build, onError = console.error) {
  let active = false;
  let pending = false;
  let stopped = false;

  async function run() {
    active = true;
    try {
      do {
        pending = false;
        try {
          await build();
        } catch (error) {
          onError(error);
        }
      } while (pending && !stopped);
    } finally {
      active = false;
    }
  }

  return {
    request() {
      if (stopped) return;
      pending = true;
      if (!active) return run();
    },
    stop() {
      stopped = true;
      pending = false;
    }
  };
}

/** Watch source files, never the type-only output written by the build itself. */
export async function watchFrontend({ projectDir, build, onError, interval }) {
  const webapp = join(projectDir, "webapp");
  const generated = join(webapp, "model/generated");
  const queue = createBuildQueue(build, onError);
  const monitor = await new Promise((resolve) => {
    watch.createMonitor(
      webapp,
      {
        interval,
        filter: (file) => file !== generated && !file.startsWith(`${generated}${sep}`)
      },
      resolve
    );
  });
  monitor.on("created", () => queue.request());
  monitor.on("changed", () => queue.request());
  monitor.on("removed", () => queue.request());
  queue.request();

  return {
    monitor,
    stop() {
      queue.stop();
      monitor.stop();
    }
  };
}

async function main() {
  let child;
  const watcher = await watchFrontend({
    projectDir,
    build: () =>
      new Promise((resolve, reject) => {
        child = spawn("npm", ["run", "build"], { cwd: projectDir, stdio: "inherit" });
        child.once("error", reject);
        child.once("exit", (code, signal) => {
          child = undefined;
          if (code === 0) resolve();
          else reject(new Error(`Frontend build failed (${signal ?? code}).`));
        });
      })
  });
  console.log(`Watching ${join(projectDir, "webapp")} (excluding generated contracts).`);
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      watcher.stop();
      child?.kill(signal);
    });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
