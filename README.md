# Keep It Alive

A small self-hosted dashboard that keeps InstaBox sandboxes from going idle, and tells you the truth about their state.

It watches **one box or fifty**: declare them in `settings.js`, or enter a single machine in the browser. It runs on a cheap 1 GB VPS or inside a Pterodactyl container. No database, no build step, **zero npm dependencies** — Node 20+ and nothing else.

---

## What it actually does

Every cycle **reads the machine through the API, then takes one action based on its state.** Nothing is guessed from an HTTP failure.

| Machine state | The action it takes | Why |
|---|---|---|
| `running` | `GET <public URL>/health` | Proves the bot answers, and this traffic counts as **use** |
| `paused` / `suspended`, with `autoSuspendedAt` set | `POST /v1/machines/{id}/wake` | The machine paused *itself*, so a wake is the documented way back |
| `paused` / `suspended`, no `autoSuspendedAt` | `POST /v1/machines/{id}/resume` | It was paused by request; `wake` does not work on one of those |
| `stopped` | `POST /v1/machines/{id}/start` | Files are kept, processes are gone |
| any state with `cooldownUntil` in the future | nothing, and it says how long | Every wake/start/resume is refused with `409 machine_cooldown` until then |
| `starting` / `resuming` / `stopping` / `pausing` | wait | One operation at a time per machine |

`resume` and `start` answer `202` with an operation, so the cycle follows it (`GET /v1/operations/{id}?wait=20s`) and reports `succeeded` or `failed` instead of assuming.

### Why both calls

This is the part worth understanding, because it decides how long the machine stays up.

InstaBox's free plan starts each run at **120 minutes** and grows it toward **480** only while the machine is genuinely in use. The docs are explicit that *"activity leases and wake calls keep a machine from an idle pause, but they do not count as use here"*, while requests to the machine's ports **do** count.

So an API-only loop that just calls `wake` would keep the machine unpaused but leave the run at 120 minutes, and an HTTP-only loop would grow the run but couldn't recover a machine that was paused by request or stopped.

The two together cover each other: `wake` / `resume` / `start` for recovery, and the `/health` request while running, so the run keeps extending.

### What it cannot do

Be clear about this before you rely on it:

- **It cannot extend the maximum run time.** That is a platform limit. When the run window ends, the machine stops.
- **It cannot shorten a cooldown.** When a cooldown is active the dashboard shows the exact timestamp instead of retrying pointlessly.
- **It cannot make a free tier behave like a paid one.** If downtime is unacceptable, the honest fix is a paid plan or moving the workload to a VPS that never stops.

The dashboard labels these as platform limits rather than hiding them behind a green light.

---

## Watching many boxes: `settings.js`

One deployment can watch every sandbox you own — 3 boxes or 300. Copy the example and put your keys in:

```bash
cp settings.example.js settings.js
```

### Form 1: a table, one line per box

Best when there are more than a handful. Three fields you already have, pasted straight
from a spreadsheet (tabs or spaces). Column order does not matter, because each field is
recognised by its shape: `m_…` is the id, `ibk_…` is the key, `http…` is the URL,
anything else is the label.

```js
export default {
  intervalSeconds: 300,
  table: `
# label          machine id                       api key                    public url
xeon-xmd         m_agrez56gefl375ufwi7lrlohui     ibk_…                      https://3001-….instabox.tech
second-box       m_…                              ibk_…                      https://3001-….instabox.tech
third-box        m_…                              ibk_…
  `,
}
```

Lines starting with `#` are comments. A 100-row table is 100 lines of file — no object
literals, no quoting, no commas to forget.

### Form 2: objects, when a box needs more

```js
export default {
  intervalSeconds: 300,
  servers: [
    { name: 'xeon-xmd', machineId: 'm_…', apiKey: 'ibk_…', publicUrl: 'https://3001-…' },
    { name: 'second-box', machineId: 'm_…', apiKey: 'ibk_…', intervalSeconds: 240 },
    { name: 'spare', machineId: 'm_…', apiKey: 'ibk_…', enabled: false },
  ],
}
```

Both forms can coexist; a `machineId` appearing in both is reported as a duplicate, not
silently merged.

### What 100 boxes costs

Measured with 100 entries against a local stand-in for the API: all 100 loaded, all 100
read and pinged in one pass, peak **4 concurrent requests** (a limiter, not 100 at once),
state payload 94 KB, dashboard response 0.33 s. Next-cycle times carry up to 10% jitter so
equal intervals do not re-synchronise into a burst every cycle. On a real deployment the
volume is 100 reads + 100 health pings per interval — at 5 minutes that is ~40 requests a
minute, and RAM stays in the tens of MB because each box holds a small state object, not a
process.

Three things worth knowing:

- **`settings.js` is git-ignored.** It holds real keys, so it must never be committed. `settings.example.js` is the committed template. Because it is ignored, `git pull` never overwrites it.
- **One bad entry cannot take down the others.** A missing `machineId`, a duplicate, or an unreadable file is reported on the dashboard and in the console as a plain sentence, and the remaining boxes keep running.
- **Edits take effect without a restart.** The file's mtime is checked every 10 seconds; press **Reload settings.js** on the dashboard, or just wait for the next tick, and the box list is rebuilt in place. Counters and history survive for boxes that still exist.

Each box is read and acted on independently, at its own interval. One slow `resume` operation never delays the others, and a box that is in cooldown is skipped instead of retrying.

When `settings.js` declares at least one server, the browser form is disabled — the dashboard shows the file path and the reload button instead, because two sources of truth for the same key is how keys get lost.

---

## Install on a 1 GB VPS

Tested shape: Debian/Ubuntu, Node 20+.

```bash
# 1. Node 20+ (skip if already installed)
node -v || curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs

# 2. Get the code
git clone <this-repo> ~/keep-it-alive && cd ~/keep-it-alive

# 3. Add swap — cheap insurance on a 1 GB box
sudo fallocate -l 1G /swapfile && sudo chmod 600 /swapfile
sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab

# 4. Run it
node server.js
```

On first start it prints an **access token**. That token is stored in `data/token.txt` (mode 600). Keep it.

### Reach the dashboard safely

The server binds to `127.0.0.1` on purpose — it holds an API key, so it should not face the internet. From your laptop:

```bash
ssh -L 8787:127.0.0.1:8787 user@your-vps
# then open http://127.0.0.1:8787
```

If you genuinely need it public, set `ACCESS_TOKEN` yourself and bind explicitly:

```bash
HOST=0.0.0.0 ACCESS_TOKEN='a-long-random-string' node server.js
```

The server refuses to bind to a non-loopback address unless `ACCESS_TOKEN` is set. That is deliberate: an open instance lets anyone spend your InstaBox quota and restart your bot.

### Keep it running across reboots

```bash
sudo cp deploy/keep-it-alive.service /etc/systemd/system/
sudo nano /etc/systemd/system/keep-it-alive.service   # set User= and WorkingDirectory=
sudo systemctl daemon-reload
sudo systemctl enable --now keep-it-alive
journalctl -u keep-it-alive -f
```

---

## First-run checklist

**Single box, no file editing:** use the form on the dashboard.

**Many boxes:** put them in `settings.js` before starting; the form is then disabled and the dashboard just reports.

1. Open the dashboard and enter the access token.
2. Paste the **public URL** of your sandbox, e.g. `https://3001-xxxxxxxx.instabox.tech`.
3. Paste your **InstaBox API key**. It is saved server-side at `data/config.json` (mode 600) and never returned to the browser — the page only ever shows a masked form like `ibk_jykq…kxuq`.
4. Click **List machines**, pick your machine, and it fills the ID field.
5. Set the interval (**5 minutes is a good default**) and **Save and start**.

The state cards now show the machine's real state, the run window, any cooldown, and every ping with its latency.

---

## Configuration reference

`data/config.json` — written by the dashboard, keep it private:

```json
{
  "publicUrl": "https://3001-xxxxxxxx.instabox.tech",
  "apiKey": "ibk_...",
  "machineId": "m_xxxxxxxxxxxx",
  "intervalSeconds": 300
}
```

Environment variables:

| Variable | Default | Notes |
|---|---|---|
| `PORT` | `8787` | Listen port |
| `SERVER_PORT` | — | Set by Pterodactyl/Wings for the allocated port; also switches the app into panel mode |
| `PANEL` | auto | `1` forces panel mode (bind `0.0.0.0`, expect `SERVER_PORT`) |
| `HOST` | `127.0.0.1`, `0.0.0.0` in panel mode | Interface to bind |
| `DASHBOARD_TOKEN` | generated into `data/token.txt` | Pins the dashboard token. Checked first, and the right variable to use on a panel |
| `ACCESS_TOKEN` | — | Legacy alias, still honoured. On the stock Node.js egg this variable is the *Git* token, so do not reuse it |
| `SETTINGS_FILE` | `./settings.js` | Alternate path for the multi-box config |
| `DATA_DIR` | `./data` | Where config and token live |
| `INSTABOX_BASE` | `https://api.instabox.sh` | Only change if the API moves |

The interval is clamped to **60–1500 seconds**. Anything above 25 minutes risks letting a 30-minute idle timer fire in the gap.

---

## Hosting on a Pterodactyl panel

Step-by-step walkthrough, including the admin route and a troubleshooting table: [`deploy/pterodactyl.md`](deploy/pterodactyl.md).

It works, because this is just a long-lived Node process with no database and no build step. A few panel-specific things decide whether it runs or restart-loops.

**Egg.** Import **node.js (generic)** from `eggs.pterodactyl.io` and pick the `nodejs_22` image (any of 12–25 works; this needs 20+).

**Variables to set on the server:**

| Variable | Value | Why |
|---|---|---|
| `MAIN_FILE` | `server.js` | The generic egg's default startup command points at `index.js`, so this is the one field you must not skip |
| `USER_UPLOAD` | `1` | If you upload the zip through the file manager instead of cloning |
| `GIT_ADDRESS` | `https://github.com/blacklord1556-art/keep-it-alive` | Alternative to uploading; pair with `AUTO_UPDATE=1` |
| `DASHBOARD_TOKEN` | a long random string | Without it a token is generated into `data/token.txt`, which is fine but easier to lose. Do not use the egg's `ACCESS_TOKEN` field — that one is for Git credentials |

**Startup command.** Edit it to `node /home/container/{{MAIN_FILE}}`. The stock command hardcodes `/home/container/index.js`.

**Port.** Assign an allocation. Wings injects `SERVER_PORT`, and the app binds `0.0.0.0:$SERVER_PORT` automatically — you do not set `PORT` or `HOST` by hand. Open the panel's allocation URL; you should get the token gate.

**"Running" detection.** Wings keeps the server marked *starting* until the console prints the string configured under **Running when the console shows**. This app prints `ready        dashboard is up` early, so set that field to `dashboard is up` (or just `ready`).

**Stop command.** The generic egg stops with `^C` (SIGINT). Both SIGINT and SIGTERM are handled and log a final state line, so stops look clean in the console.

**Persistence.** Everything under `/home/container` is the server volume, so `data/` and your `settings.js` survive restarts. `settings.js` is git-ignored, which also means a `git pull` won't clobber the keys you pasted into the file manager.

**Resources.** Idle footprint is roughly 40–50 MB RSS with a handful of boxes, so a 256 MB allocation is generous. No native modules are compiled, so `npm install` does nothing and cannot fail.

### The honest caveats

- **A panel that sleeps defeats the purpose.** Pterodactyl itself has no idle-sleep feature, but free hosts add their own suspension, expiry, or inactivity rules. If your panel slot stops when nobody is watching, the watchdog dies with it and nothing gets woken.
- **Free panels are usually game-shaped.** Many terms of service forbid non-game workloads, bots, or "abuse". Read your host's rules before moving a WhatsApp bot or a watchdog there; that is the host's call, not something this code can work around.
- **Consider what you are actually keeping alive.** If the panel slot genuinely runs 24/7, the better use of it is hosting the WhatsApp bot itself — it needs ~353 MB RSS and its `sessions/` folder, well within a 1 GB slot — and then you do not need a watchdog for InstaBox at all. This tool exists for boxes you cannot move.

---

## What the console shows

Coloured by level — green ok, yellow warn, red error, grey routine — with the box name in
cyan and a timestamp. Colours are written to stdout only: the dashboard's JSON log is always
plain text, so escape codes never reach the browser.

Automatic, with one wrinkle worth knowing: a panel container's stdout is a pipe, not a TTY,
yet the panel console renders ANSI. So *auto* means "a TTY **or** panel mode". Force it with
`COLOR=always` / `COLOR=never`, or turn it off with `NO_COLOR=1` (which wins over everything).

Routine `health 200` lines are suppressed to keep the console readable, except one heartbeat
every six cycles per box, so a quiet console still proves it is alive. State changes, wake /
resume / start, cooldowns and errors always print.

---

## API surface used

Taken from the published OpenAPI document (`https://api.instabox.sh/v1/openapi.json`) and verified against a live account:

```
GET  /v1/machines                        -> { machines: [...] }
GET  /v1/machines/{id}                   -> machine object          (never wakes it)
POST /v1/machines/{id}/wake              -> 200 + machine           (body {} only; refuses unknown fields)
POST /v1/machines/{id}/resume            -> 202 + operation         (requires Idempotency-Key)
POST /v1/machines/{id}/start             -> 202 + operation         (requires Idempotency-Key)
GET  /v1/operations/{id}?wait=20s        -> operation               (long-poll, capped at 30s)
POST /v1/machines/{id}/exec              -> { stdout, stderr, exitCode }
```

Notes that shaped the code:

- `wake` returns the machine, not an operation — so there is nothing to follow.
- `resume` and `start` require an `Idempotency-Key` header; a UUID is generated per call.
- Operations carry `state: queued | running | succeeded | failed`, and a `phase` for progress.
- Free-plan cooldowns refuse *every* route — `exec`, SSH, file reads, public URLs, `wake`, `resume`, `start` — with `409 machine_cooldown`, `retryable: true`, and `retryAfterSeconds`. Retrying inside one is pointless, so the loop waits instead.

The machine object carries `state`, `runStartedAt`, `cooldownUntil`, `autoSuspendedAt`, `maxRunMinutes` and `autoSuspendAfterSeconds`, which is why the dashboard can show real limits instead of a vague "online".

---

## Security notes

- The API key is written 0600 and never sent to the browser.
- All state-changing routes require the access token, compared in constant time.
- The dashboard is token-gated even on a public bind. If none is supplied it generates one into `data/token.txt` (0600) and prints it, rather than refusing to boot inside a container that would just restart-loop. Set `ACCESS_TOKEN` explicitly to pin it.
- Prefer the SSH tunnel. If you expose it publicly, put it behind HTTPS (Caddy/nginx) — a bare HTTP port leaks the token to anyone on the path.
- The **Restart bot process** button sends `pkill` inside your sandbox. It assumes a supervisor restarts the process, as InstaBox's `run.sh` loop does.

## GitHub Actions runner (no server needed)

If you have nowhere always-on to run the dashboard, GitHub Actions can run
the same check on a schedule instead: `.github/workflows/keepalive.yml` runs
`scripts/check-once.mjs` every 5 minutes. It does one cycle per box — ping
`/health` while running, wake / resume / start when down — then exits. The
repo is public, so Actions minutes are free.

Setup:

1. Repo **Settings -> Secrets and variables -> Actions -> New repository secret**:
   - `INSTABOX_API_KEY_1` .. `INSTABOX_API_KEY_5` — InstaBox keys, one per account
     (`_1` varnox-host, `_2` account 2, `_3` varnox-worker-3, `_4` account 4, `_5` account 5).
   A box whose secret is missing runs ping-only until its secret is added.
   Get the key from that account's InstaBox dashboard. Never paste a key in
   chat, in a file in this repo, or in an issue.
2. Open the repo's **Actions** tab, pick **Keep alive**, and press **Run workflow** to test one check right now.
3. The boxes it watches are the `BOXES` list at the top of `scripts/check-once.mjs`. To watch another machine, add an entry there (and a secret if it is on another InstaBox account).

Caveats:

- GitHub pauses scheduled workflows after 60 days with no pushes to the repo. Push any small commit now and then to keep the schedule alive.
- A run exits 1 when a box errors (bad key, health ping failed, wake/start failed) so the failure is visible in the Actions tab; cooldowns and transitional states exit 0.

---
## Licence

MIT. Do what you like with it.
