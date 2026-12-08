"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const SBS = require("../sbs-core.js");

function box(type, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const out = Buffer.alloc(8 + body.length);
  out.writeUInt32BE(out.length, 0);
  out.write(type, 4, 4, "ascii");
  body.copy(out, 8);
  return out;
}

function concat(parts) {
  return Buffer.concat(parts);
}

function mdhd(timescale, duration, version) {
  if (version === 1) {
    const b = Buffer.alloc(36);
    b.writeUInt8(1, 0);
    b.writeUInt32BE(timescale, 20);
    b.writeUInt32BE(Math.floor(duration / 4294967296), 24);
    b.writeUInt32BE(duration >>> 0, 28);
    return box("mdhd", b);
  }
  const b = Buffer.alloc(24);
  b.writeUInt32BE(timescale, 12);
  b.writeUInt32BE(duration, 16);
  return box("mdhd", b);
}

function mvhd(timescale, duration, version) {
  const raw = mdhd(timescale, duration, version);
  raw.write("mvhd", 4, 4, "ascii");
  return raw;
}

function hdlr(kind) {
  const b = Buffer.alloc(28);
  b.write(kind, 8, 4, "ascii");
  return box("hdlr", b);
}

function stts(entries) {
  const b = Buffer.alloc(8 + entries.length * 8);
  b.writeUInt32BE(entries.length, 4);
  let q = 8;
  for (const [count, delta] of entries) {
    b.writeUInt32BE(count, q);
    b.writeUInt32BE(delta, q + 4);
    q += 8;
  }
  return box("stts", b);
}

function elst(entries, version) {
  const stride = version === 1 ? 20 : 12;
  const b = Buffer.alloc(8 + entries.length * stride);
  if (version === 1) b.writeUInt8(1, 0);
  b.writeUInt32BE(entries.length, 4);
  let q = 8;
  for (const entry of entries) {
    if (version === 1) {
      b.writeUInt32BE(Math.floor(entry.segment / 4294967296), q);
      b.writeUInt32BE(entry.segment >>> 0, q + 4);
      const media = entry.mediaTime < 0 ? BigInt(entry.mediaTime) : BigInt(entry.mediaTime);
      b.writeUInt32BE(Number((media >> 32n) & 0xffffffffn), q + 8);
      b.writeUInt32BE(Number(media & 0xffffffffn), q + 12);
    } else {
      b.writeUInt32BE(entry.segment, q);
      b.writeInt32BE(entry.mediaTime, q + 4);
    }
    b.writeUInt16BE(1, q + stride - 4);
    q += stride;
  }
  return box("elst", b);
}

function videoTrak(opts) {
  const md = mdhd(opts.timescale, opts.duration, opts.version || 0);
  const stbl = box("stbl", stts(opts.samples));
  const minf = box("minf", stbl);
  const mdia = box("mdia", concat([md, hdlr(opts.handler || "vide"), minf]));
  const parts = [];
  if (opts.edits) parts.push(box("edts", elst(opts.edits, opts.editVersion || 0)));
  parts.push(mdia);
  return box("trak", concat(parts));
}

function movie(opts) {
  const parts = [mvhd(opts.timescale, opts.duration, opts.version || 0)];
  for (const trak of opts.tracks) parts.push(trak);
  return box("moov", concat(parts));
}

test("picture end ignores a longer audio track", () => {
  const buf = movie({
    timescale: 1000,
    duration: 9000,
    tracks: [
      videoTrak({
        timescale: 15360,
        duration: 92160,
        samples: [[180, 512]],
        edits: [{ segment: 6000, mediaTime: 1024 }],
      }),
      videoTrak({
        handler: "soun",
        timescale: 48000,
        duration: 433024,
        samples: [[423, 1024]],
        edits: [{ segment: 9000, mediaTime: 1024 }],
      }),
    ],
  });
  assert.ok(Math.abs(SBS.videoPictureEnd(buf) - 6) < 0.001);
});

test("picture end matches the video samples when there is no edit list", () => {
  const buf = movie({
    timescale: 1000,
    duration: 8000,
    tracks: [
      videoTrak({
        timescale: 15360,
        duration: 122880,
        samples: [[240, 512]],
      }),
    ],
  });
  assert.ok(Math.abs(SBS.videoPictureEnd(buf) - 8) < 0.001);
});

test("a leading blank edit shifts the picture end", () => {
  const buf = movie({
    timescale: 1000,
    duration: 5500,
    tracks: [
      videoTrak({
        timescale: 30000,
        duration: 150000,
        samples: [[150, 1000]],
        edits: [
          { segment: 500, mediaTime: -1 },
          { segment: 5000, mediaTime: 0 },
        ],
      }),
    ],
  });
  assert.ok(Math.abs(SBS.videoPictureEnd(buf) - 5.5) < 0.001);
});

test("a padded edit list does not extend the picture past the samples", () => {
  const buf = movie({
    timescale: 1000,
    duration: 9000,
    tracks: [
      videoTrak({
        timescale: 15360,
        duration: 92160,
        samples: [[180, 512]],
        edits: [{ segment: 9000, mediaTime: 0 }],
      }),
    ],
  });
  assert.ok(Math.abs(SBS.videoPictureEnd(buf) - 6) < 0.001);
});

test("variable frame durations sum to the picture end", () => {
  const buf = movie({
    timescale: 90000,
    duration: 270000,
    tracks: [
      videoTrak({
        timescale: 90000,
        duration: 270000,
        samples: [
          [10, 3000],
          [5, 6000],
          [10, 3000],
        ],
      }),
    ],
  });
  // 10*(3000/90000) + 5*(6000/90000) + 10*(3000/90000) = 1
  assert.ok(Math.abs(SBS.videoPictureEnd(buf) - 1) < 0.001);
});

test("version 1 timescale headers and a moov that is not first", () => {
  const moov = movie({
    timescale: 600,
    duration: 4800,
    version: 1,
    tracks: [
      videoTrak({
        version: 1,
        timescale: 600,
        duration: 4800,
        samples: [[240, 20]],
        edits: [{ segment: 4800, mediaTime: 0 }],
        editVersion: 1,
      }),
    ],
  });
  const ftyp = box("ftyp", Buffer.from("isomiso2mp41", "ascii"));
  const mdat = box("mdat", Buffer.alloc(64, 1));
  const file = concat([ftyp, mdat, moov]);
  assert.ok(Math.abs(SBS.videoPictureEnd(file) - 8) < 0.001);
});

test("the longer video track wins over a thumbnail track", () => {
  const buf = movie({
    timescale: 1000,
    duration: 4000,
    tracks: [
      videoTrak({
        timescale: 1000,
        duration: 40,
        samples: [[1, 40]],
      }),
      videoTrak({
        timescale: 1000,
        duration: 4000,
        samples: [[120, 33]],
      }),
    ],
  });
  const end = SBS.videoPictureEnd(buf);
  assert.ok(end > 3.5 && end < 4.1, String(end));
});

test("non-mp4 bytes have no picture end", () => {
  assert.equal(SBS.videoPictureEnd(Buffer.from("not a media file")), null);
  assert.equal(SBS.videoPictureEnd(new Uint8Array([0, 0, 0, 0])), null);
});
