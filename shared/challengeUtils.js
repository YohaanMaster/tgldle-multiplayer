// Shared between server.js (via require) and the client HTML (via <script src>).
// This is the SAME cache-and-search approach used in the solo TGLdle game:
// pull the full pool of guessable challenges once from the goldberries.net
// "top golden list" endpoint (which already excludes Undetermined-tier
// challenges and lets us filter by minimum tier), stitch the map/campaign
// names back onto each entry, and do all matching locally with Unicode
// normalization so styled/accented names still match plain-text search.
(function (root, factory) {
    if (typeof module === "object" && module.exports) {
        module.exports = factory();
    } else {
        root.ChallengeUtils = factory();
    }
})(typeof self !== "undefined" ? self : this, function () {
    const API = "https://goldberries.net/api";

    const TIER_COLORS = {
        4: "#9fe870", 5: "#a9f078", 6: "#b3f57c", 7: "#bdfa80",
        8: "#b7ff84", 9: "#d5ff82", 10: "#f4ff7f",
        11: "#fff47c", 12: "#ffdd7a", 13: "#ffc677", 14: "#ffae75", 15: "#ff9572",
        16: "#ff7c70", 17: "#ff6d79", 18: "#ff6daa", 19: "#ff68d9", 20: "#f266ff",
        21: "#d863ff", 22: "#bd60ff", 23: "#a35dff", 24: "#8a5aff", 25: "#7057ff",
    };
    const getTierColor = (t) => TIER_COLORS[t] || "#ffffff";

    // Folds accented and "styled" Unicode letters (bold/italic/fraktur/script)
    // down to plain lowercase ASCII, so search isn't fooled by font tricks
    // or diacritics used in map/campaign names.
    const normalizeText = (s) =>
        (s || "")
            .normalize("NFKD")
            .replace(/[\u0300-\u036f]/g, "")
            .toLowerCase()
            .trim();

    const formatChallengeName = (c) => {
        if (!c) return "Unknown Challenge";
        let base = c.name || (c.map && c.map.name) || (c.campaign && c.campaign.name) || "Unknown";
        const tags = [];

        if (c.requires_fc === true || c.is_fc === true || c.full_clear === true) {
            tags.push("FC");
        }
        if (c.label) {
            tags.push(c.label);
        }
        if (c.objective && c.objective.name && c.objective.name !== "Golden Berry") {
            tags.push(c.objective.name);
        }

        return tags.length > 0 ? `${base} [${tags.join(" - ")}]` : base;
    };

    // Fetches every verified, non-Undetermined challenge at or above
    // minDiffSort in one request, and reconstructs challenge.map /
    // challenge.campaign from the flat id-keyed lookup tables the API
    // returns them in.
    async function loadAllChallenges(minDiffSort) {
        const min = minDiffSort || 4;
        const res = await fetch(
            `${API}/lists/top-golden-list?archived=true&undetermined=false&min_diff_sort=${min}&max_diff_sort=999&clear_state=0`
        );
        const data = await res.json();

        const mapsById = data.maps || {};
        const campaignsById = data.campaigns || {};

        return (data.challenges || []).map((c) => {
            const map = c.map_id != null ? mapsById[c.map_id] || null : null;
            const campaign =
                c.campaign_id != null
                    ? campaignsById[c.campaign_id] || null
                    : map && map.campaign_id != null
                    ? campaignsById[map.campaign_id] || null
                    : null;

            const enriched = Object.assign({}, c, { map: map, campaign: campaign });
            enriched._search = {
                display: normalizeText(formatChallengeName(enriched)),
                map: normalizeText(map && map.name),
                campaign: normalizeText(campaign && campaign.name),
            };
            return enriched;
        });
    }

    // Local, ranked, Unicode-normalized search over an already-loaded cache.
    // Exact match > starts-with > word-start > contains > map/campaign fallback.
    function searchChallenges(cache, query, minTier, limit) {
        const lowerQ = normalizeText(query);
        if (!lowerQ) return [];

        const matches = [];
        for (const c of cache) {
            const sort = (c.difficulty && c.difficulty.sort) || 0;
            if (sort < (minTier || 0)) continue;

            const meta = c._search || { display: normalizeText(formatChallengeName(c)), map: "", campaign: "" };

            let score = -1;
            if (meta.display === lowerQ) score = 0;
            else if (meta.display.startsWith(lowerQ)) score = 1;
            else if (meta.display.split(/\s+/).some((w) => w.startsWith(lowerQ))) score = 2;
            else if (meta.display.includes(lowerQ)) score = 3;
            else if (meta.map.startsWith(lowerQ) || meta.campaign.startsWith(lowerQ)) score = 4;
            else if (meta.map.includes(lowerQ) || meta.campaign.includes(lowerQ)) score = 5;

            if (score === -1) continue;
            matches.push({ c: c, score: score, len: meta.display.length });
        }

        matches.sort((a, b) => a.score - b.score || a.len - b.len);
        return matches.slice(0, limit || 20).map((m) => m.c);
    }

    // What a client is allowed to see about the CURRENT round's target before
    // it's revealed - tier + first-added date only, same as the solo game's
    // "Challenge Intel" panel. Never send name/map/campaign/label/objective/id
    // here, or a client could cross-reference it against their own full cache
    // (which they legitimately hold, since the whole challenge list is public)
    // and read off the answer instantly.
    function sanitizeChallengeForRound(c) {
        const earliest = c.date_created || c.created_at;
        return {
            tier: c.difficulty ? c.difficulty.sort : null,
            tierName: c.difficulty ? c.difficulty.name : null,
            addedDate: earliest ? earliest.split("T")[0] : "Unknown",
        };
    }

    // Speed-based scoring curve: near-instant answers get close to MAX,
    // answers right at the buzzer get close to MIN, non-linear (CURVE > 1)
    // so early answers are worth meaningfully more than late ones.
    const SCORE_MIN = 10;
    const SCORE_MAX = 100;
    const SCORE_CURVE = 1.8;
    function computePoints(timeRemainingMs, durationMs) {
        const frac = Math.max(0, Math.min(1, timeRemainingMs / durationMs));
        return Math.round(SCORE_MIN + (SCORE_MAX - SCORE_MIN) * Math.pow(frac, SCORE_CURVE));
    }

    return {
        API: API,
        TIER_COLORS: TIER_COLORS,
        getTierColor: getTierColor,
        normalizeText: normalizeText,
        formatChallengeName: formatChallengeName,
        loadAllChallenges: loadAllChallenges,
        searchChallenges: searchChallenges,
        sanitizeChallengeForRound: sanitizeChallengeForRound,
        computePoints: computePoints,
        SCORE_MIN: SCORE_MIN,
        SCORE_MAX: SCORE_MAX,
        SCORE_CURVE: SCORE_CURVE,
    };
});
