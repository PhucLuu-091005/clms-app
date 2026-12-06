# Live demo (10 minutes, no slides)

The presenter shows the running website and a terminal. The page is in Vietnamese. Every command runs in the repo root.

## Before the demo

1. Create the settings file: `cp .env.example .env`. Change the secrets only for a real machine.
2. Start the stack and wait: `docker compose up -d --build --wait --wait-timeout 300`. The `migrate` service creates the demo accounts.
3. Open `https://localhost:18443` and `https://localhost:18444` in the browser. Accept the certificate warning on each one ("Advanced", then "Proceed to localhost"). Use `localhost`, not `127.0.0.1`.
4. Open `https://localhost:18443` and keep this tab for the whole demo. Do not log in yet.
5. Open a terminal in the repo. Run `docker compose ps` and check that every service is healthy.
6. Put the terminal and the browser side by side.

Demo account: `parent.a@clms.test` / `Clms-demo-2026`. The child is "Child A" (device `phone-child-a`). It walks east about 27 m every 5 s for 55 s, then stays at its last point.

## Steps

The target time includes the time to speak. The waits are real: 20 s in step 3, 60 s in step 5, 40 s in step 7.

| # | Target | Step | Requirement | Wait that no one can shorten |
| --- | --- | --- | --- | --- |
| 1 | 0:30 | Login | F-1 | none |
| 2 | 1:00 | Draw an area | F-2, F-3 | none |
| 3 | 0:40 | The child leaves the area | F-6, F-8 | 20 s |
| 4 | 0:30 | Alert | F-6, FT-9 | none |
| 5 | 1:30 | Signal lost | SAF-2 | 60 s |
| 6 | 1:30 | A wrong checker | FT-4, FT-5 | 10 s |
| 7 | 2:15 | Kill server-1 and the DB primary | FT-1, FT-3 | 40 s |
| 8 | 0:30 | Alert history | FT-9 | none |
| | 8:25 | Total | | |

### 1. Login (F-1)

1. Presenter: in the browser, type `parent.a@clms.test` and `Clms-demo-2026`, then click "Đăng nhập".
2. Audience sees: the dashboard with "Child A", "Giám sát: ĐANG TẮT" and an empty map.
3. Presenter: click "Bật âm thanh". The alert sound plays only after this click.

### 2. Draw an area (F-2, F-3)

1. Presenter: click on the map, about one tenth of the map width to the left of the map centre. This is where the child starts.
2. Presenter: type `150` in "Bán kính (m)", then click "Lưu vùng".
3. Audience sees: a green circle on the map, and the question "Giám sát đang tắt. Bật giám sát?".
4. Presenter, in the terminal, put the child at the start of its walk:
   `curl -s -X POST http://127.0.0.1:13200/control -H 'content-type: application/json' -d '{"action":"restart","fault":"none","speed":1}'`
5. Presenter: click "Bật giám sát".
6. Audience sees: "Giám sát: ĐANG BẬT".

### 3. The child leaves the area (F-6, F-8)

1. Presenter: say that the phone now sends a position every 5 s. Wait.
2. Audience sees: the badge "Trong vùng (INSIDE)" and a blue dot that moves east across the circle.
3. After about 20 s the dot crosses the boundary and the badge changes to "Ngoài vùng (OUTSIDE)".

### 4. Alert (F-6, FT-9)

1. Audience sees and hears: a red banner "Ra khỏi vùng an toàn" and the alert sound, less than 2 s after the badge changes.
2. Presenter: click "Tôi đã biết".
3. Audience sees: the banner disappears. "Lịch sử cảnh báo" shows the alert with the time of delivery and the time of the acknowledgement.

### 5. Signal lost (SAF-2)

1. Presenter, in the terminal, stop the new positions:
   `curl -s -X POST http://127.0.0.1:13200/control -H 'content-type: application/json' -d '{"fault":"stop"}'`
2. Presenter: say that the phone sends no position. Wait about 60 s.
3. Audience sees: the banner "Mất tín hiệu" and the sound, after more than 60 s without a valid position.
4. Presenter: click "Tôi đã biết".

### 6. A wrong checker (FT-4, FT-5)

Three independent checkers (A, B, C) vote on each position. The majority wins.

1. Presenter, in the terminal, bring the positions back:
   `curl -s -X POST http://127.0.0.1:13200/control -H 'content-type: application/json' -d '{"action":"restart","fault":"none"}'`
2. Audience sees: the badge goes back to "Trong vùng (INSIDE)" after about 10 s.
3. Presenter: make checker A answer the opposite of the others:
   `docker compose -f docker-compose.yml -f scripts/evidence/fault-injection.checker-a.yml up -d --no-deps --wait checker-a`
4. Wait 5 s. Show the votes:
   `docker compose exec -T db psql -h 127.0.0.1 -U clms -d clms -c "SELECT id, result, vote_a, vote_b, vote_c FROM decisions ORDER BY id DESC LIMIT 6"`
5. Audience sees: `vote_a` is OUTSIDE, `vote_b` and `vote_c` are INSIDE, and `result` is INSIDE. The page shows no false alert.
6. Presenter: put checker A back: `docker compose up -d --no-deps --wait checker-a`
7. The child leaves the circle again about 20 s after step 1, so a second banner "Ra khỏi vùng an toàn" can appear. Click "Tôi đã biết".

### 7. Kill server-1 and the DB primary (FT-1, FT-3)

1. Presenter: find the database leader: `docker compose exec db-1 patronictl -c /etc/clms-db/patroni.yml list`. Read the member with the role "Leader" (for example `db-1`).
2. Presenter: kill both: `docker compose kill server-1 <leader>`
3. Audience sees: the page stays open and the status goes on. After about 20 s the banner "Lỗi hệ thống giám sát" appears: the system tells the parent about the fault. Click "Tôi đã biết". Do not reload the page now: a reload shows the outage message until the new leader answers (see Known limits).
4. Presenter: after about 40 s, run the `patronictl list` command again (use a member that you did not kill).
5. Audience sees: a new "Leader" and the killed member missing.
6. Presenter: click "Tắt giám sát", then "Bật giám sát". Both clicks save (a write to the new leader).
7. Presenter: bring both back: `docker compose start server-1 <leader>`

### 8. Alert history (FT-9)

1. Presenter: reload the page.
2. Audience sees: "Lịch sử cảnh báo" lists every alert of the demo, newest first, each with its status and times. No alert is lost and none is double.
3. Presenter: point at the alerts "Lỗi hệ thống giám sát". The system sends them while the database elects a new leader.

## Known limits

- A page reload while the database elects a new leader (about 30 s) shows "Hệ thống tạm gián đoạn, thử lại sau". The page asks the server again every 3 s and shows the dashboard when the new leader answers; "Thử lại" asks at once.
- Toggling the monitoring in step 7 starts a new session. While the child is outside, it makes one more "Ra khỏi vùng an toàn" alert.
- The replay of Child A lasts 55 s. After that the last position gets older than 60 s and "Mất tín hiệu" appears again. Restart the replay (step 6.1) to avoid it.

## After the demo

1. Put the services back: `docker compose up -d --no-deps --wait checker-a`, then `docker compose start server-1 db-1 db-2 db-3`.
2. Put the replay back: `curl -s -X POST http://127.0.0.1:13200/control -H 'content-type: application/json' -d '{"action":"restart","fault":"none","speed":1}'`
3. Stop and delete the stack: `docker compose down -v`.
4. Delete `.env` if the machine is shared.
