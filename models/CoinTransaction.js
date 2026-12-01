const mongoose = require("mongoose");

// A record of every coin that moves in or out of a wallet.
// Competitions, referrals and daily rewards can use this later too.
const CoinTransactionSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    amount: { type: Number, required: true }, // positive = earned, negative = spent
    reason: { type: String, required: true }, // e.g. "quiz"
    refId: { type: String, required: true }, // e.g. the quiz id
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

// The same thing can only be paid once: one "quiz" payment per quiz id per user.
CoinTransactionSchema.index({ user: 1, reason: 1, refId: 1 }, { unique: true });
// Fast "how much did this user earn today" lookups.
CoinTransactionSchema.index({ user: 1, reason: 1, createdAt: -1 });

module.exports = mongoose.model("CoinTransaction", CoinTransactionSchema);