# Sendas

Share bike rides without sharing your doorstep.

```
npm install
npm start            # http://127.0.0.1:3000
```

Env vars: `PORT`, `HOST` (default 127.0.0.1), `SENDAS_PROCS` (HTTP processes, default = cores up to 8), `SENDAS_THREADS` (worker threads per process), `SENDAS_DATA` (database folder), `SENDAS_SECURE=1` (Secure cookies; set behind HTTPS). Needs Node 22.13+.

## Features
- **Accounts**: scrypt password hashes, hashed server-side sessions in HttpOnly SameSite cookies, a custom-header CSRF check, and login/sign-up throttling that is shared across processes.
- **Android and other workouts**: GPX, TCX, FIT, GeoJSON and generic JSON (Health Connect / Google Fit style exports, Strava, Garmin, Samsung).
- **Apple Maps / Fitness screenshots** (and Android app screenshots): OCR reads distance, time, climb, calories, heart rate and date. The route line is traced from the image pixels. Screenshots contain no coordinates, so the traced shape is scaled from the OCR'd distance and you click the map to place its start (rotate, scale or reverse it if needed). Images are processed in memory and never stored. For exact geometry, export a GPX/FIT file instead.
- **Automatic placement of screenshot routes**: enter the area you rode in (neighborhood, park, street or zip). The server geocodes it with OpenStreetMap's Nominatim, downloads the nearby road network from Overpass (cached on disk in `data/roads-cache`; a new area can take a few minutes the first time), and a worker thread searches for the position, scale and slight rotation at which the traced route lies best on the roads. It reports how much of the route sits on mapped roads and offers the next-best matches. Only the area text you type leaves your server.
- **Privacy blur**: on by default (200 m, per-account default, overridable per ride, can be switched off). The first and last N metres of the route are removed on the server and never sent to other viewers. The radius is jittered by up to +25% per ride so the true radius can't be backed out, and rides too short to blur safely show no route. Owners can toggle between "what others see" and their full route.
- **Concurrency**: `cluster` runs one HTTP process per core. Each process has a `worker_threads` pool (parsing, pixel tracing, OCR, simplification) with a bounded queue, timeouts and crash recovery. All processes share one SQLite database in WAL mode.

## Known limits
- Blur trims only the start and end of the route. A route that passes your home mid-ride is not hidden.
- Screenshot routes are approximations: out-and-back segments collapse into one line, and auto-placement can pick the wrong spot in look-alike street grids (a more specific area helps; you can always adjust by hand).
- SQLite is right for one machine. For several machines, move `server/db.js` to Postgres.

## Tests
Start a server, then `node --test test/*.test.js` (`SENDAS_URL` selects the target; default `http://127.0.0.1:3100`).
