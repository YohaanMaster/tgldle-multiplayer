const path = require("path");
const crypto = require("crypto");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const ChallengeUtils = require("./shared/challengeUtils.js");

const PORT = process.env.PORT || 3000;
const DEFAULT_ROUND_DURATION_MS = 10000;
const ALLOWED_ROUND_DURATIONS_MS = [10000, 30000, 60000]; // cheetah / rabbit / turtle
const COUNTDOWN_MS = 3000; // brief "get ready" beat before each round
const REVEAL_MS = 6000; // how long the answer + updated leaderboard is shown before advancing
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I - easy to read aloud/type

const app = express();
app.use(express.static(path.join(__dirname, "public")));
app.use("/shared", express.static(path.join(__dirname, "shared")));

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

// ---------------------------------------------------------------------------
// Shared challenge cache. Loaded once at startup and re-used by every lobby.
// This is the server's OWN private copy - clients never see which id is the
// current round's target until reveal, even though they hold an equivalent
// full public list client-side for their own autocomplete search.
// ---------------------------------------------------------------------------
let challengeCache = [];
let challengeCacheLoadedAt = 0;
const CACHE_REFRESH_MS = 30 * 60 * 1000; // refresh every 30 min so new clears/challenges show up eventually

// Per-challenge "who's cleared this" cache (the same info the solo game's
// Clear History panel shows). Only ever fetched for a challenge AFTER it's
// been revealed as a round's answer, so there's no risk of it leaking the
// answer early - by the time we ask for it, everyone already knows the name.
// Cleared whenever the main challenge cache refreshes so submissions don't
// go permanently stale across a long-running server process.
const submissionsCache = new Map(); // challengeId -> array of {playerName, date}

async function ensureChallengeCache() {
    const isStale = Date.now() - challengeCacheLoadedAt > CACHE_REFRESH_MS;
    if (challengeCache.length > 0 && !isStale) return challengeCache;
    try {
        const fresh = await ChallengeUtils.loadAllChallenges(4);
        if (fresh.length > 0) {
            challengeCache = fresh;
            challengeCacheLoadedAt = Date.now();
            submissionsCache.clear();
        }
    } catch (e) {
        console.error("Failed to load challenge cache", e);
        // keep serving the previous cache (even if stale) rather than an empty pool
    }
    return challengeCache;
}
ensureChallengeCache();

function challengeById(id) {
    return challengeCache.find((c) => c.id === id) || null;
}

async function fetchChallengeSubmissions(challengeId) {
    if (submissionsCache.has(challengeId)) return submissionsCache.get(challengeId);
    try {
        const res = await fetch(`${ChallengeUtils.API}/challenge?id=${challengeId}&submissions=true&depth=1`);
        const data = await res.json();
        const submissions = (data.submissions || [])
            .map((s) => ({
                playerName: (s.player && s.player.name) || "Unknown",
                date: s.date_achieved ? s.date_achieved.split("T")[0] : null,
            }))
            .sort((a, b) => (a.date || "").localeCompare(b.date || ""));
        submissionsCache.set(challengeId, submissions);
        return submissions;
    } catch (e) {
        console.error("Failed to load submissions for challenge", challengeId, e);
        return [];
    }
}

// ---------------------------------------------------------------------------
// Lobby state
// ---------------------------------------------------------------------------
const lobbies = new Map(); // code -> lobby

function generateCode() {
    let code;
    do {
        code = Array.from({ length: 5 }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join("");
    } while (lobbies.has(code));
    return code;
}

function makeLobby({ hostName, minTier, roundMode, roundCount, roundDurationMs, guessMode }) {
    const code = generateCode();
    const lobby = {
        code,
        minTier,
        roundMode, // 'fixed' | 'unlimited'
        roundCount: roundMode === "fixed" ? Math.max(1, Math.min(50, roundCount || 10)) : null,
        roundDurationMs: ALLOWED_ROUND_DURATIONS_MS.includes(roundDurationMs) ? roundDurationMs : DEFAULT_ROUND_DURATION_MS,
        guessMode: guessMode === "unlimited" ? "unlimited" : "single", // 'single' guess per round, or unlimited guesses until correct
        state: "lobby", // lobby | countdown | round | reveal | ended
        hostId: null,
        players: new Map(), // playerId -> player
        usedChallengeIds: new Set(),
        currentRound: null, // { index, target, startedAt, duration, guesses: Map(playerId -> guess) }
        currentReveal: null, // snapshot of the last round_reveal payload, kept until the next round starts
        countdownEndsAt: null, // timestamp the current countdown finishes, so late joiners can compute remaining ms
        roundIndex: 0,
        timer: null,
        createdAt: Date.now(),
    };
    lobbies.set(code, lobby);
    return lobby;
}

function makePlayer(name) {
    return {
        id: crypto.randomUUID(),
        token: crypto.randomUUID(),
        name: (name || "Player").slice(0, 24),
        socketId: null,
        connected: true,
        score: 0,
        hasGuessedThisRound: false,
        lastRoundPoints: null,
        joinedAt: Date.now(),
    };
}

function publicPlayer(p) {
    return {
        id: p.id,
        name: p.name,
        connected: p.connected,
        score: p.score,
        lastRoundPoints: p.lastRoundPoints,
        isHost: false, // filled in by caller
    };
}

function publicLobbyState(lobby) {
    const players = Array.from(lobby.players.values())
        .map((p) => Object.assign(publicPlayer(p), { isHost: p.id === lobby.hostId }))
        .sort((a, b) => b.score - a.score);

    return {
        code: lobby.code,
        minTier: lobby.minTier,
        roundMode: lobby.roundMode,
        roundCount: lobby.roundCount,
        roundDurationMs: lobby.roundDurationMs,
        guessMode: lobby.guessMode,
        state: lobby.state,
        roundIndex: lobby.roundIndex,
        hostId: lobby.hostId,
        players,
    };
}

function connectedPlayers(lobby) {
    return Array.from(lobby.players.values()).filter((p) => p.connected);
}

// Snapshot of "whatever is currently happening" in a lobby, handed to anyone
// joining or rejoining so their client can render the right screen instead of
// waiting for a broadcast event they may have missed entirely (e.g. joining
// mid-countdown, or reconnecting partway through a round/reveal).
function resyncPayload(lobby, player) {
    const payload = {};
    if (lobby.state === "countdown" && lobby.countdownEndsAt) {
        payload.countdownMs = Math.max(0, lobby.countdownEndsAt - Date.now());
    }
    if (lobby.state === "round" && lobby.currentRound) {
        payload.roundInProgress = {
            roundIndex: lobby.currentRound.index,
            totalRounds: lobby.roundCount,
            duration: lobby.currentRound.duration,
            startedAt: lobby.currentRound.startedAt,
            intel: ChallengeUtils.sanitizeChallengeForRound(lobby.currentRound.target),
            submissions: lobby.currentRound.submissions,
            hasGuessed: player ? player.hasGuessedThisRound : false,
        };
    }
    if (lobby.state === "reveal" && lobby.currentReveal) {
        payload.reveal = lobby.currentReveal;
    }
    if (lobby.state === "ended") {
        payload.ended = { standings: publicLobbyState(lobby).players };
    }
    return payload;
}

function broadcastLobbyUpdate(lobby) {
    io.to(lobby.code).emit("lobby_update", publicLobbyState(lobby));
}

function clearLobbyTimer(lobby) {
    if (lobby.timer) {
        clearTimeout(lobby.timer);
        lobby.timer = null;
    }
}

function destroyLobbyIfEmpty(lobby) {
    if (connectedPlayers(lobby).length === 0) {
        clearLobbyTimer(lobby);
        lobbies.delete(lobby.code);
        return true;
    }
    return false;
}

// ---------------------------------------------------------------------------
// Round lifecycle
// ---------------------------------------------------------------------------

async function beginCountdown(lobby) {
    lobby.state = "countdown";
    lobby.currentReveal = null;
    lobby.countdownEndsAt = Date.now() + COUNTDOWN_MS;
    io.to(lobby.code).emit("round_countdown", { ms: COUNTDOWN_MS });
    broadcastLobbyUpdate(lobby);

    clearLobbyTimer(lobby);
    lobby.timer = setTimeout(() => startRound(lobby), COUNTDOWN_MS);
}

async function startRound(lobby) {
    await ensureChallengeCache();

    const pool = challengeCache.filter(
        (c) => ((c.difficulty && c.difficulty.sort) || 0) >= lobby.minTier && !lobby.usedChallengeIds.has(c.id)
    );
    const finalPool = pool.length > 0 ? pool : challengeCache.filter((c) => ((c.difficulty && c.difficulty.sort) || 0) >= lobby.minTier);
    if (finalPool.length === 0) {
        io.to(lobby.code).emit("lobby_error", { message: "No challenges available for this tier filter." });
        return;
    }
    if (pool.length === 0) {
        lobby.usedChallengeIds.clear(); // everyone's seen everything - reset and keep playing
    }

    const target = finalPool[Math.floor(Math.random() * finalPool.length)];
    lobby.usedChallengeIds.add(target.id);
    lobby.roundIndex += 1;

    for (const p of lobby.players.values()) {
        p.hasGuessedThisRound = false;
        p.lastRoundPoints = null;
    }

    // Fetched BEFORE the round starts and BEFORE the timer begins - this is a
    // clue, same as tier/added-date, not a post-round reveal extra. It's safe
    // to show pre-answer because it's just clearer names + dates, never the
    // challenge's own name/map/campaign/id (sanitizeChallengeForRound already
    // guards those separately).
    const submissions = await fetchChallengeSubmissions(target.id);

    lobby.currentRound = {
        index: lobby.roundIndex,
        target,
        startedAt: Date.now(),
        duration: lobby.roundDurationMs,
        guesses: new Map(),
        submissions,
    };
    lobby.state = "round";
    lobby.countdownEndsAt = null;

    io.to(lobby.code).emit("round_start", {
        roundIndex: lobby.roundIndex,
        totalRounds: lobby.roundCount,
        duration: lobby.roundDurationMs,
        startedAt: lobby.currentRound.startedAt,
        intel: ChallengeUtils.sanitizeChallengeForRound(target),
        submissions,
    });
    broadcastLobbyUpdate(lobby);

    clearLobbyTimer(lobby);
    lobby.timer = setTimeout(() => endRound(lobby), lobby.roundDurationMs);
}

function endRound(lobby) {
    if (lobby.state !== "round" || !lobby.currentRound) return;
    clearLobbyTimer(lobby);

    const round = lobby.currentRound;
    const target = round.target;

    const results = Array.from(round.guesses.values()).sort((a, b) => a.elapsedMs - b.elapsedMs);

    for (const g of results) {
        const player = lobby.players.get(g.playerId);
        if (!player) continue;
        player.score += g.points;
        player.lastRoundPoints = g.points;
    }

    lobby.state = "reveal";

    const revealPayload = {
        roundIndex: round.index,
        target: {
            name: ChallengeUtils.formatChallengeName(target),
            tier: target.difficulty ? target.difficulty.sort : null,
            tierName: target.difficulty ? target.difficulty.name : null,
        },
        guesses: results.map((g) => ({
            playerId: g.playerId,
            playerName: (lobby.players.get(g.playerId) || {}).name || "?",
            guessName: g.guessName,
            correct: g.correct,
            elapsedMs: g.elapsedMs,
            points: g.points,
        })),
        submissions: round.submissions,
    };
    lobby.currentReveal = revealPayload;

    io.to(lobby.code).emit("round_reveal", revealPayload);
    broadcastLobbyUpdate(lobby);
    lobby.currentRound = null;

    const isLastFixedRound = lobby.roundMode === "fixed" && lobby.roundIndex >= lobby.roundCount;
    if (isLastFixedRound) {
        lobby.timer = setTimeout(() => finishGame(lobby), REVEAL_MS);
    } else {
        lobby.timer = setTimeout(() => beginCountdown(lobby), REVEAL_MS);
    }
}

function finishGame(lobby) {
    clearLobbyTimer(lobby);
    lobby.state = "ended";
    lobby.currentRound = null;
    lobby.currentReveal = null;
    io.to(lobby.code).emit("game_ended", { standings: publicLobbyState(lobby).players });
    broadcastLobbyUpdate(lobby);
}

function maybeEndRoundEarly(lobby) {
    if (lobby.state !== "round" || !lobby.currentRound) return;
    const connected = connectedPlayers(lobby);
    if (connected.length === 0) return;
    const allGuessed = connected.every((p) => p.hasGuessedThisRound);
    if (allGuessed) endRound(lobby);
}

// ---------------------------------------------------------------------------
// Socket handlers
// ---------------------------------------------------------------------------

io.on("connection", (socket) => {
    socket.on("create_lobby", async ({ name, minTier, roundMode, roundCount, roundDurationMs, guessMode }, cb) => {
        try {
            await ensureChallengeCache();
            const lobby = makeLobby({
                hostName: name,
                minTier: Math.max(4, Math.min(30, parseInt(minTier, 10) || 8)),
                roundMode: roundMode === "unlimited" ? "unlimited" : "fixed",
                roundCount: parseInt(roundCount, 10),
                roundDurationMs: parseInt(roundDurationMs, 10),
                guessMode,
            });
            const player = makePlayer(name);
            player.socketId = socket.id;
            lobby.hostId = player.id;
            lobby.players.set(player.id, player);

            socket.join(lobby.code);
            socket.data.lobbyCode = lobby.code;
            socket.data.playerId = player.id;

            cb({ ok: true, code: lobby.code, playerId: player.id, token: player.token, lobby: publicLobbyState(lobby) });
            broadcastLobbyUpdate(lobby);
        } catch (e) {
            console.error(e);
            cb({ ok: false, error: "Failed to create lobby." });
        }
    });

    socket.on("join_lobby", async ({ code, name }, cb) => {
        const lobby = lobbies.get((code || "").toUpperCase());
        if (!lobby) return cb({ ok: false, error: "Lobby not found." });
        if (lobby.state === "ended") return cb({ ok: false, error: "This game has already ended." });

        const player = makePlayer(name);
        player.socketId = socket.id;
        lobby.players.set(player.id, player);

        socket.join(lobby.code);
        socket.data.lobbyCode = lobby.code;
        socket.data.playerId = player.id;

        const payload = { ok: true, code: lobby.code, playerId: player.id, token: player.token, lobby: publicLobbyState(lobby) };
        Object.assign(payload, resyncPayload(lobby, player));

        cb(payload);
        broadcastLobbyUpdate(lobby);
    });

    socket.on("rejoin_lobby", async ({ code, playerId, token }, cb) => {
        const lobby = lobbies.get((code || "").toUpperCase());
        if (!lobby) return cb({ ok: false, error: "Lobby not found." });
        const player = lobby.players.get(playerId);
        if (!player || player.token !== token) return cb({ ok: false, error: "Could not rejoin - invalid session." });

        player.socketId = socket.id;
        player.connected = true;
        socket.join(lobby.code);
        socket.data.lobbyCode = lobby.code;
        socket.data.playerId = player.id;

        const payload = { ok: true, code: lobby.code, playerId: player.id, token: player.token, lobby: publicLobbyState(lobby) };
        Object.assign(payload, resyncPayload(lobby, player));
        cb(payload);
        broadcastLobbyUpdate(lobby);
    });

    socket.on("start_game", (_data, cb) => {
        const lobby = lobbies.get(socket.data.lobbyCode);
        if (!lobby) return cb && cb({ ok: false, error: "Lobby not found." });
        if (socket.data.playerId !== lobby.hostId) return cb && cb({ ok: false, error: "Only the host can start the game." });
        if (lobby.state !== "lobby") return cb && cb({ ok: false, error: "Game already started." });
        if (connectedPlayers(lobby).length === 0) return cb && cb({ ok: false, error: "No players in lobby." });

        cb && cb({ ok: true });
        beginCountdown(lobby);
    });

    socket.on("submit_guess", ({ challengeId }, cb) => {
        const lobby = lobbies.get(socket.data.lobbyCode);
        if (!lobby || lobby.state !== "round" || !lobby.currentRound) {
            return cb && cb({ ok: false, error: "No active round." });
        }
        const player = lobby.players.get(socket.data.playerId);
        if (!player) return cb && cb({ ok: false, error: "Unknown player." });
        if (player.hasGuessedThisRound) return cb && cb({ ok: false, error: "You already guessed this round." });

        const round = lobby.currentRound;
        const elapsedMs = Math.max(0, Math.min(round.duration, Date.now() - round.startedAt));
        const timeRemainingMs = round.duration - elapsedMs;
        const guessed = challengeById(challengeId);
        const correct = !!guessed && guessed.id === round.target.id;
        const points = correct ? ChallengeUtils.computePoints(timeRemainingMs, round.duration) : 0;

        // Single-guess lobbies: any submission locks the player out for the
        // round. Unlimited-guess lobbies: only a correct guess locks them out
        // - a wrong guess just lets them keep trying until time runs out.
        const locksPlayer = lobby.guessMode !== "unlimited" || correct;
        if (locksPlayer) player.hasGuessedThisRound = true;

        // Keep the latest guess on record for the reveal panel (in unlimited
        // mode this means their last attempt if they never got it, or the
        // correct one once they do). Once correct is recorded, never
        // overwrite it - locksPlayer already prevents further submissions
        // after that anyway, but this keeps intent explicit.
        const existing = round.guesses.get(player.id);
        if (!existing || !existing.correct) {
            round.guesses.set(player.id, {
                playerId: player.id,
                challengeId: challengeId,
                guessName: guessed ? ChallengeUtils.formatChallengeName(guessed) : "Unknown",
                correct,
                elapsedMs,
                points,
            });
        }

        cb && cb({ ok: true, correct, points, locked: locksPlayer });

        // Live leaderboard nudge: everyone sees whether that player got it
        // right or wrong (red/green) the instant they answer. This doesn't
        // reveal what they guessed or the actual target, just correct/wrong -
        // same info that's coming in the reveal a few seconds later anyway.
        io.to(lobby.code).emit("player_answered", { playerId: player.id, correct });

        maybeEndRoundEarly(lobby);
    });

    socket.on("end_game", (_data, cb) => {
        const lobby = lobbies.get(socket.data.lobbyCode);
        if (!lobby) return cb && cb({ ok: false, error: "Lobby not found." });
        if (socket.data.playerId !== lobby.hostId) return cb && cb({ ok: false, error: "Only the host can end the game." });
        if (lobby.roundMode !== "unlimited") return cb && cb({ ok: false, error: "Fixed-round lobbies can't be ended early." });
        if (lobby.state === "ended") return cb && cb({ ok: false, error: "Game already ended." });

        cb && cb({ ok: true });
        finishGame(lobby);
    });

    // Explicit "leave" (user clicked a Leave Lobby button): unlike a dropped
    // connection, this fully removes the player rather than just marking them
    // offline, so they don't linger in the player list or leaderboard. If
    // they were the host, hand hosting off to another connected player.
    socket.on("leave_lobby", (_data, cb) => {
        const lobby = lobbies.get(socket.data.lobbyCode);
        if (lobby) {
            const player = lobby.players.get(socket.data.playerId);
            if (player) {
                lobby.players.delete(player.id);
                if (lobby.hostId === player.id) {
                    const next = connectedPlayers(lobby)[0];
                    lobby.hostId = next ? next.id : null;
                }
                socket.leave(lobby.code);
                maybeEndRoundEarly(lobby);
                if (!destroyLobbyIfEmpty(lobby)) broadcastLobbyUpdate(lobby);
            }
        }
        socket.data.lobbyCode = null;
        socket.data.playerId = null;
        cb && cb({ ok: true });
    });

    socket.on("disconnect", () => handleDisconnect(socket));

    function handleDisconnect(socket) {
        const lobby = lobbies.get(socket.data.lobbyCode);
        if (!lobby) return;
        const player = lobby.players.get(socket.data.playerId);
        if (player && player.socketId === socket.id) {
            player.connected = false;
            player.socketId = null;
        }
        broadcastLobbyUpdate(lobby);
        maybeEndRoundEarly(lobby);
        destroyLobbyIfEmpty(lobby);
    }
});

server.listen(PORT, () => {
    console.log(`TGLdle multiplayer server listening on port ${PORT}`);
});
