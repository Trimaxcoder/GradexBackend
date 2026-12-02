const mongoose = require("mongoose");
const Wallet = require("../models/Wallet");
const CoinTransaction = require("../models/CoinTransaction");

// ── Quiz reward rules ────────────────────────────────────────────────────────
const COINS_PER_CORRECT = 10;
const PERFECT_BONUS = 50;
const QUIZ_DAILY_CAP = 300;

// ── Friend challenge reward rules ────────────────────────────────────────────
const CHALLENGE_WIN = 50;
const CHALLENGE_DRAW = 20;
const CHALLENGE_DAILY_CAP = 100;

// "Today" starts at midnight Nigerian time (UTC+1, no daylight saving).
const DAY_MS = 24 * 60 * 60 * 1000;
const WAT_MS = 60 * 60 * 1000;
function startOfTodayLagos() {
  return new Date(Math.floor((Date.now() + WAT_MS) / DAY_MS) * DAY_MS - WAT_MS);
}

async function getBalance(userId) {
  const w = await Wallet.findOne({ user: userId }).lean();
  return w ? w.balance : 0;
}

async function earnedToday(userId, reason) {
  const rows = await CoinTransaction.aggregate([
    {
      $match: {
        user: new mongoose.Types.ObjectId(String(userId)),
        reason,
        createdAt: { $gte: startOfTodayLagos() },
      },
    },
    { $group: { _id: null, total: { $sum: "$amount" } } },
  ]);
  return rows.length ? rows[0].total : 0;
}

/**
 * Adds coins to a wallet, once per (user, reason, refId).
 * The record is written first: if it already exists, nothing is paid.
 */
async function credit({ userId, amount, reason, refId }) {
  try {
    await CoinTransaction.create({ user: userId, amount, reason, refId: String(refId) });
  } catch (e) {
    if (e.code === 11000) return { duplicate: true };
    throw e;
  }
  if (amount > 0) {
    await Wallet.updateOne({ user: userId }, { $inc: { balance: amount } }, { upsert: true });
  }
  return { duplicate: false };
}

/** Coins + daily limit info, for showing on the quiz screen. */
async function getQuizCoinInfo(userId) {
  const [balance, used] = await Promise.all([getBalance(userId), earnedToday(userId, "quiz")]);
  return {
    balance,
    dailyCap: QUIZ_DAILY_CAP,
    dailyRemaining: Math.max(0, QUIZ_DAILY_CAP - used),
  };
}

/** Pays the reward for a finished quiz (once per quiz, capped per day). */
async function awardQuiz(userId, quizId, correct, total) {
  const earned = correct * COINS_PER_CORRECT + (total > 0 && correct === total ? PERFECT_BONUS : 0);
  const usedBefore = await earnedToday(userId, "quiz");
  const room = Math.max(0, QUIZ_DAILY_CAP - usedBefore);
  const wanted = Math.min(earned, room);

  const { duplicate } = await credit({ userId, amount: wanted, reason: "quiz", refId: quizId });
  const granted = duplicate ? 0 : wanted;
  const balance = await getBalance(userId);

  return {
    earned, // what this quiz was worth
    granted, // what was actually added (after the daily cap)
    alreadyRedeemed: duplicate,
    dailyCap: QUIZ_DAILY_CAP,
    dailyRemaining: Math.max(0, QUIZ_DAILY_CAP - (usedBefore + granted)),
    balance,
  };
}

/**
 * Pays the reward for a finished friend challenge (once per challenge, capped
 * per day). outcome: "win" | "draw" | "loss". Losing never costs coins.
 * eligible = false pays nothing (used when a match ended almost at once).
 */
async function awardChallenge(userId, challengeId, outcome, eligible = true) {
  const earned = !eligible ? 0 : outcome === "win" ? CHALLENGE_WIN : outcome === "draw" ? CHALLENGE_DRAW : 0;
  const usedBefore = await earnedToday(userId, "challenge");
  const room = Math.max(0, CHALLENGE_DAILY_CAP - usedBefore);
  const wanted = Math.min(earned, room);

  const { duplicate } = await credit({ userId, amount: wanted, reason: "challenge", refId: challengeId });
  const granted = duplicate ? 0 : wanted;
  const balance = await getBalance(userId);

  return {
    earned,
    granted,
    dailyCap: CHALLENGE_DAILY_CAP,
    dailyRemaining: Math.max(0, CHALLENGE_DAILY_CAP - (usedBefore + granted)),
    balance,
  };
}

module.exports = { getBalance, credit, getQuizCoinInfo, awardQuiz, awardChallenge };