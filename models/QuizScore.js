const mongoose = require("mongoose");

// One document per student per week. Holds their weekly quiz totals.
// school / department / level are stored lowercase so boards match reliably.
const QuizScoreSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    weekKey: { type: String, required: true }, // Monday of the week, e.g. "2026-11-30"

    name: { type: String, default: "Student" },
    school: { type: String, default: "" },
    department: { type: String, default: "" },
    level: { type: String, default: "" },

    points: { type: Number, default: 0 },
    quizzes: { type: Number, default: 0 },
    correct: { type: Number, default: 0 },
    bestStreak: { type: Number, default: 0 },

    // quizzes counted per day, used for the daily leaderboard limit
    dayCounts: { type: Map, of: Number, default: {} },
  },
  { timestamps: true },
);

QuizScoreSchema.index({ user: 1, weekKey: 1 }, { unique: true });
QuizScoreSchema.index({ weekKey: 1, points: -1 });
QuizScoreSchema.index({ weekKey: 1, school: 1, points: -1 });
QuizScoreSchema.index({ weekKey: 1, school: 1, department: 1, points: -1 });
QuizScoreSchema.index({ weekKey: 1, school: 1, department: 1, level: 1, points: -1 });

// Old weeks clean themselves up after 60 days (keeps the free database small).
QuizScoreSchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 24 * 60 * 60 });

module.exports = mongoose.model("QuizScore", QuizScoreSchema);