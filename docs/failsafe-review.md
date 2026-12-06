# Fail-safe review (CM-76)

SAF-1 says that bad data or a fault never gives INSIDE. This table lists every `catch`, `.catch(`, `except`, timeout,
reject, `.then(`, error-status and body-limit branch in the non-test code of `worker/src`, `gps-adapter/src` and
`checkers/*`, and where it leads. Two rows have no pattern and were added by hand (`fix-validation.ts:51`,
`gps-adapter/src/server.ts:11`); the test still fails when their line changes.

- **UNKNOWN**: the worker writes a decision with result UNKNOWN and the given reason.
- **No decision**: the worker writes nothing for that child in that cycle. The next cycle (5 s) tries again. After 20 s
  without a decision the watchdog raises `MONITORING_FAULT` (`NO_DECISION`). The page shows a status older than 60 s as
  UNKNOWN by itself. Limit: while the database does not answer, the watchdog cannot raise the fault (it needs the
  database), so only the page ageing shows it.
- **Off the decision path**: the branch cannot change a decision; the reason is given.

`npm test` runs `scripts/test-failsafe-review.mjs`: it fails when a branch has no row or a row no longer matches its line.
`worker/src/failsafe.test.ts` drives at least 1000 bad-data and faulty-checker cases through `gateFix` and
`createAreaCheck` and expects UNKNOWN in each; the test prints the count per category. It runs the faulty-checker cases
twice: on a fresh checker set per case, and on one shared set, as the worker does, so the fault manager isolates checkers.
Limit: the test repeats the two calls of `decide()` in `monitor.ts` (gate the fix, then check `gate.fix`), because that
function is not exported; a change to that glue does not break the test.

| Where | Code | Outcome |
| --- | --- | --- |
| `worker/src/area-check.ts:40` | `void faults.recover();` | Off the decision path: the recovery probes run beside the cycle, and `recover()` cannot reject (each probe has `.catch`, `fault-manager.ts:66`). |
| `worker/src/fault-manager.ts:23` | `.catch((err) => console.error("checker fault record:", err))` | Off the decision path: a failed write of a probe event is logged; the checker state is already set. |
| `worker/src/fault-manager.ts:24` | `} catch (err) {` | Off the decision path: same as line 23, for a `record` that throws at once. |
| `worker/src/fault-manager.ts:66` | `.catch(() => false)` | A probe that throws counts as failed: the checker stays ISOLATED, its vote does not count, and without two agreeing votes the result is UNKNOWN (`NO_MAJORITY`). |
| `worker/src/fault-manager.ts:67` | `.then((ok) => {` | Readmits the checker only when the probe passed both known points; otherwise it stays ISOLATED (as line 66). |
| `worker/src/fault-manager.ts:78` | `.then(() => {})` | Off the decision path: the joined probe promise never rejects (line 66). |
| `worker/src/fault-manager.ts:95` | `AbortSignal.timeout(timeoutMs)` | A probe `/health` slower than 200 ms throws, line 98 makes it a failed probe: the checker stays ISOLATED (as line 66). |
| `worker/src/fault-manager.ts:97` | `if (health.status !== 200) return false;` | A probe whose `/health` is not 200 fails: the checker stays ISOLATED (as line 66). |
| `worker/src/fault-manager.ts:98` | `} catch {` | Failed probe: the checker stays ISOLATED (as line 66). |
| `worker/src/fix-validation.ts:31` | `return reject("NULL")` | UNKNOWN (`FIX_NULL`): missing or non-finite lat/lon. The checkers are not called. |
| `worker/src/fix-validation.ts:33` | `return reject("NULL")` | UNKNOWN (`FIX_NULL`): `recorded_at` missing or not a time. |
| `worker/src/fix-validation.ts:34` | `return reject("RANGE")` | UNKNOWN (`FIX_RANGE`). |
| `worker/src/fix-validation.ts:36` | `return reject("DEVICE")` | UNKNOWN (`FIX_DEVICE`). |
| `worker/src/fix-validation.ts:40` | `return reject("STALE")` | UNKNOWN (`FIX_STALE`): older than 60 s, older than the previous fix, or `now` not a number. |
| `worker/src/fix-validation.ts:41` | `return reject("FUTURE")` | UNKNOWN (`FIX_FUTURE`): more than 5 s ahead. |
| `worker/src/fix-validation.ts:45` | `return reject("JUMP")` | UNKNOWN (`FIX_JUMP`): faster than 55 m/s, or a move at the same time. |
| `worker/src/fix-validation.ts:51` | `if (!response) return` | UNKNOWN (`GPS_BAD_RESPONSE`): no adapter answer reached the gate. |
| `worker/src/fix-validation.ts:52` | `if (response.status !== "OK")` | UNKNOWN (`GPS_<status>`): the adapter answered TIMEOUT, UPSTREAM_ERROR, BAD_RESPONSE, NOT_FOUND, CIRCUIT_OPEN or an unknown status. |
| `worker/src/loop.ts:9` | `current = tick().then(` | Its reject handler logs `tick failed` and does not renew `lastOk`: no decision; after 15 s `/health` answers 503 and the watchdog restarts the worker. |
| `worker/src/loop.ts:13` | `void current.then(() => {` | Off the decision path: schedules the next tick; `current` never rejects (line 9 handles both outcomes). |
| `worker/src/loop.ts:14` | `timer = setTimeout(run,` | Off the decision path: the tick timer, not a timeout. |
| `worker/src/main.ts:26` | `connectionTimeoutMillis: 2000,` | A database connect over 2 s rejects the query: UNKNOWN (`EXCEPTION`) when it fails inside `decide()` (`monitor.ts:138`), else no decision (`monitor.ts:163`). |
| `worker/src/main.ts:27` | `query_timeout: 2000,` | As line 26, for a query without an answer in 2 s. |
| `worker/src/main.ts:28` | `-c statement_timeout=1500 -c lock_timeout=1000` | As line 26; Postgres ends the statement itself, so a timed-out write keeps no row locks. |
| `worker/src/main.ts:31` | `pool.on("error",` | Off the decision path: an idle connection lost; the next query opens a new one. |
| `worker/src/monitor.ts:69` | `signal: AbortSignal.timeout(ADAPTER_TIMEOUT_MS),` | An adapter slower than 700 ms throws: line 89 tries the next adapter. |
| `worker/src/monitor.ts:71` | `if (!res.ok) {` | An adapter that answers non-2xx throws: line 89 tries the next adapter. |
| `worker/src/monitor.ts:89` | `} catch (err) {` | Tries the next adapter; when every adapter fails, the last error goes up to line 138: UNKNOWN (`EXCEPTION`) with `MONITORING_FAULT`. |
| `worker/src/monitor.ts:138` | `} catch (err) {` | UNKNOWN (`EXCEPTION`) with `MONITORING_FAULT`, for any error in `decide()` (database read, adapter, check). |
| `worker/src/monitor.ts:147` | `client.on("error", onError);` | Logs a lost connection; the write on it fails at line 151: no decision. |
| `worker/src/monitor.ts:151` | `} catch (err) {` | The decision write failed: the connection is dropped and the error goes up to line 163: no decision. |
| `worker/src/monitor.ts:163` | `if (r.status === "rejected")` | Logs the failed cycle of one child; the other children go on: no decision for that child. |
| `worker/src/notifier.ts:48` | `} catch {` | Off the decision path: a watchdog body that is not JSON gets 400. |
| `worker/src/notifier.ts:61` | `return new Promise((resolve, reject) => {` | Off the decision path: reading the watchdog's request body (lines 71, 72). |
| `worker/src/notifier.ts:71` | `req.on("error", reject);` | Off the decision path: a broken watchdog request ends at line 107. |
| `worker/src/notifier.ts:72` | `reject(new Error("request closed before its end"))` | Off the decision path: as line 71. |
| `worker/src/notifier.ts:100` | `} catch (err) {` | Off the decision path: the `MONITORING_FAULT` insert failed; the watchdog gets 503 `DEGRADED` and tries the other notifier. |
| `worker/src/notifier.ts:107` | `void handle(req, res).catch((err) => {` | Off the decision path: closes the watchdog connection instead of an unhandled rejection that would end the notifier. |
| `worker/src/outbox.ts:121` | `} catch (err) {` | ROLLBACK, then the error goes up to `monitor.ts:151`: neither the decision nor its alert is stored, so no decision. |
| `worker/src/outbox.ts:122` | `await client.query("ROLLBACK").catch(() => {});` | A failed ROLLBACK is ignored: the original error still goes up (line 121) and the connection is dropped. |
| `worker/src/splitter.ts:38` | `setTimeout(() => controller.abort(), timeoutMs)` | A checker slower than 200 ms is aborted: TIMEOUT vote (line 53), which never counts as INSIDE. |
| `worker/src/splitter.ts:49` | `if (res.status !== 200 \|\| text === null) return "INVALID";` | A non-200 answer or a body over 4 KB: INVALID vote. |
| `worker/src/splitter.ts:53` | `} catch {` | TIMEOUT or INVALID vote (refused connection, bad JSON, redirect). Without two agreeing votes: UNKNOWN (`NO_MAJORITY`). |
| `worker/src/splitter.ts:67` | `if (size > MAX_BODY_BYTES) return null;` | A body over 4 KB is cut off: INVALID vote (line 49). |
| `worker/src/sync-release.ts:22` | `.then(() => {}, () => {})` | Off the decision path: a failed cancel of a sync-replication wait is retried 100 ms later; the main loop reports a database that does not answer. |
| `worker/src/voter.ts:46` | `new Promise<unknown>((resolve) => resolve(channel(votes))).then(` | A voter channel that throws gives `value: undefined`: UNKNOWN (`VOTER_ERROR`) with `MONITORING_FAULT`. |
| `worker/src/voter.ts:52` | `timer = setTimeout(resolve, ms, null)` | No first channel result in 1000 ms, or no second within 50 ms: UNKNOWN (`VOTER_LATE`) with `MONITORING_FAULT`. |
| `gps-adapter/src/client.ts:29` | `if (outcome.status !== "OK" && outcome.status !== "NOT_FOUND"` | One retry inside the 600 ms budget; a second failure keeps its error status, so UNKNOWN (`GPS_<status>`). |
| `gps-adapter/src/client.ts:39` | `AbortSignal.timeout(timeoutMs)` | A gps-cloud call over 400 ms (600 ms with the retry) aborts: status TIMEOUT (line 51), so the worker writes UNKNOWN (`GPS_TIMEOUT`). |
| `gps-adapter/src/client.ts:40` | `if (res.status === 404) {` | Status NOT_FOUND: UNKNOWN (`GPS_NOT_FOUND`). |
| `gps-adapter/src/client.ts:44` | `if (!res.ok) {` | gps-cloud answered non-2xx: status UPSTREAM_ERROR, so UNKNOWN (`GPS_UPSTREAM_ERROR`). |
| `gps-adapter/src/client.ts:51` | `} catch (err) {` | Status TIMEOUT or UPSTREAM_ERROR: UNKNOWN (`GPS_TIMEOUT`, `GPS_UPSTREAM_ERROR`). |
| `gps-adapter/src/client.ts:57` | `> MAX_BODY_BYTES \|\| !res.body) {` | A declared body over 64 KB or no body: BAD_RESPONSE, so UNKNOWN (`GPS_BAD_RESPONSE`). |
| `gps-adapter/src/client.ts:65` | `if (size > MAX_BODY_BYTES) return undefined;` | A streamed body over 64 KB: BAD_RESPONSE, so UNKNOWN (`GPS_BAD_RESPONSE`). |
| `gps-adapter/src/client.ts:76` | `} catch {` | A body that is not JSON: status BAD_RESPONSE, so UNKNOWN (`GPS_BAD_RESPONSE`). |
| `gps-adapter/src/server.ts:11` | `if (!report) {` | The breaker is open: status CIRCUIT_OPEN, so UNKNOWN (`GPS_CIRCUIT_OPEN`). |
| `gps-adapter/src/server.ts:15` | `report(result.status === "OK"` | Off the decision path: tells the breaker whether the call failed; the answer itself goes to the worker unchanged. |
| `gps-adapter/src/server.ts:37` | `} catch {` | A device id that does not decode gets 400; the worker treats a non-200 answer as an adapter failure (`monitor.ts:89`). |
| `checkers/a/src/server.ts:57` | `if (size > MAX_BODY) {` | A body over 16 KB gets 413: INVALID vote. |
| `checkers/a/src/server.ts:71` | `} catch {` | A body that is not JSON gets 400: the splitter counts an INVALID vote. |
| `checkers/a/src/server.ts:75` | `} catch (err) {` | 400 for a bad request, 500 for a bug, never INSIDE: INVALID vote. |
| `checkers/b/checker_b_app.py:35` | `if len(body) > MAX_BODY:` | A body over 16 KB gets 413: INVALID vote. |
| `checkers/b/checker_b_app.py:39` | `except (ValueError, RecursionError) as e:` | 400: INVALID vote. Any other error gives FastAPI's 500: INVALID vote too. |
| `checkers/c/src/server.ts:56` | `if (size > MAX_BODY_BYTES) {` | A body over the limit gets 413: INVALID vote. |
| `checkers/c/src/server.ts:69` | `} catch (e) {` | 400 for a bad request, 500 for a bug: INVALID vote. |
| `checkers/c/src/server.ts:80` | `} catch {` | A body that is not JSON becomes a 400 (line 69): INVALID vote. |
