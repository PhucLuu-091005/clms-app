# Arduino Cloud export

`gps-cloud` replays the positions that a phone sent to Arduino Cloud. CLMS never calls the Arduino API.

## Record and export

1. Install Arduino IoT Remote on the phone, log in, and open **Phone as Device**. Allow the location permission.
2. Keep the app open while you walk. Turn on flight mode for more than 60 s to record a signal loss.
3. In Arduino Cloud, open the Thing of the phone and select **Download historic data** for the `Gps` variable. The free plan keeps only the last 24 hours, so export on the same day.
4. Arduino Cloud sends a link to a zip by email. Copy `<Thing>-Gps.csv` into `data/exports/` without change, add `<device>=data/exports/<file>.csv` to `GPS_CLOUD_DEVICES`, and rebuild the `gps-cloud` image.

## File format

```
time,value
2026-12-07T15:34:11.688Z,"{""lat"":10.760450133742232,""lon"":106.66182762841042}"
```

- `time`: ISO 8601 in UTC. The fraction can have 1 to 3 digits.
- `value`: CSV-quoted JSON with the numbers `lat` and `lon`.
- The rows are in time order. `gps-cloud` rejects a file with a bad row and names the line.

## `phone-real.csv`

An iPhone recorded this file on 2026-12-07, about one row per second for 13 min. The times are seconds from the first row; the distance is from the first position.

| Segment | Time | What the trace shows |
| --- | --- | --- |
| 1. Inside the area | 0-122 s | The phone stays at the start point (0-3 m). |
| 2. Out and back in | 122-204 s | The phone moves up to 32 m away and comes back to 2 m. An area of radius 20 m around the start sees it leave and come back. |
| 3. Walk away | 224-534 s | The phone moves up to 98 m away and comes back to 39-50 m. Two short pauses of 42 s and 47 s are shorter than 60 s and must not raise Signal Lost. |
| 4. Near the boundary | 473-534 s and 745-768 s | The phone stays 39-58 m away. With an area of radius 45 m around the start, these positions are within about 13 m of the boundary, on both sides. |
| 5. Signal loss | 534-742 s | Flight mode: no row for 208 s. Signal Lost comes after 60 s. |

`phone-real-gaps.csv` plays this trace three times (forward, reversed, forward) with the real row spacing, and adds two gaps of 70-150 s per lap: 9 gaps longer than 65 s in 50 min (device `real-2` in `scripts/evidence/evidence.env`).
