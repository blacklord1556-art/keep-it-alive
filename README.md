# Keep It Alive

A small self-hosted dashboard that keeps an InstaBox sandbox from going idle, and tells you the truth about its state.

It runs on a cheap 1 GB VPS. No database, no build step, **zero npm dependencies** — Node 20+ and nothing else.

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
| `HOST` | `127.0.0.1` | Non-loopback requires `ACCESS_TOKEN` |
| `ACCESS_TOKEN` | generated | Overrides the stored token |
| `DATA_DIR` | `./data` | Where config and token live |
| `INSTABOX_BASE` | `https://api.instabox.sh` | Only change if the API moves |

The interval is clamped to **60–1500 seconds**. Anything above 25 minutes risks letting a 30-minute idle timer fire in the gap.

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
- The dashboard refuses a non-loopback bind without an explicit `ACCESS_TOKEN`.
- Prefer the SSH tunnel. If you expose it publicly, put it behind HTTPS (Caddy/nginx) — a bare HTTP port leaks the token to anyone on the path.
- The **Restart bot process** button sends `pkill` inside your sandbox. It assumes a supervisor restarts the process, as InstaBox's `run.sh` loop does.

## Licence

MIT. Do what you like with it.
