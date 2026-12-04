// routes/library.js
//
// Past questions and course PDFs. Files live in Supabase Storage; the database
// only keeps their description.
//
//   POST   /api/library/upload-url      ask permission to upload a file
//   POST   /api/library/:id/complete    tell the server the upload finished
//   GET    /api/library                 search (published files)  ?kind=&q=&school=&department=&level=&session=&mine=1&skip=
//   GET    /api/library/queue           files waiting for a course rep / the superadmin
//   GET    /api/library/usage           storage used so far (superadmin only)
//   GET    /api/library/filters         schools and sessions that have files (for the filter screen)
//   GET    /api/library/:id             one file's details
//   GET    /api/library/:id/file        a 5-minute link to view the file (?download=1 to save it)
//   POST   /api/library/:id/report      report a file (3 reports hide it)
//   PUT    /api/library/:id/review      { action: 'approve' | 'reject' }  reps / superadmin
//   DELETE /api/library/:id             uploader, a rep of that school, or the superadmin
//
// Rules:
//   - past questions: anyone can upload, published at once
//   - course PDFs: the first 3 for a school + course are published at once,
//     the 4th onwards wait for that school's course rep (or the superadmin)
//   - every file is at most 15 MB; images are accepted too
//   - reps and the superadmin can delete files; reps for their own school only

const express = require("express");
const mongoose = require("mongoose");
const rateLimit = require("express-rate-limit");

const { protect } = require("../middleware/auth");
const LibraryItem = require("../models/LibraryItem");
const storage = require("../services/storage");
const { displayName } = require("../utils/displayName");

const { MIME_EXT } = LibraryItem;
const router = express.Router();
router.use(protect);

const isId = mongoose.isValidObjectId;

// ── Rules in one place ───────────────────────────────────────────────────────
const MAX_BYTES = 15 * 1024 * 1024;
const FREE_COURSE_PDFS = 3; // per school + course, before a rep must approve
const DAILY_UPLOADS = { past_question: 10, course_pdf: 5 };
const REPORTS_TO_HIDE = 3;
const PAGE = 20;
const KINDS = ["past_question", "course_pdf"];

// The free Supabase plan has about 1 GB of storage. New uploads are refused
// before that is reached (change with LIBRARY_MAX_TOTAL_BYTES on Render).
// A value under 50 MB is almost certainly a mistake (for example "900" typed
// meaning 900 MB), so it is ignored and the default is used.
const DEFAULT_TOTAL_BYTES = 900 * 1024 * 1024;
const envTotal = Number(process.env.LIBRARY_MAX_TOTAL_BYTES);
const MAX_TOTAL_BYTES =
  Number.isFinite(envTotal) && envTotal >= 50 * 1024 * 1024 ? envTotal : DEFAULT_TOTAL_BYTES;
if (process.env.LIBRARY_MAX_TOTAL_BYTES && MAX_TOTAL_BYTES === DEFAULT_TOTAL_BYTES) {
  console.warn(
    `LIBRARY_MAX_TOTAL_BYTES="${process.env.LIBRARY_MAX_TOTAL_BYTES}" is too small to be right (it is in bytes). Using 900 MB.`,
  );
}

// ── Small helpers ────────────────────────────────────────────────────────────
const fail = (res, status, message) => res.status(status).json({ success: false, message });

const wrap = (fn) => async (req, res, next) => {
  try {
    await fn(req, res, next);
  } catch (err) {
    if (err && err.code === "STORAGE_NOT_CONFIGURED") {
      return fail(res, 503, "The library is not available yet. Please try again later.");
    }
    next(err);
  }
};

const perUser = (max, windowMs, message) =>
  rateLimit({
    windowMs,
    max,
    keyGenerator: (req) => String(req.user && req.user._id),
    validate: false,
    message: { success: false, message },
    standardHeaders: true,
    legacyHeaders: false,
  });

const uploadLimiter = perUser(30, 60 * 60 * 1000, "Too many uploads. Try again later.");
const listLimiter = perUser(120, 60 * 1000, "Too many searches. Try again in a moment.");

const clean = (v, max) =>
  String(v === undefined || v === null ? "" : v)
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, max);
const norm = (s) => clean(s, 200).toLowerCase();
const courseKeyOf = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const escapeRe = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Who is a moderator? The superadmin (everywhere) or a verified course rep
// (only for files of their own school).
const isSuper = (u) => !!u.isSuperAdmin;
const repSchool = (u) =>
  u.isAdmin && u.adminScope && u.adminScope.school ? norm(u.adminScope.school) : "";
const canModerate = (u, item) =>
  isSuper(u) || (!!repSchool(u) && repSchool(u) === item.schoolKey);

/** Bytes used by all files that exist or are being uploaded. */
async function usedBytes() {
  const rows = await LibraryItem.aggregate([
    { $group: { _id: null, total: { $sum: "$size" } } },
  ]);
  return rows.length ? rows[0].total : 0;
}

/** What the app is allowed to see about a file. Never the storage key. */
const view = (it, user) => {
  const mine = String(it.uploader) === String(user._id);
  const mod = canModerate(user, it);
  return {
    id: String(it._id),
    kind: it.kind,
    status: it.status,
    courseCode: it.courseCode,
    courseTitle: it.courseTitle,
    school: it.school,
    department: it.department,
    level: it.level,
    session: it.session,
    semester: it.semester,
    examType: it.examType,
    description: it.description,
    mime: it.mime,
    size: it.size,
    pages: it.pages,
    uploaderName: it.uploaderName,
    downloads: it.downloads,
    createdAt: it.createdAt,
    mine,
    canDelete: mine || mod,
    canModerate: mod,
  };
};

// The real first bytes of a file must match what it claims to be
function matchesMagic(mime, b) {
  if (!b || b.length < 4) return false;
  if (mime === "application/pdf") return b.subarray(0, 5).toString("latin1") === "%PDF-";
  if (mime === "image/jpeg") return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (mime === "image/png") return b[0] === 0x89 && b.subarray(1, 4).toString("latin1") === "PNG";
  return false;
}

/** The file may be seen when it is published, or by its uploader or a moderator. */
const canSee = (it, user) =>
  it.status === "published" ||
  String(it.uploader) === String(user._id) ||
  canModerate(user, it);

// ══════════════════════════════════════════════════════════════════════════════
//  UPLOAD: step 1, ask for permission
// ══════════════════════════════════════════════════════════════════════════════
router.post(
  "/upload-url",
  uploadLimiter,
  wrap(async (req, res) => {
    const b = req.body || {};
    const me = req.user;

    const kind = b.kind;
    if (!KINDS.includes(kind)) return fail(res, 400, "Choose past question or course PDF.");

    const school = clean(b.school, 120);
    const courseCode = clean(b.courseCode, 20);
    const courseKey = courseKeyOf(courseCode);
    const session = clean(b.session, 9);
    if (!school) return fail(res, 400, "Choose the school.");
    if (courseKey.length < 2) return fail(res, 400, "Enter the course code, like CSC 201.");
    if (kind === "past_question" && !/^\d{4}(\/\d{4})?$/.test(session)) {
      return fail(res, 400, "Enter the session, like 2023/2024.");
    }

    const mime = String(b.mime || "").toLowerCase();
    const ext = MIME_EXT[mime];
    if (!ext) return fail(res, 400, "Only PDF, JPG or PNG files are allowed.");

    const size = Number(b.size);
    if (!Number.isInteger(size) || size <= 0) return fail(res, 400, "Invalid file size.");
    if (size > MAX_BYTES) return fail(res, 400, "The file is bigger than 15 MB.");

    const used = await usedBytes();
    if (used + size > MAX_TOTAL_BYTES) {
      console.warn(
        `Library full check refused an upload: used=${used} bytes, file=${size} bytes, limit=${MAX_TOTAL_BYTES} bytes`,
      );
      return fail(res, 503, "The library is full right now. Please try again later.");
    }

    const schoolKey = norm(school);
    const draft = { schoolKey };

    // Daily limit for ordinary students (reps and the superadmin are not limited)
    if (!canModerate(me, draft)) {
      const todays = await LibraryItem.countDocuments({
        uploader: me._id,
        kind,
        createdAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      });
      if (todays >= DAILY_UPLOADS[kind]) {
        return fail(res, 429, "You have reached today's upload limit. Try again tomorrow.");
      }
    }

    // The same file twice is refused (the app sends a fingerprint of the file)
    const hash = /^[a-f0-9]{64}$/i.test(String(b.hash || "")) ? String(b.hash).toLowerCase() : undefined;
    if (hash) {
      const dup = await LibraryItem.exists({
        hash,
        status: { $in: ["published", "pending", "hidden"] },
      });
      if (dup) return fail(res, 409, "This file has already been uploaded.");
    }

    const pages = Number.isInteger(Number(b.pages)) ? Math.max(0, Math.min(Number(b.pages), 1000)) : 0;

    const id = new mongoose.Types.ObjectId();
    const item = new LibraryItem({
      _id: id,
      kind,
      status: "uploading",
      school,
      schoolKey,
      department: clean(b.department, 100),
      departmentKey: norm(b.department),
      level: clean(b.level, 10),
      courseCode,
      courseKey,
      courseTitle: clean(b.courseTitle, 120),
      session,
      semester: ["first", "second"].includes(b.semester) ? b.semester : "",
      examType: ["exam", "test", "quiz", "other"].includes(b.examType) ? b.examType : "",
      description: clean(b.description, 300),
      mime,
      ext,
      size,
      pages,
      hash,
      uploader: me._id,
      uploaderName: displayName(me, "Student"),
    });

    const uploadUrl = await storage.presignUpload(item.incomingKey());
    await item.save();

    res.status(201).json({
      success: true,
      id: String(id),
      uploadUrl,
      // The phone sends the file with an HTTP PUT to uploadUrl: these headers,
      // and the raw file bytes as the body. The server checks the real file
      // contents again when the upload is confirmed.
      method: "PUT",
      headers: storage.uploadHeaders(mime),
      expiresInSec: 7200,
    });
  }),
);

// ══════════════════════════════════════════════════════════════════════════════
//  UPLOAD: step 2, the phone says it finished
// ══════════════════════════════════════════════════════════════════════════════
router.post(
  "/:id/complete",
  wrap(async (req, res) => {
    if (!isId(req.params.id)) return fail(res, 400, "Invalid id.");

    const item = await LibraryItem.findOne({
      _id: req.params.id,
      uploader: req.user._id,
      status: "uploading",
    });
    if (!item) return fail(res, 404, "Upload not found. Please start again.");

    const incoming = item.incomingKey();

    const head = await storage.head(incoming);
    if (!head) return fail(res, 400, "The upload did not finish. Please try again.");

    const reject = async (message) => {
      await storage.remove(incoming);
      await item.deleteOne();
      return fail(res, 400, message);
    };

    if (head.size <= 0 || head.size > MAX_BYTES) return reject("The file is bigger than 15 MB.");

    const bytes = await storage.firstBytes(incoming, 12);
    if (!matchesMagic(item.mime, bytes)) return reject("That file is not a valid PDF or image.");

    // Move it to its permanent place (inside the bucket, nothing passes through here)
    const finalKey = item.finalKey();
    await storage.move(incoming, finalKey);

    item.size = head.size;
    item.fileKey = finalKey;

    // Course PDFs: the first 3 for this school + course go live at once, the
    // rest wait for a course rep. Past questions always go live at once.
    let status = "published";
    if (item.kind === "course_pdf" && !canModerate(req.user, item)) {
      const existing = await LibraryItem.countDocuments({
        _id: { $ne: item._id },
        kind: "course_pdf",
        schoolKey: item.schoolKey,
        courseKey: item.courseKey,
        status: { $in: ["published", "pending"] },
      });
      if (existing >= FREE_COURSE_PDFS) status = "pending";
    }

    item.status = status;
    item.publishedAt = status === "published" ? new Date() : null;
    await item.save();

    res.status(201).json({
      success: true,
      item: view(item, req.user),
      message:
        status === "published"
          ? "Uploaded. Thank you for sharing!"
          : "Uploaded. It will appear after your course rep approves it.",
    });
  }),
);

// ══════════════════════════════════════════════════════════════════════════════
//  BROWSE
// ══════════════════════════════════════════════════════════════════════════════
router.get(
  "/",
  listLimiter,
  wrap(async (req, res) => {
    const q = clean(req.query.q, 60);
    const skip = Math.max(0, Math.min(parseInt(req.query.skip, 10) || 0, 2000));
    const filter = {};

    if (req.query.mine === "1") {
      filter.uploader = req.user._id; // my own uploads, in any status
    } else {
      filter.status = "published";
    }

    if (KINDS.includes(req.query.kind)) filter.kind = req.query.kind;
    if (req.query.school) filter.schoolKey = norm(req.query.school);
    if (req.query.department) filter.departmentKey = norm(req.query.department);
    if (req.query.level) filter.level = clean(req.query.level, 10);
    if (req.query.session) filter.session = clean(req.query.session, 9);

    if (q.length >= 2) {
      const or = [{ courseTitle: new RegExp(escapeRe(q), "i") }];
      const key = courseKeyOf(q);
      if (key.length >= 2) or.push({ courseKey: new RegExp(escapeRe(key)) });
      filter.$or = or;
    }

    const rows = await LibraryItem.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(PAGE + 1)
      .maxTimeMS(5000);

    res.json({
      success: true,
      items: rows.slice(0, PAGE).map((r) => view(r, req.user)),
      hasMore: rows.length > PAGE,
    });
  }),
);

// Files waiting for review (reported ones too). Must stay above "/:id".
router.get(
  "/queue",
  wrap(async (req, res) => {
    const filter = { status: { $in: ["pending", "hidden"] } };
    if (!isSuper(req.user)) {
      const school = repSchool(req.user);
      if (!school) return fail(res, 403, "Only course reps can review uploads.");
      filter.schoolKey = school;
    }
    const rows = await LibraryItem.find(filter).sort({ createdAt: 1 }).limit(100);
    res.json({ success: true, items: rows.map((r) => view(r, req.user)) });
  }),
);

// Which schools and sessions have published files (for the filter screen)
router.get(
  "/filters",
  listLimiter,
  wrap(async (req, res) => {
    const schools = await LibraryItem.aggregate([
      { $match: { status: "published" } },
      { $group: { _id: "$schoolKey", name: { $first: "$school" }, count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 200 },
    ]);
    const sessions = await LibraryItem.distinct("session", {
      status: "published",
      session: { $ne: "" },
    });
    res.json({
      success: true,
      schools: schools.map((s) => ({ name: s.name, count: s.count })),
      sessions: sessions.sort().reverse().slice(0, 30),
    });
  }),
);

// How much of the free storage is used (superadmin only)
router.get(
  "/usage",
  wrap(async (req, res) => {
    if (!isSuper(req.user)) return fail(res, 403, "Only the superadmin can see this.");
    const used = await usedBytes();
    res.json({
      success: true,
      usedBytes: used,
      maxBytes: MAX_TOTAL_BYTES,
      percent: Math.round((used / MAX_TOTAL_BYTES) * 100),
    });
  }),
);

router.get(
  "/:id",
  wrap(async (req, res) => {
    if (!isId(req.params.id)) return fail(res, 400, "Invalid id.");
    const item = await LibraryItem.findById(req.params.id);
    if (!item || item.status === "uploading" || !canSee(item, req.user)) {
      return fail(res, 404, "File not found.");
    }
    res.json({ success: true, item: view(item, req.user) });
  }),
);

// ══════════════════════════════════════════════════════════════════════════════
//  VIEW / DOWNLOAD
// ══════════════════════════════════════════════════════════════════════════════
router.get(
  "/:id/file",
  wrap(async (req, res) => {
    if (!isId(req.params.id)) return fail(res, 400, "Invalid id.");
    const item = await LibraryItem.findById(req.params.id);
    if (!item || item.status === "uploading" || !item.fileKey || !canSee(item, req.user)) {
      return fail(res, 404, "File not found.");
    }

    const wantsDownload = req.query.download === "1";
    const saveAs = `${item.courseKey}-${item.session ? item.session.replace("/", "-") : item.kind}.${item.ext}`;
    const url = await storage.presignDownload(item.fileKey, {
      expiresIn: 300,
      download: wantsDownload ? saveAs : undefined,
    });

    if (item.status === "published" && String(item.uploader) !== String(req.user._id)) {
      LibraryItem.updateOne({ _id: item._id }, { $inc: { downloads: 1 } }).catch(() => {});
    }

    res.json({ success: true, url, mime: item.mime, size: item.size, expiresInSec: 300 });
  }),
);

// ══════════════════════════════════════════════════════════════════════════════
//  REPORT / REVIEW / DELETE
// ══════════════════════════════════════════════════════════════════════════════
router.post(
  "/:id/report",
  wrap(async (req, res) => {
    if (!isId(req.params.id)) return fail(res, 400, "Invalid id.");

    const upd = await LibraryItem.findOneAndUpdate(
      { _id: req.params.id, status: "published", uploader: { $ne: req.user._id } },
      { $addToSet: { reports: req.user._id } },
      { new: true },
    );
    if (!upd) return fail(res, 404, "File not found.");

    if (upd.reports.length >= REPORTS_TO_HIDE) {
      await LibraryItem.updateOne({ _id: upd._id, status: "published" }, { $set: { status: "hidden" } });
    }
    res.json({ success: true, message: "Thank you. We will look at it." });
  }),
);

router.put(
  "/:id/review",
  wrap(async (req, res) => {
    if (!isId(req.params.id)) return fail(res, 400, "Invalid id.");
    const action = req.body && req.body.action;
    if (action !== "approve" && action !== "reject") return fail(res, 400, "Unknown action.");

    const item = await LibraryItem.findOne({
      _id: req.params.id,
      status: { $in: ["pending", "hidden"] },
    });
    if (!item || !canModerate(req.user, item)) return fail(res, 404, "File not found.");

    if (action === "reject") {
      await storage.remove(item.fileKey);
      await item.deleteOne();
      return res.json({ success: true, removed: true });
    }

    item.status = "published";
    item.reports = [];
    item.approvedBy = req.user._id;
    item.publishedAt = item.publishedAt || new Date();
    await item.save();
    res.json({ success: true, item: view(item, req.user) });
  }),
);

router.delete(
  "/:id",
  wrap(async (req, res) => {
    if (!isId(req.params.id)) return fail(res, 400, "Invalid id.");
    const item = await LibraryItem.findById(req.params.id);
    if (!item) return fail(res, 404, "File not found.");

    const mine = String(item.uploader) === String(req.user._id);
    if (!mine && !canModerate(req.user, item)) return fail(res, 403, "You cannot delete this file.");

    await storage.remove(item.fileKey);
    await storage.remove(item.incomingKey());
    await item.deleteOne();
    res.json({ success: true });
  }),
);

// Supabase has no "delete after a day" rule, so unfinished uploads are removed here
// (every 6 hours, and once shortly after the server starts).
const sweep = () =>
  storage
    .sweepIncoming()
    .catch((err) => console.error("library clean-up failed:", err.message));
setInterval(sweep, 6 * 60 * 60 * 1000).unref();
setTimeout(sweep, 2 * 60 * 1000).unref();

module.exports = router;