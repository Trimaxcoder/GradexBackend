const mongoose = require("mongoose");

// One document per uploaded file. This is only the DESCRIPTION of the file:
// the file itself lives in Cloudflare R2, never in MongoDB.

const MIME_EXT = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
};

const LibraryItemSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ["past_question", "course_pdf"], required: true },

    // uploading = permission link given, file not confirmed yet
    // pending   = waiting for a course rep (course PDFs after the 3rd one)
    // published = visible to everyone
    // hidden    = reported 3 times, waiting for a rep or the superadmin
    status: {
      type: String,
      enum: ["uploading", "pending", "published", "hidden"],
      default: "uploading",
    },

    school: { type: String, required: true },
    schoolKey: { type: String, required: true }, // lowercase, for matching
    department: { type: String, default: "" },
    departmentKey: { type: String, default: "" },
    level: { type: String, default: "" },

    courseCode: { type: String, required: true }, // as typed, e.g. "CSC 201"
    courseKey: { type: String, required: true }, // "CSC201", for matching
    courseTitle: { type: String, default: "" },
    session: { type: String, default: "" }, // e.g. "2023/2024"
    semester: { type: String, enum: ["first", "second", ""], default: "" },
    examType: { type: String, enum: ["exam", "test", "quiz", "other", ""], default: "" },
    description: { type: String, default: "" },

    mime: { type: String, required: true },
    ext: { type: String, required: true },
    size: { type: Number, default: 0 },
    pages: { type: Number, default: 0 },
    hash: { type: String, default: undefined }, // SHA-256 of the file, to spot duplicates
    fileKey: { type: String, default: "" }, // where the confirmed file is in R2

    uploader: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    uploaderName: { type: String, default: "Student" },

    reports: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    downloads: { type: Number, default: 0 },
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    publishedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

LibraryItemSchema.methods.incomingKey = function () {
  return `incoming/${this._id}.${this.ext}`;
};
LibraryItemSchema.methods.finalKey = function () {
  return `files/${this._id}.${this.ext}`;
};

LibraryItemSchema.index({ status: 1, kind: 1, schoolKey: 1, courseKey: 1 });
LibraryItemSchema.index({ status: 1, createdAt: -1 });
LibraryItemSchema.index({ uploader: 1, createdAt: -1 });
LibraryItemSchema.index({ hash: 1 }, { sparse: true });

// An upload that was never confirmed disappears after an hour
LibraryItemSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: 60 * 60, partialFilterExpression: { status: "uploading" } },
);

module.exports = mongoose.model("LibraryItem", LibraryItemSchema);
module.exports.MIME_EXT = MIME_EXT;