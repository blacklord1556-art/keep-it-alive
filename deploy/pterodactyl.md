# Hosting Keep It Alive on a Pterodactyl panel

Applies to Pterodactyl and its close relatives (Pelican, and most "Ptero" hosting
resellers). It is a long-lived Node process with no database and no build step, so a
panel runs it fine — the work is in four settings, not in the code.

There are two situations. Pick yours first, because they diverge immediately.

---

## A. You rent a server on someone's panel

You have a client login, not admin. You cannot import an egg; you can only choose from
what the host installed.

1. **Create a server** and choose the egg named **`node.js generic`**, `Node.js`, or
   `Generic Node.js`. If the only eggs on offer are game eggs (Minecraft, Rust, ARK…),
   stop: that host cannot run this, and you should ask support whether a Node.js egg
   exists before paying for anything.
2. **Allocate memory.** 256 MB is enough. The process sits around 40–50 MB with a few
   boxes and there are no native modules to compile.
3. **Startup tab → variables:**

   | Variable | Value |
   |---|---|
   | `MAIN_FILE` | `server.js` |
   | `USER_UPLOAD` | `1` (you will upload files) |
   | `AUTO_UPDATE` | `0` |

   Leave `GIT_ADDRESS`, `NODE_PACKAGES`, `UNNODE_PACKAGES`, `NODE_ARGS` and `USERNAME` empty.
4. **Startup command.** Replace whatever is there with the line for your layout:

   ```bash
   # if server.js sits in /home/container
   /usr/local/bin/node /home/container/server.js

   # if you unzipped and got a keep-it-alive/ subfolder
   /usr/local/bin/node /home/container/keep-it-alive/server.js
   ```

   Do this even if the stock command looks right. The stock command tests
   `[[ "${MAIN_FILE}" == "*.js" ]]`, which compares against the literal text `*.js`, so it
   is false for a real filename and the egg falls through to `ts-node`. An explicit `node`
   line removes the ambiguity.
5. **Upload the files.** Either:
   - **Git route (cleanest):** set `GIT_ADDRESS=https://github.com/blacklord1556-art/keep-it-alive`
     and `AUTO_UPDATE=1`, save, then press **Reinstall Server**. The egg's install script
     clones into `/home/container`.
   - **Zip route:** File Manager → Upload `keep-it-alive.zip` → right-click → **Unarchive**.
     This produces `/home/container/keep-it-alive/…`, hence the second startup command above.
     The `node_modules` folder is irrelevant: there are no dependencies.
6. **Create `settings.js`.** File Manager → `/home/container` (or `/home/container/keep-it-alive`)
   → new file `settings.js` → paste the list of boxes:

   ```js
   export default {
     intervalSeconds: 300,
     servers: [
       { name: 'xeon-xmd', machineId: 'm_…', apiKey: 'ibk_…', publicUrl: 'https://3001-….instabox.tech' },
     ],
   }
   ```

   This file is git-ignored in the repo, so a later `git pull` will not overwrite it.
7. **Pin the dashboard password.** Add an environment variable `DASHBOARD_TOKEN` with a
   long random string. Do **not** use the egg's `ACCESS_TOKEN` field for this — in the
   stock Node.js egg that variable carries Git credentials, and this app deliberately
   prefers `DASHBOARD_TOKEN` so a GitHub token can never become your dashboard password.
   If you set neither, a token is generated into `data/token.txt` and printed in the console.
8. **Start.** Console should print:

   ```
     Keep It Alive
     listening    http://0.0.0.0:<SERVER_PORT>
     boxes        1 from settings.js  (panel mode)
     - xeon-xmd   m_…  every 300s
     ready        dashboard is up
   ```

9. **Open the allocation.** The panel shows the address (often `ip:port`, or a proxied
   subdomain if the host provides one). You should get the token gate; paste `DASHBOARD_TOKEN`.

---

## B. You own the panel (admin)

1. **Import the egg.** Admin → Nests → Import Egg, using
   `https://raw.githubusercontent.com/pterodactyl/generic-eggs/main/nodejs/egg-node-js-generic.json`,
   or download it from `eggs.pterodactyl.io` (egg: *node.js generic*). Image
   `ghcr.io/pterodactyl/yolks:nodejs_22`.
2. **Fix the process config before creating servers.** Edit the egg:
   - *Stop command:* `^C` (default is fine — the app handles SIGINT).
   - *Startup detection:* open the "Done" JSON and replace it with:

     ```json
     { "done": ["dashboard is up"] }
     ```

     Without this the server stays marked **starting** forever, because the egg waits for
     `change this text 1`.
3. **Startup command** on the egg:

   ```bash
   if [ -f /home/container/package.json ]; then /usr/local/bin/npm install --omit=dev; fi; /usr/local/bin/node /home/container/{{MAIN_FILE}}
   ```

4. **Node + allocation.** Add the port/domain allocation on the node before creating the server.
5. **Create the server** with 256 MB RAM and 1 GB disk, `MAIN_FILE=server.js`, and a
   `DASHBOARD_TOKEN` variable in the egg's variables list so every server gets one.
6. Continue from step 5 of section A (upload the files, create `settings.js`).

---

## After it is up

- **Editing keys later:** File Manager → `settings.js` → Save → dashboard → **Reload settings.js**.
  No restart, no lost counters.
- **Watching more boxes:** add entries to the same file. One panel server can drive every
  sandbox you own; 50 boxes cost the same RAM as one.
- **Restarting the panel server** re-runs the first check immediately, so you do not wait a
  full interval to see state.

## Panel-specific problems

| Symptom | Cause | Fix |
|---|---|---|
| Stuck on **starting**, console shows the app running | Egg's done-detection still says `change this text 1` | Set it to `dashboard is up` (admin / startup tab) |
| `Cannot find module '/home/container/index.js'` | Startup command not overridden | Use `/usr/local/bin/node /home/container/server.js` |
| `ERR_MODULE_NOT_FOUND` for `pterodactyl` or `ts-node` | Egg fell through to the `ts-node` branch | Same override as above |
| Token gate rejects the token you set | You set the egg's `ACCESS_TOKEN` (Git variable) instead of `DASHBOARD_TOKEN` | Set `DASHBOARD_TOKEN`, restart |
| Blank page, but `/api/health` answers | You opened the wrong allocation port | Use the port the panel lists for this server |
| `boxes 0 from store`, no cards | `settings.js` missing or has no valid `servers` | Check the console line `settings.js  <reason>` |
| Every box shows `HTTP 401` / `unauthorized` | The InstaBox key cannot read that machine | Re-issue a key with `machines:read` + `machines:write` |

## The part no panel fixes

A panel gives you a process supervisor. It does **not** give you a machine that runs
forever. If your host suspends idle servers, expires free slots, or forbids non-game
workloads, the watchdog dies with the thing it was watching. Confirm the host's rules
before you rely on this, and remember that if the slot really does run 24/7, hosting the
WhatsApp bot there directly is a better use of it than watching a sandbox elsewhere.
