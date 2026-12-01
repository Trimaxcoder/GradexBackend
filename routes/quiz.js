const router = require("express").Router();
const { getCategories, startQuiz, scoreQuiz } = require("../services/quizService");
const { getQuizCoinInfo, awardQuiz } = require("../services/coinService");
const { recordScore, getLeaderboard, BoardError } = require("../services/leaderboardService");
const { protect } = require("../middleware/auth");

router.get("/categories", protect, async (req, res) => {
  try {
    res.json({ success: true, categories: await getCategories() });
  } catch (e) {
    res.status(502).json({ success: false, message: e.message });
  }
});

router.get("/coins", protect, async (req, res) => {
  try {
    res.json({ success: true, ...(await getQuizCoinInfo(req.user._id)) });
  } catch (e) {
    res.status(500).json({ success: false, message: "Could not load your coins." });
  }
});

router.get("/leaderboard", protect, async (req, res) => {
  try {
    const board = await getLeaderboard(req.user, String(req.query.scope || "global"));
    res.json({ success: true, ...board });
  } catch (e) {
    if (e instanceof BoardError) {
      return res.status(400).json({ success: false, message: e.message });
    }
    console.error("Leaderboard failed:", e);
    res.status(500).json({ success: false, message: "Could not load the leaderboard." });
  }
});

router.post("/start", protect, async (req, res) => {
  try {
    const { category, difficulty } = req.body;
    const quiz = await startQuiz(req.user.id, { category, difficulty });
    res.json({ success: true, ...quiz });
  } catch (e) {
    res.status(502).json({ success: false, message: e.message });
  }
});

router.post("/submit", protect, async (req, res) => {
  let result;
  try {
    const { token, answers } = req.body;
    result = scoreQuiz(req.user.id, token, answers);
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }

  let coins;
  try {
    coins = await awardQuiz(req.user._id, result.quizId, result.correct, result.total);
  } catch (e) {
    console.error("Quiz coin award failed:", e);
    return res.status(500).json({ success: false, message: "Could not add your coins. Please try again." });
  }

  // Only a quiz that was paid for the first time counts for the leaderboard.
  // A leaderboard problem must never stop the student from seeing their result.
  let counted = false;
  if (!coins.alreadyRedeemed) {
    try {
      counted = await recordScore(req.user, result);
    } catch (e) {
      console.error("Leaderboard record failed:", e);
    }
  }

  res.json({ success: true, ...result, coins, leaderboard: { counted } });
});

module.exports = router;