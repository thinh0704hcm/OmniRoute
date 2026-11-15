import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import test from "node:test";

const helper = path.resolve(import.meta.dirname, "../../scripts/ops/oracle-deploy-remote.sh");

test("deployment SQLite operations preserve root-only WAL files and back up committed WAL rows", async (t) => {
  if (spawnSync("sudo", ["-n", "true"]).status !== 0) {
    t.skip("root-owned SQLite fixture requires passwordless sudo");
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oracle-sqlite-'quoted path-"));
  const data = path.join(dir, "data");
  const repo = path.join(dir, "repo");
  fs.mkdirSync(data);
  fs.mkdirSync(path.join(repo, "contrib/vps"), { recursive: true });
  for (const name of ["compose.yaml", "compose.oracle.yaml", "compose.canary.yaml", ".env"]) {
    fs.writeFileSync(path.join(repo, "contrib/vps", name), "");
  }
  fs.symlinkSync(path.resolve(import.meta.dirname, "../../src"), path.join(repo, "src"));
  const database = path.join(data, "storage.sqlite");
  const writer = spawn("sudo", [
    "-n",
    "python3",
    "-u",
    "-c",
    `
import os,sqlite3,sys
os.umask(0o077)
c=sqlite3.connect(sys.argv[1])
c.execute('pragma journal_mode=wal')
c.execute('pragma wal_autocheckpoint=0')
c.execute('create table call_logs(timestamp text,combo_name text,model text,requested_model text)')
c.execute('create table api_keys(key text,is_active integer)')
c.commit()
c.execute('pragma wal_checkpoint(truncate)')
c.execute("insert into call_logs values('2026-11-12T00:00:00Z','fixture','fixture-model','fixture-model')")
c.execute("insert into api_keys values('sk-permission-test-fixture',1)")
c.commit()
print('ready',flush=True)
sys.stdin.read()
c.close()
`,
    database,
  ]);
  let error = "";
  writer.stderr.on("data", (chunk) => {
    error += chunk;
  });
  try {
    const ready = await Promise.race([
      once(writer.stdout, "data").then(([chunk]) => String(chunk)),
      once(writer, "exit").then(() => {
        throw new Error(`fixture failed: ${error}`);
      }),
    ]);
    assert.match(ready, /ready/);
    const files = [database, `${database}-wal`, `${database}-shm`];
    const before = files.map((file) => {
      const stat = fs.statSync(file);
      return { uid: stat.uid, gid: stat.gid, mode: stat.mode & 0o777 };
    });
    assert.ok(before.every((stat) => stat.uid === 0 && stat.mode === 0o600));
    const run = (action: string, ...args: string[]) => {
      const result = spawnSync("bash", [helper, action, ...args], {
        encoding: "utf8",
        env: {
          ...process.env,
          OMNIROUTE_REPO_DIR: repo,
          OMNIROUTE_DATA_DIR: data,
          OMNIROUTE_CANARY_ROOT: path.join(dir, "canary"),
          STORAGE_ENCRYPTION_KEY: "",
        },
      });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    assert.equal(run("call-log-max"), "2026-11-12T00:00:00Z");
    assert.deepEqual(JSON.parse(run("combo-log-evidence", database, "")), {
      comboRows: 1,
      forbiddenPreviewRows: 0,
    });
    assert.equal(run("smoke-key"), "sk-permission-test-fixture");
    const backup = run("backup");
    const canary = run("prepare-canary", "abc1234");
    for (const copy of [backup, path.join(canary, "storage.sqlite")]) {
      const result = spawnSync(
        "python3",
        [
          "-c",
          `
import sqlite3,sys
c=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True)
assert c.execute('pragma integrity_check').fetchone()[0]=='ok'
assert c.execute('select count(*) from call_logs').fetchone()[0]==1
`,
          copy,
        ],
        { encoding: "utf8" }
      );
      assert.equal(result.status, 0, result.stderr);
      const stat = fs.statSync(copy);
      assert.equal(stat.uid, process.getuid!());
      assert.equal(stat.gid, process.getgid!());
      assert.equal(stat.mode & 0o777, 0o600);
    }
    assert.deepEqual(
      files.map((file) => {
        const stat = fs.statSync(file);
        return { uid: stat.uid, gid: stat.gid, mode: stat.mode & 0o777 };
      }),
      before
    );
    assert.doesNotMatch(fs.readFileSync(helper, "utf8"), /chmod 666/);
  } finally {
    writer.stdin.end();
    if (writer.exitCode === null) await once(writer, "exit");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
