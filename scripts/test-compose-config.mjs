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
  for (const name of ["POSTGRES_PASSWORD", "JWT_SECRET", "INTERNAL_TOKEN", "REPLICATION_PASSWORD"]) {
    assert.match(compose, new RegExp(`\\$\\{${name}:\\?[^}]*\\}`));
    assert.doesNotMatch(withoutRefs, new RegExp(`${name}[:=][ \\t]*\\S`));
  }
});

test(".env.example defines every required variable", () => {
  const example = read(".env.example");
  for (const name of ["POSTGRES_PASSWORD", "JWT_SECRET", "INTERNAL_TOKEN", "REPLICATION_PASSWORD", "LB1_HTTP_PORT", "LB1_HTTPS_PORT", "LB2_HTTP_PORT", "LB2_HTTPS_PORT"]) {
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

// The config as compose resolves it, so anchors and merges count as they run.
let config;
const resolved = () =>
  (config ??= JSON.parse(
    execFileSync("docker", ["compose", "-p", "clms-config-test", "--env-file", "/dev/null", "config", "--format", "json"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, POSTGRES_PASSWORD: "pw", REPLICATION_PASSWORD: "rp", JWT_SECRET: "jwt", INTERNAL_TOKEN: "internal-token" },
    }),
  ).services);

const RESTARTABLE = ["worker-1", "worker-2", "notifier-1", "notifier-2", "gps-adapter-1", "gps-adapter-2", "checker-a", "checker-b", "checker-c"];

// Only the worker calls the checkers and the adapters, and the checkers have no login (D2-3).
// The notifier's watchdog endpoint is for the compose network only (D4-8).
test("checkers, adapters, workers and notifiers publish no port, have a healthcheck and restart", () => {
  for (const name of RESTARTABLE) {
    const s = resolved()[name];
    assert.ok(s, name);
    assert.equal(s.ports, undefined, name);
    assert.ok(s.healthcheck, name);
    assert.equal(s.restart, "unless-stopped", name);
  }
});

// A first tick against checkers that are not up yet gives TIMEOUT votes and isolates them for 30 s.
test("each worker waits for healthy checkers and adapters", () => {
  for (const name of ["worker-1", "worker-2"]) {
    for (const dep of ["checker-a", "checker-b", "checker-c", "gps-adapter-1", "gps-adapter-2"]) {
      assert.equal(resolved()[name].depends_on[dep]?.condition, "service_healthy", `${name} -> ${dep}`);
    }
  }
});

// CM-71 FT-2: two of each; a fixed id per replica, so a restarted replica finds its own lease, heartbeat and DB name.
test("two workers, two GPS adapters and two notifiers, each with a fixed id", () => {
  const services = resolved();
  for (const gone of ["worker", "notifier", "gps-adapter"]) assert.equal(services[gone], undefined, gone);
  for (const n of [1, 2]) {
    assert.equal(services[`worker-${n}`].environment.WORKER_ID, `worker-${n}`);
    assert.equal(services[`worker-${n}`].environment.GPS_ADAPTER_URLS, "http://gps-adapter-1:3100,http://gps-adapter-2:3100");
    assert.equal(services[`worker-${n}`].environment.GPS_ADAPTER_URL, undefined);
    assert.equal(services[`notifier-${n}`].environment.NOTIFIER_ID, `notifier-${n}`);
    assert.equal(services[`notifier-${n}`].environment.INTERNAL_TOKEN, "internal-token");
    assert.equal(services[`server-${n}`].environment.SERVER_ID, `server-${n}`);
    assert.equal(services[`server-${n}`].environment.JWT_SECRET, "jwt");
    assert.equal(services[`gps-adapter-${n}`].environment.GPS_CLOUD_URL, "http://gps-cloud:3200");
  }
});

// D9-6: the watchdog restarts only labelled containers of its own project.
test("only the restartable services carry the watchdog label", () => {
  const labelled = Object.entries(resolved())
    .filter(([, s]) => s.labels?.["clms.watchdog"] === "restart")
    .map(([name]) => name)
    .sort();
  assert.deepEqual(labelled, [...RESTARTABLE].sort());
});

// CM-43 D9-5, D9-6: no input from outside; the Docker socket is root-equivalent on the host (known risk).
test("the watchdog publishes no port, mounts the Docker socket, knows its project and reads INTERNAL_TOKEN from .env", () => {
  const w = resolved().watchdog;
  assert.ok(w);
  assert.equal(w.ports, undefined);
  assert.equal(w.restart, "unless-stopped");
  assert.ok(w.volumes.some((v) => v.source === "/var/run/docker.sock" && v.target === "/var/run/docker.sock"));
  assert.equal(w.environment.COMPOSE_PROJECT, "clms-config-test");
  assert.equal(w.environment.INTERNAL_TOKEN, "internal-token");
  assert.match(w.environment.DATABASE_URL, /@db:5432\/clms$/);
  assert.equal(w.depends_on.migrate?.condition, "service_completed_successfully");
  const raw = read("docker-compose.yml").split(/^  watchdog:\n/m)[1].split(/\n\n/)[0];
  assert.match(raw, /INTERNAL_TOKEN: \$\{INTERNAL_TOKEN:\?[^}]+\}/);
});

const service = (name) => read("docker-compose.yml").split(new RegExp(`^  ${name}:\\n`, "m"))[1]?.split(/\n\n/)[0];

// CM-69 FT-1/AR-1: two API servers behind two entry points; one of each may die.
test("two API servers and two entry points replace server and client", () => {
  assert.equal(service("server"), undefined);
  assert.equal(service("client"), undefined);
  const compose = read("docker-compose.yml");
  const block = (anchor) => compose.split(new RegExp(`^x-${anchor}: &${anchor}\\n`, "m"))[1].split(/\n\n/)[0];
  for (const [name, anchor] of [["server-1", "api"], ["server-2", "api"], ["lb-1", "lb"], ["lb-2", "lb"]]) {
    assert.match(service(name) ?? "", new RegExp(`<<: \\*${anchor}`), name);
    assert.match(block(anchor), /healthcheck:/, anchor);
  }
  assert.match(service("lb-1"), /"\$\{LB1_HTTP_PORT:-18080\}:80", "\$\{LB1_HTTPS_PORT:-18443\}:443"/);
  assert.match(service("lb-2"), /"\$\{LB2_HTTP_PORT:-18081\}:80", "\$\{LB2_HTTPS_PORT:-18444\}:443"/);
  assert.doesNotMatch(read("docker-compose.yml"), /CLIENT_PORT/);
});

test("each entry point redirects HTTP to HTTPS and spreads /api/ and /socket.io/ over both servers", () => {
  const conf = read("client/nginx.conf.template");
  assert.match(conf, /listen 80;[\s\S]*return 301 https:\/\/\$host:\$\{HTTPS_PORT\}\$request_uri;/);
  assert.match(conf, /listen 443 ssl;/);
  assert.match(conf, /server server-1:3000 resolve/);
  assert.match(conf, /server server-2:3000 resolve/);
  // B7-R2: the API's own 503 (DEGRADED) must not mark a server down.
  assert.match(conf, /proxy_next_upstream error timeout;/);
  assert.match(conf, /proxy_connect_timeout 2s;/);
  // B7 QA: a paused server costs one read timeout that still fits the client's 5 s, and above the API's own 503 time.
  const api = conf.split("location /api/ {")[1].split("}")[0];
  assert.match(api, /proxy_read_timeout 4s;/);
  // B7 QA: a DNS update of the `resolve` upstream during a failed connect stops nginx from trying the next server.
  assert.match(api, /error_page 502 504 = @api_retry;/);
  const retry = conf.split("location @api_retry {")[1].split(/\n  }/)[0];
  assert.match(retry, /if \(\$request_method = POST\) \{\s*return 504;\s*\}/);
  assert.match(retry, /proxy_pass http:\/\/api;/);
  assert.match(retry, /proxy_read_timeout 4s;/);
  // Above the Socket.IO ping interval (2 s), so only a hung server is cut.
  assert.match(conf.split("location /socket.io/ {")[1].split("}")[0], /proxy_read_timeout 3s;/);
  // Overwrite, not append: the server trusts one hop, so a client-sent value must not reach req.ip.
  assert.equal(conf.match(/proxy_set_header X-Forwarded-For \$remote_addr;/g)?.length, 3);
  assert.doesNotMatch(conf, /\$proxy_add_x_forwarded_for/);
});

test("the page answers carry the CSP with base-uri and form-action, and nosniff", () => {
  const conf = read("client/nginx.conf.template");
  assert.match(conf, /Content-Security-Policy "[^"]*; base-uri 'none'; form-action 'self'"/);
  assert.match(conf, /img-src 'self' data: https:\/\/\*\.tile\.openstreetmap\.fr;/);
  assert.doesNotMatch(conf, /carto/i);
  assert.match(conf, /add_header X-Content-Type-Options nosniff always;/);
});

// B7-R9: the build bakes the stack's own ports into the page, so a shared tag would mix stacks.
test("the lb image has no global tag", () => {
  assert.doesNotMatch(read("docker-compose.yml"), /image: clms-lb/);
});

// B9 R11: a global tag lets one stack's build replace the images of every other stack on this machine.
test("the server and checker-b images are named per compose project", () => {
  assert.doesNotMatch(read("docker-compose.yml"), /image: clms-/);
  const services = resolved();
  for (const name of ["server-1", "migrate", "gps-cloud", "gps-adapter-1", "checker-a", "checker-c", "worker-1", "notifier-2"]) {
    assert.equal(services[name].image, "clms-config-test-server", name);
  }
  assert.equal(services["checker-b"].image, "clms-config-test-checker-b");
});

// CM-70 FT-3 (D8-1): 3 Patroni nodes and an etcd behind HAProxy, so every DATABASE_URL stays @db:5432.
test("the database is 3 Patroni nodes, etcd and an HAProxy named db, none on a host port", () => {
  const compose = read("docker-compose.yml");
  const node = compose.split(/^x-db-node: &db-node\n/m)[1]?.split(/\n\n/)[0] ?? "";
  assert.match(node, /build: \{ context: db \}/);
  assert.match(node, /restart: unless-stopped/);
  assert.match(node, /healthcheck:/);
  assert.match(node, /start_period: 60s/);
  const volumes = new Set();
  for (const name of ["db-1", "db-2", "db-3"]) {
    assert.match(service(name) ?? "", /<<: \*db-node/, name);
    assert.match(service(name), new RegExp(`PATRONI_NAME: ${name}\\b`), name);
    volumes.add(service(name).match(/volumes: \[(\w+):/)?.[1]);
  }
  assert.equal(volumes.size, 3, "one volume per node");
  assert.match(service("etcd") ?? "", /image: quay\.io\/coreos\/etcd:v3\.5\.\d+/);
  assert.match(service("db") ?? "", /command: \["haproxy"/);
  assert.match(service("db"), /restart: unless-stopped/);
  for (const name of ["etcd", "db-1", "db-2", "db-3", "db", "pgtools"]) assert.doesNotMatch(service(name) ?? "", /ports:/, name);
  assert.doesNotMatch(node, /ports:/);
  assert.doesNotMatch(compose, /image: postgres:16/);
});

// D8-11: migrate and every DB client start only after HAProxy routes to a leader that holds the clms database.
test("db is healthy only when a query on clms through HAProxy answers", () => {
  assert.match(service("db"), /psql -h 127\.0\.0\.1 -U clms -d clms/);
  assert.match(service("migrate"), /db: \{ condition: service_healthy \}/);
});

test("pgtools runs only on demand and reaches the database through db", () => {
  const tools = service("pgtools") ?? "";
  assert.match(tools, /profiles: \[tools\]/);
  assert.match(tools, /PGHOST: db\b/);
});

test("HAProxy sends 5432 to the Patroni leader only and survives a dead node", () => {
  const cfg = read("db/haproxy.cfg");
  assert.match(cfg, /option httpchk GET \/primary/);
  assert.match(cfg, /inter 1s fall 2 rise 1/);
  assert.match(cfg, /on-marked-down shutdown-sessions/);
  assert.match(cfg, /init-addr none/);
  assert.match(cfg, /nameserver \w+ 127\.0\.0\.11:53/);
  assert.match(cfg, /timeout client 1h/);
  assert.match(cfg, /timeout server 1h/);
  for (const n of [1, 2, 3]) assert.match(cfg, new RegExp(`server db-${n} db-${n}:5432 check port 8008`));
});

// D8-2, D8-3: a commit waits for 2 of 3 nodes; failover in ttl; a killed old primary rejoins.
test("Patroni commits on a majority and keeps the agreed timings", () => {
  const cfg = read("db/patroni.yml");
  for (const re of [
    /synchronous_mode: quorum/,
    /synchronous_node_count: 1/,
    /synchronous_mode_strict: true/,
    /failsafe_mode: true/,
    /ttl: 20\b/,
    /loop_wait: 5\b/,
    /retry_timeout: 5\b/,
    /use_pg_rewind: true/,
    /wal_log_hints: "on"/,
    /client_connection_check_interval: 2s/,
    // B8 R2: a hung replica stops counting as streaming after 5 s, so the worker no longer waits for it.
    /wal_sender_timeout: 5s/,
    // B8 R1: a new replica copies the leader at once instead of after a spread checkpoint (about 95 s).
    /basebackup:\n\s+- checkpoint: fast/,
  ]) assert.match(cfg, re);
});

test("backups stay out of git", () => {
  assert.ok(read(".gitignore").split("\n").includes("backups/"));
});
