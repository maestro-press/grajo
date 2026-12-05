// servers/storage/engine-copy.js verifyAll + the ops CLI: an independent
// checksum list may hash a fixed PREFIX of every object instead of the whole
// object (Funkwhale's music_upload.checksum covers the first 102400 bytes).
// Companion to tests/storage-engine-copy.test.js: same in-memory endpoints,
// same state-log plumbing, no edits to that file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  copyAll, verifyAll, StateLog, UploadLog, parseChecksums, MIN_PART_SIZE,
} from "../servers/storage/engine-copy.js";
import { main, parseChecksumSpec } from "../scripts/ops/storage-engine-copy.mjs";
import { makeFakeEndpoint } from "./helpers/fake-s3-endpoint.mjs";

const PS = MIN_PART_SIZE; // 5 MiB parts keep the fixtures small
const sha = (b) => createHash("sha256").update(b).digest("hex");
const bytes = (n, seed = 1) => { const b = Buffer.allocUnsafe(n); for (let i = 0; i < n; i++) b[i] = (i * 31 + seed) & 0xff; return b; };

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "engine-copy-prefix-"));
  const src = makeFakeEndpoint("minio:9000");
  const dst = makeFakeEndpoint("garage:3900");
  const statePath = join(dir, "copy-state.jsonl");
  const run = async () => {
    const state = new StateLog(statePath);
    const uploads = new UploadLog(`${statePath}.uploads.jsonl`);
    try { return await copyAll({ src, dst, state, uploads, partSize: PS, retryDelayMs: 1 }); }
    finally { state.close(); uploads.closeFd(); }
  };
  const verify = (o = {}) => verifyAll({ src, dst, state: new StateLog(statePath, { readOnly: true }), ...o });
  return { dir, src, dst, statePath, run, verify, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a list that hashes only the first N bytes matches when the prefix is declared", async () => {
  const t = setup();
  try {
    const N = 102400;
    const data = bytes(300000, 3);
    t.src.seed("fw", "tracks/long.mp3", data, { "content-type": "audio/mpeg" });
    assert.equal((await t.run()).ok, true);
    const listed = parseChecksums(`tracks/long.mp3\tsha256:${sha(data.subarray(0, N))}\n`);

    // Today's behaviour, pinned: the whole-object hash never equals the prefix.
    const whole = await t.verify({ checksums: { fw: listed } });
    assert.equal(whole.buckets.fw.checksum_mismatch_count, 1);
    assert.deepEqual(whole.buckets.fw.checksum_mismatch.map((x) => x.key), ["tracks/long.mp3"]);
    assert.equal(whole.buckets.fw.checksum_covered, 0);
    assert.equal(whole.ok, false);

    // With the prefix declared the same list agrees with the bytes on the target.
    const v = await t.verify({ checksums: { fw: listed }, checksumPrefix: { fw: N } });
    assert.equal(v.buckets.fw.checksum_mismatch_count, 0);
    assert.equal(v.buckets.fw.checksum_covered, 1);
    assert.equal(v.buckets.fw.checksum_prefix_bytes, N);
    assert.equal(v.buckets.fw.bytes_hashed, data.length, "the whole object is still hashed for every other check");
    assert.equal(v.ok, true, JSON.stringify(v.buckets.fw, null, 1));
  } finally { t.cleanup(); }
});

test("an object shorter than the prefix has the same prefix hash as its whole-object hash", async () => {
  const t = setup();
  try {
    const data = bytes(50000, 5);
    t.src.seed("fw", "tracks/short.mp3", data);
    assert.equal((await t.run()).ok, true);
    const listed = parseChecksums(`tracks/short.mp3\t${sha(data)}\n`); // no "sha256:" either
    const v = await t.verify({ checksums: { fw: listed }, checksumPrefix: { fw: 102400 } });
    assert.equal(v.buckets.fw.checksum_covered, 1);
    assert.equal(v.buckets.fw.checksum_mismatch_count, 0);
    assert.equal(v.ok, true, JSON.stringify(v.buckets.fw, null, 1));
  } finally { t.cleanup(); }
});

test("a prefix hash that does not match the target bytes is still a checksum_mismatch", async () => {
  const t = setup();
  try {
    const N = 102400;
    const data = bytes(300000, 8);
    t.src.seed("fw", "tracks/a.mp3", data);
    assert.equal((await t.run()).ok, true);
    // Same first N bytes as a DIFFERENT tail: only a whole-object list could tell them apart.
    const wrongPrefix = sha(bytes(N, 9));
    const v = await t.verify({ checksums: { fw: parseChecksums(`tracks/a.mp3\t${wrongPrefix}\n`) }, checksumPrefix: { fw: N } });
    assert.equal(v.ok, false);
    assert.deepEqual(v.buckets.fw.checksum_mismatch, [{ key: "tracks/a.mp3", expected: wrongPrefix, dest: sha(data.subarray(0, N)) }]);
    assert.equal(v.buckets.fw.checksum_covered, 0);
    assert.equal(v.buckets.fw.content_mismatch_count, 0, "the bytes on the target are the source's own");
  } finally { t.cleanup(); }
});

test("the destination body is read exactly once per object when a prefix is set", async () => {
  const t = setup();
  try {
    const N = 102400;
    for (let i = 0; i < 3; i++) t.src.seed("fw", `tracks/${i}.mp3`, bytes(200000 + i, i));
    assert.equal((await t.run()).ok, true);
    t.src.calls.length = 0;
    t.dst.calls.length = 0;
    const listed = parseChecksums([0, 1, 2].map((i) => `tracks/${i}.mp3\t${sha(bytes(200000 + i, i).subarray(0, N))}`).join("\n") + "\n");
    const v = await t.verify({ checksums: { fw: listed }, checksumPrefix: { fw: N } });
    assert.equal(v.buckets.fw.checksum_covered, 3, JSON.stringify(v.buckets.fw.checksum_mismatch));
    const destGets = t.dst.calls.filter((c) => c[0] === "get").map((c) => c[2]);
    assert.deepEqual(destGets.sort(), ["tracks/0.mp3", "tracks/1.mp3", "tracks/2.mp3"], "one GET per object, never a second download");
    assert.equal(t.src.calls.filter((c) => c[0] === "get").length, 0, "and no source re-read");
  } finally { t.cleanup(); }
});

test("CLI --checksums: an optional @prefix=N, refused when it is not a positive whole number", async () => {
  assert.deepEqual(parseChecksumSpec("B=F@prefix=102400"), { bucket: "B", file: "F", prefixBytes: 102400 });
  assert.deepEqual(parseChecksumSpec("B=/tmp/fw.tsv"), { bucket: "B", file: "/tmp/fw.tsv", prefixBytes: null });
  for (const bad of ["B=F@prefix=0", "B=F@prefix=abc", "B=F@prefix=", "B=F@prefix=-5", "B=F@prefix=1.5", "B=F@prefix=99999999999999999999", "=F", "B="]) {
    assert.throws(() => parseChecksumSpec(bad), /--checksums/, bad);
  }
  // The refusal takes the existing usage-error exit path (2), before any read.
  const env = {};
  for (const k of ["COPY_FROM_ACCESS_KEY", "COPY_FROM_SECRET_KEY", "COPY_TO_ACCESS_KEY", "COPY_TO_SECRET_KEY"]) { env[k] = process.env[k]; process.env[k] = "test"; }
  const errs = [];
  const orig = console.error;
  console.error = (m) => errs.push(String(m));
  const dir = mkdtempSync(join(tmpdir(), "engine-copy-prefix-cli-"));
  try {
    const statePath = join(dir, "state.jsonl");
    new StateLog(statePath).close();
    const argv = (spec) => ["verify", "--from", "http://127.0.0.1:1", "--to", "http://127.0.0.1:2", "--all", "--state", statePath, "--report", join(dir, "r.json"), "--checksums", spec];
    assert.equal(await main(argv("b=x@prefix=0")), 2);
    assert.equal(await main(argv("b=x@prefix=abc")), 2);
    assert.equal(await main(argv("b=x@prefix=")), 2);
    assert.equal(await main(argv("b=x")), 1, "an unreadable checksum file is a plain failure, not a usage error");
  } finally {
    console.error = orig;
    for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(errs.filter((e) => /a prefix must be a positive whole number/.test(e)).length, 3);
});

// The destination body is delivered in fixed-size chunks, so the prefix can
// start and end anywhere inside one of them: the split of the stream must not
// change which bytes the prefix hash covers.
test("a prefix that ends inside a chunk covers exactly its bytes (1000-byte chunks, 103 of them)", async () => {
  const t = setup();
  try {
    const N = 102400; // 102 whole 1000-byte chunks plus 400 bytes of the 103rd
    const data = bytes(300000, 11);
    t.src.seed("fw", "tracks/chunked.mp3", data);
    assert.equal((await t.run()).ok, true);
    t.dst.faults.chunk = 1000; // the read under test is the destination body

    const ok = await t.verify({ checksums: { fw: parseChecksums(`tracks/chunked.mp3\t${sha(data.subarray(0, N))}\n`) }, checksumPrefix: { fw: N } });
    assert.equal(ok.buckets.fw.checksum_mismatch_count, 0, JSON.stringify(ok.buckets.fw.checksum_mismatch));
    assert.equal(ok.buckets.fw.checksum_covered, 1);
    assert.equal(ok.buckets.fw.checksum_prefix_bytes, N);
    assert.equal(ok.buckets.fw.bytes_hashed, data.length, "the whole object is still read and hashed");
    assert.equal(ok.buckets.fw.content_mismatch_count, 0);
    assert.equal(ok.ok, true, JSON.stringify(ok.buckets.fw, null, 1));

    // 200 bytes short of the declared prefix: a genuinely different byte range.
    const short = await t.verify({ checksums: { fw: parseChecksums(`tracks/chunked.mp3\t${sha(data.subarray(0, 102000))}\n`) }, checksumPrefix: { fw: N } });
    assert.equal(short.ok, false);
    assert.equal(short.buckets.fw.checksum_covered, 0);
    assert.deepEqual(short.buckets.fw.checksum_mismatch, [{ key: "tracks/chunked.mp3", expected: sha(data.subarray(0, 102000)), dest: sha(data.subarray(0, N)) }]);
    assert.equal(short.buckets.fw.content_mismatch_count, 0, "the full-object hash still agrees with the state record");
  } finally { t.cleanup(); }
});

// A prefix that is an exact multiple of the chunk size ends on a chunk boundary.
test("a prefix that ends on a chunk boundary covers exactly its bytes (1024-byte chunks, 100 of them)", async () => {
  const t = setup();
  try {
    const N = 102400; // 100 x 1024
    const data = bytes(300000, 12);
    t.src.seed("fw", "tracks/aligned.mp3", data);
    assert.equal((await t.run()).ok, true);
    t.dst.faults.chunk = 1024;

    const v = await t.verify({ checksums: { fw: parseChecksums(`tracks/aligned.mp3\t${sha(data.subarray(0, N))}\n`) }, checksumPrefix: { fw: N } });
    assert.equal(v.buckets.fw.checksum_mismatch_count, 0, JSON.stringify(v.buckets.fw.checksum_mismatch));
    assert.equal(v.buckets.fw.checksum_covered, 1);
    assert.equal(v.buckets.fw.checksum_prefix_bytes, N);
    assert.equal(v.buckets.fw.bytes_hashed, data.length);
    assert.equal(v.ok, true, JSON.stringify(v.buckets.fw, null, 1));
  } finally { t.cleanup(); }
});