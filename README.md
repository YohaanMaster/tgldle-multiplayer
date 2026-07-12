# TGLdle Multiplayer

Competitive lobby mode for TGLdle: create a lobby, get a 5-letter code, everyone
joins, and you race to guess each challenge before the 10-second timer runs out.
Faster correct guesses score more points; wrong guesses score 0. The host can
set a fixed number of rounds, or run an unlimited lobby they end manually.

This needs a small always-on server (not just static hosting) because it has
to hold the lobby state, run the authoritative 10s timer, and know the secret
answer before anyone else does. See "Why a server?" at the bottom if you want
the reasoning.

## What's in this folder

```
tgldle-multiplayer/
  server.js                     the whole backend (Express + Socket.IO)
  package.json
  shared/challengeUtils.js      logic shared by server AND browser (see below)
  public/tgldle-multiplayer.html  the game page itself
  test/mock-and-run.js          automated smoke test (not needed to play - see below)
```

`shared/challengeUtils.js` is loaded two ways: the server pulls it in with
`require()`, and the browser loads the exact same file via
`<script src="/shared/challengeUtils.js">`. That's deliberate — it's the same
"fetch every guessable challenge once, then search/rank it locally" approach
the solo game uses, and it means the two sides can never disagree about how a
challenge's name is formatted or how search ranks results.

## 1. Run it on your own machine

You need [Node.js](https://nodejs.org) 18 or newer (for the built-in `fetch`).
Check with:

```bash
node -v
```

Then, from this folder:

```bash
npm install
npm start
```

You should see:

```
TGLdle multiplayer server listening on port 3000
```

Open **http://localhost:3000/tgldle-multiplayer.html** in your browser. You
can create a lobby there. To actually test *multiplayer* you need a second
"player" — easiest options:

- Open the same URL in a second browser tab/window (or an incognito window,
  so it doesn't share the first tab's login/session storage) and join with
  the code shown in the first tab.
- Or use a second device (see next section) — much more fun for actually
  feeling out the timing/competitive pressure.

Stop the server with `Ctrl+C` in the terminal.

## 2. Test across your own devices (phone + laptop, same WiFi)

This is the best way to actually feel out the 10-second timer and scoring
before you commit to a real deploy.

1. Make sure your laptop and phone are on the **same WiFi network**.
2. Find your laptop's local network IP address:
   - **Mac**: System Settings → Wi-Fi → Details (or run `ipconfig getifaddr en0` in Terminal)
   - **Windows**: run `ipconfig` in Command Prompt, look for "IPv4 Address" under your WiFi adapter
   - **Linux**: run `hostname -I` or `ip addr`
   - It'll look something like `192.168.1.42`.
3. Start the server as above (`npm start`).
4. On your laptop, go to `http://localhost:3000/tgldle-multiplayer.html` and
   create a lobby.
5. On your phone's browser, go to `http://<that-ip>:3000/tgldle-multiplayer.html`
   (e.g. `http://192.168.1.42:3000/tgldle-multiplayer.html`) and join with the
   lobby code.

If your phone can't connect, it's almost always one of:
- Different WiFi network (some phones default to cellular data even on WiFi — double check)
- A firewall on your laptop blocking incoming connections on port 3000 (macOS
  will usually pop up an "allow incoming connections?" prompt the first time —
  say yes)
- A "guest" or "isolated" WiFi network that blocks devices from seeing each
  other (common on public/office WiFi, not home networks) — if so, this
  method won't work and you should skip to deploying (below), which sidesteps
  local networking entirely.

## 3. Run the automated smoke test (optional)

There's a scripted test that spins up the real server with a mocked API
response (so it doesn't need real network access) and drives two simulated
players through a full game — create, join, start, guess correctly/incorrectly,
round timing out, and the game ending after the configured round count. It's
here mostly so you (or I, if you ask for more changes later) can catch
regressions quickly without manually clicking through a whole game:

```bash
npm install --no-save socket.io-client   # only needed once, it's a test-only dependency
node test/mock-and-run.js
```

It takes about 30 seconds (it actually waits out the real timers) and prints
`ALL CHECKS PASSED` at the end if everything's working.

## 4. Deploying so friends can actually join from anywhere

Local network testing only works if everyone's on the same WiFi. For a real
game with friends elsewhere, deploy the server somewhere reachable on the
internet. Two solid, cheap options that support the long-lived WebSocket
connections this needs (regular serverless hosts like Vercel/Netlify functions
do **not** support this - they time out mid-connection):

- **[Fly.io](https://fly.io)** — has a small free allowance, deploys via a CLI
  (`fly launch` in this folder, it auto-detects the Node app).
- **[Railway](https://railway.app)** — connect your GitHub repo, it builds and
  deploys automatically on push. Also has a small free tier, then usage-based
  pricing (a lobby server like this idling most of the time will cost very
  little - a few dollars a month at most for casual use).

Either way, the steps are basically:
1. Push this folder to a GitHub repo (or just this project if it's separate
   from your main site's repo).
2. Connect that repo to Fly.io or Railway.
3. It runs `npm install` then `npm start` automatically (that's what the
   `package.json` `scripts` are for).
4. You get a public URL like `https://tgldle-mp.fly.dev`. Share
   `https://tgldle-mp.fly.dev/tgldle-multiplayer.html` and the lobby code with
   friends - no shared WiFi needed.
5. Link to that URL from your existing static site's nav (a plain `<a href="https://tgldle-mp.fly.dev/tgldle-multiplayer.html">Multiplayer</a>` is enough - there's no build integration needed since it's a separate page).

I didn't wire up a specific host's config file (like a `fly.toml`) since I
don't know which one you'll pick - happy to write one once you've decided.

## How a round actually works (for reference)

1. Host creates a lobby: sets minimum tier and either a fixed round count or
   unlimited mode. Gets back a 5-letter code.
2. Others join with that code before the host starts the game (you can't join
   mid-game currently - see "Known limitations").
3. Host clicks **Start Game**. A 3-second "get ready" countdown plays for
   everyone.
4. The server picks a random not-yet-used challenge and starts a **10 second**
   timer. Everyone sees the tier and "first added" date (same info the solo
   game's "Challenge Intel" panel shows) but nothing that reveals the name -
   you search for it the same way as solo play.
5. Each player gets **one guess**. As soon as you submit, you're locked out
   for that round and see a "waiting" state.
6. The round ends the moment either the 10s timer runs out *or* everyone
   connected has submitted a guess (so a round with 2 people who both answer
   in 2 seconds doesn't sit around waiting for the other 8).
7. **Scoring**: wrong guess (or no guess) = 0. Correct guesses are scored on a
   curve based on how much time was left when you answered - answering
   near-instantly is worth close to the max (100), answering right at the
   buzzer is worth close to the minimum (10). This is calculated using the
   *server's* clock the moment your guess arrives, not your phone's clock, so
   nobody can fudge it by messing with their device's time.
8. The answer and everyone's result for that round are revealed, the
   leaderboard updates, then after a few seconds the next round starts
   automatically.
9. **Fixed mode**: this repeats until the configured round count is hit, then
   final standings are shown automatically - the host can't end it early.
   **Unlimited mode**: this repeats until the host clicks **End Game**
   (visible to them at any point once the game has started), which ends it
   immediately and shows final standings.

## Known limitations (worth knowing before you show this to friends)

- **No mid-game joining.** If the game has already started, `join_lobby` is
  rejected. Would be a reasonable follow-up if you want people to be able to
  drop in late.
- **Reconnect works, but only within the same lobby's lifetime.** If your
  phone locks/refreshes, it'll try to silently rejoin using a session token
  saved in `localStorage`. If the server process itself restarts (e.g. a
  redeploy), all lobby state is lost, since it's only kept in memory - nothing
  is persisted to disk or a database.
- **The challenge cache refreshes every 30 minutes** on the server, so a
  brand new clear/challenge added on goldberries.net could take up to that
  long to become guessable in a live lobby.

## Why a server? (context, if you're curious)

The solo game runs entirely as static files because the "trust" boundary
doesn't matter - you're the only one who could "cheat," and there's nothing to
cheat at. Multiplayer is different: something has to (a) hold the secret
answer without ever sending it to a browser before reveal, (b) time everyone
against a single fair clock instead of trusting each device's own clock, and
(c) keep score in one authoritative place everyone agrees on. Static hosting
has no code running anywhere except in each visitor's own browser, so none of
that is possible - hence the small Node server here.
