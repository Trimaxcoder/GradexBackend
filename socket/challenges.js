// socket/challenges.js
//
// Live "challenge a friend" quiz. Two friends get the same 10 questions at the
// same moment. The server runs the whole game: it holds the answers, times the
// rounds and marks everything, so the apps can only show what they are told.
//
// Games live in memory only (nothing about a game or its questions is saved to
// MongoDB). If the server restarts, running games simply end.
//
// Events from the app:
//   challenge:invite   { friendId, category, difficulty }  -> ack { ok, challengeId, ... }
//   challenge:respond  { challengeId, accept }
//   challenge:answer   { challengeId, index, selected }
//   challenge:leave    { challengeId }        (cancel an invite, decline, or forfeit)
//
// Events to the apps:
//   challenge:invited, challenge:declined, challenge:expired, challenge:cancelled,
//   challenge:starting, challenge:ready, challenge:question, challenge:progress,
//   challenge:reveal, challenge:finished, challenge:resume,
//   challenge:opponent-away, challenge:opponent-back

const mongoose = require("mongoose");

const User = require("../models/User");
const Friendship = require("../models/Friendship");
const { displayName } = require("../utils/displayName");
const {
  getCategories,
  getQuestionSet,
  QUESTION_TIME_MS,
} = require("../services/quizService");
const { awardChallenge } = require("../services/coinService");

const isId = mongoose.isValidObjectId;

// ── Timing and rules ─────────────────────────────────────────────────────────
const QUESTIONS = 10;
const INVITE_MS = 60 * 1000; // how long a friend has to accept
const GET_READY_MS = 3000; // 3-2-1 before the first question
const REVEAL_MS = 3000; // answer shown before the next question
const GRACE_MS = 1500; // extra time for slow networks before a round closes
const FORFEIT_MS = 20 * 1000; // a player who is gone this long loses
const MIN_ROUNDS_FOR_FORFEIT_COINS = 3; // a walk-out pays nothing before this

// ── State ────────────────────────────────────────────────────────────────────
const challenges = new Map(); // challengeId -> game
const busy = new Map(); // userId -> challengeId (one game at a time)
let io = null;

// Max 10 invites per minute per student
const inviteHits = new Map();
function allowInvite(userId) {
  const now = Date.now();
  const recent = (inviteHits.get(userId) || []).filter((t) => now - t < 60000);
  if (recent.length >= 10) {
    inviteHits.set(userId, recent);
    return false;
  }
  recent.push(now);
  inviteHits.set(userId, recent);
  return true;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of inviteHits) {
    if (!v.length || now - v[v.length - 1] > 60000) inviteHits.delete(k);
  }
}, 5 * 60 * 1000).unref();

// ── Small helpers ────────────────────────────────────────────────────────────
const room = (id) => `user:${id}`;
const players = (ch) => [ch.host, ch.guest];
const ids = (ch) => [ch.host.id, ch.guest.id];
const isPlayer = (ch, id) => ch.host.id === id || ch.guest.id === id;
const meOf = (ch, id) => (ch.host.id === id ? ch.host : ch.guest);
const otherOf = (ch, id) => (ch.host.id === id ? ch.guest : ch.host);

function emitTo(userIds, event, payload) {
  for (const id of userIds) io.to(room(id)).emit(event, payload);
}

const logErr = (where) => (err) =>
  console.error(`challenge ${where} failed:`, err && err.message);

function clearTimers(ch) {
  clearTimeout(ch.inviteTimer);
  clearTimeout(ch.roundTimer);
  clearTimeout(ch.nextTimer);
  for (const t of Object.values(ch.forfeitTimers)) clearTimeout(t);
  ch.forfeitTimers = {};
}

function remove(ch) {
  clearTimers(ch);
  challenges.delete(ch.id);
  if (busy.get(ch.host.id) === ch.id) busy.delete(ch.host.id);
  if (busy.get(ch.guest.id) === ch.id) busy.delete(ch.guest.id);
}

/** A question as the apps see it: never includes the answer. */
function publicQuestion(ch, index) {
  const q = ch.questions[index];
  return {
    challengeId: ch.id,
    index,
    total: ch.questions.length,
    question: q.question,
    options: q.options,
    category: q.category,
    difficulty: q.difficulty,
    timeMs: QUESTION_TIME_MS,
  };
}

const scoresOf = (ch) => ({
  [ch.host.id]: ch.host.score,
  [ch.guest.id]: ch.guest.score,
});

// ── Game flow ────────────────────────────────────────────────────────────────
function startRound(ch, index) {
  if (ch.phase === "done") return;
  ch.phase = "question";
  ch.round = index;
  ch.roundStartedAt = Date.now();
  ch.host.answer = null;
  ch.guest.answer = null;

  emitTo(ids(ch), "challenge:question", publicQuestion(ch, index));

  clearTimeout(ch.roundTimer);
  ch.roundTimer = setTimeout(() => endRound(ch), QUESTION_TIME_MS + GRACE_MS);
}

function endRound(ch) {
  if (ch.phase !== "question") return;
  clearTimeout(ch.roundTimer);
  ch.phase = "reveal";
  ch.roundsDone += 1;

  const q = ch.questions[ch.round];
  const results = {};

  for (const p of players(ch)) {
    const a = p.answer;
    const correct = !!a && a.selected === q.correctIndex;
    let points = 0;
    if (correct) {
      p.streak += 1;
      p.bestStreak = Math.max(p.bestStreak, p.streak);
      p.correct += 1;
      const timeBonus = Math.round(50 * (1 - a.timeMs / QUESTION_TIME_MS)); // up to +50
      const streakBonus = Math.min((p.streak - 1) * 10, 50); // up to +50
      points = 100 + timeBonus + streakBonus;
    } else {
      p.streak = 0;
    }
    p.score += points;
    results[p.id] = {
      selected: a ? a.selected : null,
      correct,
      points,
      streak: p.streak,
    };
  }

  emitTo(ids(ch), "challenge:reveal", {
    challengeId: ch.id,
    index: ch.round,
    correctIndex: q.correctIndex,
    results,
    scores: scoresOf(ch),
  });

  ch.nextTimer = setTimeout(() => {
    if (ch.round + 1 >= ch.questions.length) finish(ch).catch(logErr("finish"));
    else startRound(ch, ch.round + 1);
  }, REVEAL_MS);
}

/** Ends the game. forfeitBy = the student who left or disappeared, if any. */
async function finish(ch, forfeitBy = null) {
  if (ch.phase === "done") return;
  ch.phase = "done";
  clearTimers(ch);

  let winnerId = null;
  if (forfeitBy) {
    winnerId = otherOf(ch, forfeitBy).id;
  } else if (ch.host.score > ch.guest.score) {
    winnerId = ch.host.id;
  } else if (ch.guest.score > ch.host.score) {
    winnerId = ch.guest.id;
  }

  const outcomeFor = (id) =>
    winnerId === null ? "draw" : winnerId === id ? "win" : "loss";

  // A walk-out right at the start must not be a free win
  const eligible = !forfeitBy || ch.roundsDone >= MIN_ROUNDS_FOR_FORFEIT_COINS;

  const summary = {
    challengeId: ch.id,
    scores: scoresOf(ch),
    correct: { [ch.host.id]: ch.host.correct, [ch.guest.id]: ch.guest.correct },
    bestStreak: {
      [ch.host.id]: ch.host.bestStreak,
      [ch.guest.id]: ch.guest.bestStreak,
    },
    names: { [ch.host.id]: ch.host.name, [ch.guest.id]: ch.guest.name },
    total: ch.questions ? ch.questions.length : QUESTIONS,
    winnerId,
    forfeitBy,
    categoryId: ch.category,
    difficulty: ch.difficulty,
  };

  try {
    for (const p of players(ch)) {
      const outcome = outcomeFor(p.id);
      let coins = { earned: 0, granted: 0, balance: 0, dailyCap: 0, dailyRemaining: 0 };
      try {
        coins = await awardChallenge(p.id, ch.id, outcome, eligible);
      } catch (err) {
        console.error("challenge coin award failed:", err.message);
      }
      io.to(room(p.id)).emit("challenge:finished", { ...summary, outcome, coins });
    }
  } finally {
    remove(ch);
  }
}

// ── Registration (called once for every connected socket) ────────────────────
function registerChallengeHandlers({ io: server, socket, handle }) {
  io = server;
  const { userId } = socket.data;

  // ── A friend challenges me / I challenge a friend ──────────────────────────
  socket.on(
    "challenge:invite",
    handle(async ({ friendId, category, difficulty }, reply) => {
      if (!isId(friendId) || String(friendId) === userId) {
        return reply({ ok: false, error: "INVALID" });
      }
      const friend = String(friendId);

      const cat = category === null || category === undefined ? null : Number(category);
      if (cat !== null && !Number.isInteger(cat)) {
        return reply({ ok: false, error: "INVALID" });
      }
      const diff = ["easy", "medium", "hard"].includes(difficulty) ? difficulty : null;

      if (!allowInvite(userId)) return reply({ ok: false, error: "RATE_LIMITED" });
      if (busy.has(userId)) return reply({ ok: false, error: "BUSY_SELF" });
      if (busy.has(friend)) return reply({ ok: false, error: "BUSY_FRIEND" });

      const fs = await Friendship.findOne({
        pair: Friendship.pairKey(userId, friend),
        status: "accepted",
      }).select("_id");
      if (!fs) return reply({ ok: false, error: "NOT_FRIENDS" });

      // The friend's app must be open right now
      const live = await io.in(room(friend)).fetchSockets();
      if (!live.length) return reply({ ok: false, error: "FRIEND_OFFLINE" });

      const friendUser = await User.findById(friend).select("profile.name username");
      if (!friendUser) return reply({ ok: false, error: "INVALID" });

      let categoryName = "Mixed topics";
      if (cat !== null) {
        try {
          const list = await getCategories();
          const found = list.find((c) => c.id === cat);
          if (!found) return reply({ ok: false, error: "INVALID" });
          categoryName = found.name;
        } catch (_) {
          // the name is only decoration; the quiz can still start
        }
      }

      // Someone may have started a game while we were checking
      if (busy.has(userId)) return reply({ ok: false, error: "BUSY_SELF" });
      if (busy.has(friend)) return reply({ ok: false, error: "BUSY_FRIEND" });

      const ch = {
        id: require("crypto").randomUUID(),
        phase: "invited",
        category: cat,
        difficulty: diff,
        categoryName,
        host: newPlayer(userId, socket.data.name),
        guest: newPlayer(friend, displayName(friendUser)),
        questions: null,
        round: -1,
        roundsDone: 0,
        roundStartedAt: 0,
        inviteDeadline: Date.now() + INVITE_MS,
        inviteTimer: null,
        roundTimer: null,
        nextTimer: null,
        forfeitTimers: {},
      };
      challenges.set(ch.id, ch);
      busy.set(ch.host.id, ch.id);
      busy.set(ch.guest.id, ch.id);

      ch.inviteTimer = setTimeout(() => {
        if (ch.phase !== "invited") return;
        emitTo(ids(ch), "challenge:expired", { challengeId: ch.id });
        remove(ch);
      }, INVITE_MS);

      io.to(room(friend)).emit("challenge:invited", invitePayload(ch));

      reply({
        ok: true,
        challengeId: ch.id,
        opponent: { id: ch.guest.id, name: ch.guest.name },
        categoryName,
        difficulty: diff,
        expiresInMs: INVITE_MS,
      });
    }),
  );

  // ── Accept or decline an invite ────────────────────────────────────────────
  socket.on(
    "challenge:respond",
    handle(async ({ challengeId, accept }, reply) => {
      const ch = challenges.get(String(challengeId));
      if (!ch || ch.phase !== "invited" || ch.guest.id !== userId) {
        return reply({ ok: false, error: "NOT_FOUND" });
      }

      if (!accept) {
        emitTo([ch.host.id], "challenge:declined", {
          challengeId: ch.id,
          by: ch.guest.name,
        });
        remove(ch);
        return reply({ ok: true });
      }

      // The inviter must still have the app open
      const hostLive = await io.in(room(ch.host.id)).fetchSockets();
      if (!hostLive.length) {
        emitTo([ch.guest.id], "challenge:cancelled", {
          challengeId: ch.id,
          reason: "OPPONENT_GONE",
          message: `${ch.host.name} is no longer online.`,
        });
        remove(ch);
        return reply({ ok: false, error: "FRIEND_OFFLINE" });
      }
      if (ch.phase !== "invited") return reply({ ok: false, error: "NOT_FOUND" });

      clearTimeout(ch.inviteTimer);
      ch.phase = "starting";
      emitTo(ids(ch), "challenge:starting", { challengeId: ch.id });
      reply({ ok: true });

      try {
        ch.questions = await getQuestionSet(ch.category, ch.difficulty, QUESTIONS);
      } catch (err) {
        emitTo(ids(ch), "challenge:cancelled", {
          challengeId: ch.id,
          reason: "QUESTIONS_FAILED",
          message: "Could not load questions. Please try again.",
        });
        remove(ch);
        return;
      }
      if (ch.phase === "done" || !challenges.has(ch.id)) return;

      ch.phase = "countdown";
      emitTo(ids(ch), "challenge:ready", {
        challengeId: ch.id,
        total: ch.questions.length,
        startsInMs: GET_READY_MS,
        host: { id: ch.host.id, name: ch.host.name },
        guest: { id: ch.guest.id, name: ch.guest.name },
        categoryName: ch.categoryName,
        difficulty: ch.difficulty,
      });
      ch.nextTimer = setTimeout(() => startRound(ch, 0), GET_READY_MS);
    }),
  );

  // ── An answer ──────────────────────────────────────────────────────────────
  socket.on(
    "challenge:answer",
    handle(async ({ challengeId, index, selected }, reply) => {
      const ch = challenges.get(String(challengeId));
      if (!ch || !isPlayer(ch, userId)) return reply({ ok: false, error: "NOT_FOUND" });
      if (ch.phase !== "question" || ch.round !== index) {
        return reply({ ok: false, error: "ROUND_OVER" });
      }

      const q = ch.questions[ch.round];
      if (!Number.isInteger(selected) || selected < 0 || selected >= q.options.length) {
        return reply({ ok: false, error: "INVALID" });
      }

      const p = meOf(ch, userId);
      if (p.answer) return reply({ ok: false, error: "ALREADY_ANSWERED" });

      // The server measures the time, so the app can not claim a faster one
      p.answer = {
        selected,
        timeMs: Math.min(Math.max(Date.now() - ch.roundStartedAt, 0), QUESTION_TIME_MS - 1),
      };

      // The opponent only learns that I answered, never what I picked
      io.to(room(otherOf(ch, userId).id)).emit("challenge:progress", {
        challengeId: ch.id,
        index: ch.round,
        opponentAnswered: true,
      });

      reply({ ok: true });

      if (ch.host.answer && ch.guest.answer) endRound(ch);
    }),
  );

  // ── Leave: cancel my invite, decline, or give up a running game ────────────
  socket.on(
    "challenge:leave",
    handle(async ({ challengeId }, reply) => {
      const ch = challenges.get(String(challengeId));
      if (!ch || !isPlayer(ch, userId)) return reply({ ok: false, error: "NOT_FOUND" });

      if (ch.phase === "invited") {
        const target = otherOf(ch, userId).id;
        if (ch.host.id === userId) {
          emitTo([target], "challenge:cancelled", {
            challengeId: ch.id,
            reason: "CANCELLED",
            message: `${ch.host.name} cancelled the challenge.`,
          });
        } else {
          emitTo([target], "challenge:declined", {
            challengeId: ch.id,
            by: ch.guest.name,
          });
        }
        remove(ch);
        return reply({ ok: true });
      }

      reply({ ok: true });
      await finish(ch, userId);
    }),
  );

  // ── Reconnecting in the middle of a game ───────────────────────────────────
  (function resumeIfPlaying() {
    const id = busy.get(userId);
    const ch = id && challenges.get(id);
    if (!ch) return;

    const mine = meOf(ch, userId);
    const opp = otherOf(ch, userId);

    if (ch.forfeitTimers[userId]) {
      clearTimeout(ch.forfeitTimers[userId]);
      delete ch.forfeitTimers[userId];
      io.to(room(opp.id)).emit("challenge:opponent-back", { challengeId: ch.id });
    }

    if (ch.phase === "invited") {
      if (ch.guest.id === userId) {
        socket.emit("challenge:invited", invitePayload(ch));
      }
      return;
    }
    if (ch.phase === "done") return;

    const payload = {
      challengeId: ch.id,
      phase: ch.phase,
      total: ch.questions ? ch.questions.length : QUESTIONS,
      index: ch.round,
      opponent: { id: opp.id, name: opp.name },
      scores: scoresOf(ch),
      categoryName: ch.categoryName,
    };
    if (ch.phase === "question") {
      payload.question = publicQuestion(ch, ch.round);
      payload.remainingMs = Math.max(
        0,
        QUESTION_TIME_MS - (Date.now() - ch.roundStartedAt),
      );
      payload.myAnswered = !!mine.answer;
      payload.opponentAnswered = !!opp.answer;
    }
    socket.emit("challenge:resume", payload);
  })();

  // ── Dropped connection: a short grace period, then the other player wins ──
  socket.on("disconnect", async () => {
    try {
      const id = busy.get(userId);
      const ch = id && challenges.get(id);
      if (!ch || ch.phase === "invited" || ch.phase === "done") return;

      // Another device or connection of mine may still be there
      const still = await io.in(room(userId)).fetchSockets();
      if (still.length) return;
      if (ch.forfeitTimers[userId]) return;

      io.to(room(otherOf(ch, userId).id)).emit("challenge:opponent-away", {
        challengeId: ch.id,
        graceMs: FORFEIT_MS,
      });
      ch.forfeitTimers[userId] = setTimeout(() => {
        finish(ch, userId).catch(logErr("forfeit"));
      }, FORFEIT_MS);
    } catch (err) {
      console.error("challenge disconnect failed:", err.message);
    }
  });
}

function newPlayer(id, name) {
  return {
    id: String(id),
    name: name || "Student",
    score: 0,
    streak: 0,
    bestStreak: 0,
    correct: 0,
    answer: null,
  };
}

function invitePayload(ch) {
  return {
    challengeId: ch.id,
    from: { id: ch.host.id, name: ch.host.name },
    categoryName: ch.categoryName,
    difficulty: ch.difficulty,
    expiresInMs: Math.max(0, ch.inviteDeadline - Date.now()),
  };
}

module.exports = { registerChallengeHandlers };