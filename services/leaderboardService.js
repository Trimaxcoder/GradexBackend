const QuizScore = require("../models/QuizScore");

const DAY_MS = 24 * 60 * 60 * 1000;
const WAT_MS = 60 * 60 * 1000; // Nigeria is UTC+1, no daylight saving
const DAILY_COUNTED_QUIZZES = 10; // quizzes per day that count for the leaderboard
const TOP_N = 50;

/** The week runs Monday 00:00 to Monday 00:00, Nigerian time. */
function weekInfo(now = Date.now()) {
  const dayIndex = Math.floor((now + WAT_MS) / DAY_MS);
  const weekday = (dayIndex + 3) % 7; // Monday = 0 (1 Jan 1970 was a Thursday)
  const mondayIndex = dayIndex - weekday;
  return {
    dayKey: new Date(dayIndex * DAY_MS).toISOString().slice(0, 10),
    weekKey: new Date(mondayIndex * DAY_MS).toISOString().slice(0, 10),
    endsAt: new Date((mondayIndex + 7) * DAY_MS - WAT_MS),
  };
}

const norm = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");

function displayName(user) {
  return user.username || (user.profile && user.profile.name) || "Student";
}

/**
 * Adds a finished quiz to the student's weekly total.
 * Returns false when today's leaderboard limit is already reached.
 */
async function recordScore(user, result) {
  const { weekKey, dayKey } = weekInfo();
  const p = user.profile || {};
  const dayField = `dayCounts.${dayKey}`;

  try {
    await QuizScore.updateOne(
      { user: user._id, weekKey, [dayField]: { $not: { $gte: DAILY_COUNTED_QUIZZES } } },
      {
        $inc: { points: result.score, quizzes: 1, correct: result.correct, [dayField]: 1 },
        $max: { bestStreak: result.bestStreak },
        $set: {
          name: displayName(user),
          school: norm(p.school),
          department: norm(p.department),
          level: norm(p.level),
        },
      },
      { upsert: true },
    );
    return true;
  } catch (e) {
    // The filter did not match because the daily limit is reached, so MongoDB
    // tried to insert a second document for the same week.
    if (e.code === 11000) return false;
    throw e;
  }
}

class BoardError extends Error {}

/** scope: "class" | "department" | "school" | "global" */
async function getLeaderboard(user, scope) {
  const { weekKey, endsAt } = weekInfo();
  const p = user.profile || {};
  const school = norm(p.school);
  const department = norm(p.department);
  const level = norm(p.level);

  const match = { weekKey };
  let label = "Everyone on SchoolLife";

  if (scope === "school") {
    if (!school) throw new BoardError("Add your school in your profile to see this board.");
    match.school = school;
    label = p.school;
  } else if (scope === "department") {
    if (!school || !department) throw new BoardError("Add your school and department in your profile to see this board.");
    Object.assign(match, { school, department });
    label = p.department;
  } else if (scope === "class") {
    if (!school || !department || !level) throw new BoardError("Add your school, department and level in your profile to see this board.");
    Object.assign(match, { school, department, level });
    label = `${p.department} · ${p.level} Level`;
  } else if (scope !== "global") {
    throw new BoardError("Unknown leaderboard.");
  }

  const rows = await QuizScore.find(match)
    .sort({ points: -1, quizzes: 1, updatedAt: 1 })
    .limit(TOP_N)
    .select("user name points quizzes bestStreak")
    .lean();

  const entries = rows.map((r, i) => ({
    rank: i + 1,
    name: r.name,
    points: r.points,
    quizzes: r.quizzes,
    bestStreak: r.bestStreak,
    isMe: String(r.user) === String(user._id),
  }));

  let me = null;
  const mine = await QuizScore.findOne({ user: user._id, weekKey }).lean();
  if (mine) {
    const ahead = await QuizScore.countDocuments({
      ...match,
      $or: [
        { points: { $gt: mine.points } },
        { points: mine.points, quizzes: { $lt: mine.quizzes } },
        { points: mine.points, quizzes: mine.quizzes, updatedAt: { $lt: mine.updatedAt } },
      ],
    });
    me = { rank: ahead + 1, points: mine.points, quizzes: mine.quizzes };
  }

  return { scope, label, weekKey, endsAt, entries, me };
}

module.exports = { recordScore, getLeaderboard, BoardError };