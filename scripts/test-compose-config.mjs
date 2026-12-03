import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

const root = new URL("../", import.meta.url);
const read = (f) => readFileSync(new URL(f, root), "utf8");
const tracked = () => execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).split("\n");

test(".env is ignored and .env.example is tracked", () => {
  assert.ok(read(".gitignore").split("\n").includes(".env"));
  assert.ok(tracked().includes(".env.example"));
  assert.ok(!tracked().includes(".env"));
});

test("compose reads each secret from .env and holds no literal value", () => {
  const compose = read("docker-compose.yml");
  const withoutRefs = compose.replace(/\$\{[^}]*\}/g, "");
  for (const name of ["POSTGRES_PASSWORD", "JWT_SECRET"]) {
    assert.match(compose, new RegExp(`\\$\\{${name}:\\?[^}]*\\}`));
    assert.doesNotMatch(withoutRefs, new RegExp(`${name}[:=][ \\t]*\\S`));
  }
});

test(".env.example defines every required variable", () => {
  const example = read(".env.example");
  for (const name of ["POSTGRES_PASSWORD", "JWT_SECRET", "CLIENT_PORT"]) {
    assert.match(example, new RegExp(`^${name}=`, "m"));
  }
});

// gps-cloud has no auth (D1-5), so its control page must stay on this machine.
test("gps-cloud publishes its port on 127.0.0.1 only", () => {
  const compose = read("docker-compose.yml");
  assert.match(compose, /^\s+gps-cloud:\n/m);
  assert.match(compose, /ports: \["127\.0\.0\.1:\$\{GPS_CLOUD_PORT:-13200\}:3200"\]/);
});
