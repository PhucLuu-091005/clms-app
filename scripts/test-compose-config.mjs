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
  for (const name of ["POSTGRES_PASSWORD", "JWT_SECRET", "INTERNAL_TOKEN"]) {
    assert.match(compose, new RegExp(`\\$\\{${name}:\\?[^}]*\\}`));
    assert.doesNotMatch(withoutRefs, new RegExp(`${name}[:=][ \\t]*\\S`));
  }
});

test(".env.example defines every required variable", () => {
  const example = read(".env.example");
  for (const name of ["POSTGRES_PASSWORD", "JWT_SECRET", "INTERNAL_TOKEN", "CLIENT_PORT"]) {
    assert.match(example, new RegExp(`^${name}=`, "m"));
  }
});

// gps-cloud has no auth (D1-5), so its control page must stay on this machine.
test("gps-cloud publishes its port on 127.0.0.1 only", () => {
  const compose = read("docker-compose.yml");
  assert.match(compose, /^\s+gps-cloud:\n/m);
  assert.match(compose, /ports: \["127\.0\.0\.1:\$\{GPS_CLOUD_PORT:-13200\}:3200"\]/);
});

// A demo without a GPS source gives only UNKNOWN, and a real export must be selectable from .env.
test("gps-cloud restarts and reads GPS_CLOUD_DEVICES from .env", () => {
  const service = read("docker-compose.yml").split(/^  gps-cloud:\n/m)[1].split(/\n\n/)[0];
  assert.match(service, /restart: unless-stopped/);
  assert.match(service, /GPS_CLOUD_DEVICES: "\$\{GPS_CLOUD_DEVICES:-phone-child-a=data\/exports\/child-a-synthetic\.csv,phone-child-b=data\/exports\/child-b-synthetic\.csv\}"/);
});

// Only the worker calls the checkers, and they have no login (D2-3).
// The notifier's watchdog endpoint is for the compose network only (D4-8).
test("checkers, worker and notifier publish no port and have a healthcheck", () => {
  const compose = read("docker-compose.yml");
  for (const name of ["checker-a", "checker-b", "checker-c", "worker", "notifier"]) {
    const service = compose.split(new RegExp(`^  ${name}:\\n`, "m"))[1].split(/\n\n/)[0];
    assert.doesNotMatch(service, /^\s+ports:/m, name);
    assert.match(service, /healthcheck:/, name);
    assert.match(service, /restart: unless-stopped/, name);
  }
});

// A first tick against checkers that are not up yet gives TIMEOUT votes and isolates them for 30 s.
test("the worker waits for healthy checkers", () => {
  const service = read("docker-compose.yml").split(/^  worker:\n/m)[1].split(/\n\n/)[0];
  for (const name of ["checker-a", "checker-b", "checker-c"]) {
    assert.match(service, new RegExp(`${name}: \\{ condition: service_healthy \\}`), name);
  }
});
