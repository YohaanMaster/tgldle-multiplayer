// Not part of the shipped app - just used to smoke-test server.js locally
// without real network access to goldberries.net.
const realFetch = global.fetch;

function fakeChallenge(id, name, tierSort, mapId, campaignId) {
    return {
        challenge_id: id,
        campaign_id: campaignId,
        map_id: mapId,
        difficulty_id: 100 + tierSort,
        objective_id: 1,
        date_created: "2025-01-01T00:00:00Z",
    };
}

// Build a minimal fake response shaped like top-golden-list.php's output,
// AFTER the server's own JSON parsing (i.e. we fake at the fetch/json level).
function buildFakePayload() {
    const maps = {
        "501": { id: 501, name: "Test Map Alpha", campaign_id: 900 },
        "502": { id: 502, name: "𝐆𝐋𝐎𝐑𝐈𝐀 𝐒𝐔𝐁𝐌𝐄𝐑𝐒𝐈", campaign_id: 900 },
    };
    const campaigns = {
        "900": { id: 900, name: "Test Campaign" },
    };
    const challenges = [
        { id: 1, map_id: 501, campaign_id: null, objective: { name: "Golden Berry" }, difficulty: { id: 108, sort: 8, name: "Tier 8" }, date_created: "2025-01-01T00:00:00Z" },
        { id: 2, map_id: 502, campaign_id: null, objective: { name: "Golden Berry" }, difficulty: { id: 111, sort: 11, name: "Tier 11" }, date_created: "2025-02-01T00:00:00Z" },
        { id: 3, map_id: null, campaign_id: 900, objective: { name: "Deathless" }, difficulty: { id: 114, sort: 14, name: "Tier 14" }, date_created: "2025-03-01T00:00:00Z" },
    ];
    return { challenges, maps, campaigns };
}

global.fetch = async (url) => {
    if (String(url).includes("goldberries.net")) {
        return { json: async () => buildFakePayload() };
    }
    return realFetch(url);
};

const { io: ioClient } = require("socket.io-client");

process.env.PORT = "3901";
require("../server.js");

const BASE = "http://localhost:3901";

function connect() {
    return ioClient(BASE, { transports: ["websocket"] });
}

function emitAsync(socket, event, payload) {
    return new Promise((resolve) => socket.emit(event, payload, resolve));
}

async function main() {
    await new Promise((r) => setTimeout(r, 800)); // let server load its (mocked) cache

    const host = connect();
    const guest = connect();
    await Promise.all([
        new Promise((r) => host.on("connect", r)),
        new Promise((r) => guest.on("connect", r)),
    ]);
    console.log("[ok] both sockets connected");

    const hostEvents = [];
    const guestEvents = [];
    ["lobby_update", "round_countdown", "round_start", "round_reveal", "game_ended", "player_answered", "lobby_error"].forEach((ev) => {
        host.on(ev, (d) => hostEvents.push([ev, d]));
        guest.on(ev, (d) => guestEvents.push([ev, d]));
    });

    const createRes = await emitAsync(host, "create_lobby", { name: "HostPlayer", minTier: 4, roundMode: "fixed", roundCount: 2 });
    console.log("[create_lobby]", JSON.stringify(createRes.ok ? { ok: true, code: createRes.code } : createRes));
    if (!createRes.ok) throw new Error("create_lobby failed");

    const joinRes = await emitAsync(guest, "join_lobby", { name: "GuestPlayer", code: createRes.code });
    console.log("[join_lobby]", JSON.stringify(joinRes.ok ? { ok: true } : joinRes));
    if (!joinRes.ok) throw new Error("join_lobby failed");

    // Non-host trying to start should fail
    const badStart = await emitAsync(guest, "start_game", {});
    console.log("[guest start_game should fail]", JSON.stringify(badStart));
    if (badStart.ok) throw new Error("guest should not be able to start the game");

    const startRes = await emitAsync(host, "start_game", {});
    console.log("[host start_game]", JSON.stringify(startRes));
    if (!startRes.ok) throw new Error("host start_game failed");

    // Wait through countdown + into round
    await new Promise((r) => setTimeout(r, 3500));
    const roundStartEvt = hostEvents.find((e) => e[0] === "round_start");
    if (!roundStartEvt) throw new Error("never received round_start");
    console.log("[round_start intel]", JSON.stringify(roundStartEvt[1].intel));
    if (roundStartEvt[1].intel.tier == null) throw new Error("intel missing tier");
    if ("target" in roundStartEvt[1] || "name" in roundStartEvt[1]) throw new Error("round_start leaked the answer!");

    // Guest guesses correctly and quickly; host guesses wrong
    const wrongGuessId = 999999; // no such id in the fake cache
    const correctGuessId = 1; // we don't actually know the server's secret target id from the client
    // Instead: submit a guess for EVERY known fake id, one of them must be right;
    // simplest robust test - submit id 1, 2, and 3 from separate simulated players
    // isn't feasible with just 2 sockets, so instead assert against the reveal event.
    const guestGuess = await emitAsync(guest, "submit_guess", { challengeId: 1 });
    console.log("[guest submit_guess id=1]", JSON.stringify(guestGuess));

    const hostGuess = await emitAsync(host, "submit_guess", { challengeId: wrongGuessId });
    console.log("[host submit_guess id=999999]", JSON.stringify(hostGuess));
    if (hostGuess.correct) throw new Error("host guess should be wrong (id does not exist)");

    // Both players have now guessed -> round should end early rather than waiting 10s
    await new Promise((r) => setTimeout(r, 500));
    const revealEvt = hostEvents.find((e) => e[0] === "round_reveal");
    if (!revealEvt) throw new Error("round did not end early after both players guessed");
    console.log("[round_reveal]", JSON.stringify(revealEvt[1]));
    if (revealEvt[1].guesses.length !== 2) throw new Error("expected 2 guesses recorded in reveal");
    const guestRow = revealEvt[1].guesses.find((g) => g.playerName === "GuestPlayer");
    if (!guestRow) throw new Error("guest guess missing from reveal");
    if (guestRow.correct && guestRow.points <= 0) throw new Error("correct guess should award positive points");
    if (!guestRow.correct && guestRow.points !== 0) throw new Error("wrong guess should award 0 points");
    console.log(`[ok] guest guess correct=${guestRow.correct} points=${guestRow.points}`);

    // Wait for round 2 to auto-start (REVEAL_MS + COUNTDOWN_MS)
    await new Promise((r) => setTimeout(r, 6500 + 3500));
    const round2 = hostEvents.filter((e) => e[0] === "round_start");
    console.log(`[ok] total round_start events so far: ${round2.length}`);
    if (round2.length < 2) throw new Error("second round never started automatically");

    // Let round 2 time out naturally (nobody guesses) -> should still resolve and then game_ended (fixed, 2 rounds)
    await new Promise((r) => setTimeout(r, 11000 + 6500));
    const gameEnded = hostEvents.find((e) => e[0] === "game_ended");
    if (!gameEnded) throw new Error("game never ended after fixed round count reached");
    console.log("[game_ended]", JSON.stringify(gameEnded[1]));

    console.log("\nALL CHECKS PASSED");
    process.exit(0);
}

main().catch((e) => {
    console.error("TEST FAILED:", e);
    process.exit(1);
});
