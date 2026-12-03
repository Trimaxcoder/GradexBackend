// services/storage.js
//
// File storage on Supabase Storage. Files are uploaded and downloaded directly
// between the phone and Supabase using short-lived links, so no file ever passes
// through this server or MongoDB (MongoDB only keeps the file's description).
//
// The Supabase client is created only when first used, so the server still
// starts if the settings are missing (the library then answers "not available yet").

const { createClient } = require("@supabase/supabase-js");

let client = null;

const bucketName = () => process.env.SUPABASE_BUCKET || "library";

function isConfigured() {
  return !!(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
}

function getClient() {
  if (!isConfigured()) {
    const err = new Error("Library storage is not set up yet.");
    err.code = "STORAGE_NOT_CONFIGURED";
    throw err;
  }
  if (!client) {
    // The service key is a secret and stays on this server only.
    client = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return client;
}

const store = () => getClient().storage.from(bucketName());

/** Turns a Supabase { error } answer into a normal thrown error. */
function check(result, what) {
  if (result && result.error) {
    const err = new Error(`${what}: ${result.error.message || "storage error"}`);
    err.storage = true;
    throw err;
  }
  return result.data;
}

/** A link that lets the phone upload ONE new file to [key] (valid 2 hours). */
async function presignUpload(key) {
  const data = check(await store().createSignedUploadUrl(key), "upload link");
  return data.signedUrl;
}

/** What the phone must send with the upload (PUT, raw file as the body). */
function uploadHeaders(mime) {
  const h = {
    "Content-Type": mime,
    "Cache-Control": "max-age=3600",
    "x-upsert": "false",
  };
  // Only needed if Supabase answers 401 to the upload; harmless otherwise.
  if (process.env.SUPABASE_ANON_KEY) h.apikey = process.env.SUPABASE_ANON_KEY;
  return h;
}

/**
 * A link that lets the phone read [key] for a few minutes.
 * With [download] (a file name) the browser saves the file instead of showing it.
 */
async function presignDownload(key, { expiresIn = 300, download } = {}) {
  const options = download ? { download } : undefined;
  const data = check(await store().createSignedUrl(key, expiresIn, options), "download link");
  return data.signedUrl;
}

/** { size, mime } of a file, or null if it does not exist. */
async function head(key) {
  const i = key.lastIndexOf("/");
  const folder = key.slice(0, i);
  const name = key.slice(i + 1);
  const rows = check(await store().list(folder, { limit: 100, search: name }), "file check");
  const f = (rows || []).find((x) => x.name === name);
  if (!f) return null;
  const m = f.metadata || {};
  return {
    size: Number(m.size !== undefined ? m.size : m.contentLength || 0),
    mime: m.mimetype || m.contentType || "",
  };
}

/** The first [n] bytes of a file (to check what the file really is). */
async function firstBytes(key, n = 12) {
  const url = await presignDownload(key, { expiresIn: 60 });
  const res = await fetch(url, { headers: { Range: `bytes=0-${n - 1}` } });
  if (!res.ok) throw new Error(`Could not read the file (${res.status})`);

  // Read only the first chunk(s): if the server ignored Range and is sending
  // the whole file, we stop after the first bytes anyway.
  const reader = res.body.getReader();
  const chunks = [];
  let got = 0;
  while (got < n) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
    got += value.length;
  }
  try {
    await reader.cancel();
  } catch (_) {}
  return Buffer.concat(chunks).subarray(0, n);
}

/** Moves a file inside the bucket (nothing is downloaded to this server). */
async function move(fromKey, toKey) {
  check(await store().move(fromKey, toKey), "move file");
}

/** Deletes a file. Never throws: a missing file is fine. */
async function remove(key) {
  if (!key) return;
  try {
    await store().remove([key]);
  } catch (err) {
    console.error("storage delete failed:", err.message);
  }
}

/**
 * Supabase has no "delete after a day" rule, so this removes uploads that were
 * never confirmed (files left in incoming/ for longer than [maxAgeMs]).
 */
async function sweepIncoming(maxAgeMs = 24 * 60 * 60 * 1000) {
  if (!isConfigured()) return 0;
  const rows = check(
    await store().list("incoming", {
      limit: 1000,
      sortBy: { column: "created_at", order: "asc" },
    }),
    "clean-up list",
  );
  const cutoff = Date.now() - maxAgeMs;
  const old = (rows || [])
    .filter((f) => f.name && f.created_at && new Date(f.created_at).getTime() < cutoff)
    .map((f) => `incoming/${f.name}`);
  if (old.length) await store().remove(old);
  return old.length;
}

module.exports = {
  isConfigured,
  presignUpload,
  uploadHeaders,
  presignDownload,
  head,
  firstBytes,
  move,
  remove,
  sweepIncoming,
};