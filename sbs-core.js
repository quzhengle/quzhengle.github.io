/**
 * Full-frame side-by-side (full SBS) layout.
 *
 * Each eye keeps the entire source picture at its own aspect ratio.
 * A small horizontal disparity (strength 8) is applied by padding, not by
 * cropping or stretching. Output width is two eyes; this is not half SBS.
 *
 * Works in the browser (global SBSCore) and in Node tests (module.exports).
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  root.SBSCore = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  var STRENGTH = 8;
  // Longest side of the picture inside one eye. Caps mobile fill-rate.
  // The full frame is scaled uniformly to fit; it is never cropped.
  var MAX_CONTENT_EDGE = 960;

  function evenDown(n) {
    var r = Math.round(n);
    var e = r - (r % 2);
    return e < 2 ? 2 : e;
  }

  function computeLayout(videoWidth, videoHeight) {
    var vw = Math.max(1, Math.round(Number(videoWidth) || 1));
    var vh = Math.max(1, Math.round(Number(videoHeight) || 1));
    var scale = Math.min(1, MAX_CONTENT_EDGE / vw, MAX_CONTENT_EDGE / vh);
    var contentW = evenDown(vw * scale);
    var contentH = evenDown((contentW * vh) / vw);
    if (contentH > MAX_CONTENT_EDGE + 1) {
      contentH = evenDown(MAX_CONTENT_EDGE);
      contentW = evenDown((contentH * vw) / vh);
    }

    // Same disparity formula as before: (strength/40) * width * 0.06.
    // Padding absorbs ± this shift so neither eye loses edge pixels.
    var shift = Math.max(0, Math.round((STRENGTH / 40) * contentW * 0.06));
    var eyeW = contentW + shift * 2;
    var eyeH = contentH;

    return {
      strength: STRENGTH,
      mode: "full-sbs",
      videoW: vw,
      videoH: vh,
      scale: contentW / vw,
      contentW: contentW,
      contentH: contentH,
      shift: shift,
      eyeW: eyeW,
      eyeH: eyeH,
      outputW: eyeW * 2,
      outputH: eyeH,
    };
  }

  /**
   * Destination rects for the full source frame inside the output canvas.
   * Left eye content sits `2*shift` from the left (black pad on the outside).
   * Right eye content starts at the eye boundary (black pad on the outside).
   * Relative disparity is `2*shift`, matching the previous ±shift pair.
   */
  function contentRects(layout) {
    return {
      left: { x: layout.shift * 2, y: 0, w: layout.contentW, h: layout.contentH },
      right: { x: layout.eyeW, y: 0, w: layout.contentW, h: layout.contentH },
    };
  }

  /**
   * Draw both eyes. Source rectangle is always the entire frame.
   * `source` is a CanvasImageSource (video, canvas, or image).
   */
  function drawSBS(ctx, source, videoWidth, videoHeight, layout) {
    var rects = contentRects(layout);
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, layout.outputW, layout.outputH);
    ctx.drawImage(
      source,
      0,
      0,
      videoWidth,
      videoHeight,
      rects.left.x,
      rects.left.y,
      rects.left.w,
      rects.left.h
    );
    ctx.drawImage(
      source,
      0,
      0,
      videoWidth,
      videoHeight,
      rects.right.x,
      rects.right.y,
      rects.right.w,
      rects.right.h
    );
    return rects;
  }

  var CONTAINERS = { moov: 1, trak: 1, mdia: 1, minf: 1, stbl: 1, edts: 1 };

  function fourcc(view, offset) {
    return String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3)
    );
  }

  function u64(view, offset) {
    return view.getUint32(offset) * 4294967296 + view.getUint32(offset + 4);
  }

  function i64(view, offset) {
    return view.getInt32(offset) * 4294967296 + view.getUint32(offset + 4);
  }

  function readBoxHeader(view, offset, end) {
    if (offset + 8 > end) return null;
    var size = view.getUint32(offset);
    var type = fourcc(view, offset + 4);
    var header = 8;
    if (size === 1) {
      if (offset + 16 > end) return null;
      size = u64(view, offset + 8);
      header = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < header || offset + size > end) return null;
    return { start: offset, size: size, header: header, type: type };
  }

  function forEachBox(view, start, end, fn) {
    var offset = start;
    while (offset + 8 <= end) {
      var box = readBoxHeader(view, offset, end);
      if (!box) break;
      fn(box);
      offset += box.size;
    }
  }

  function walk(view, start, end, fn, depth) {
    if (depth > 8) return;
    forEachBox(view, start, end, function (box) {
      fn(box);
      if (CONTAINERS[box.type]) {
        walk(view, box.start + box.header, box.start + box.size, fn, depth + 1);
      }
    });
  }

  // mdhd and mvhd share the timescale/duration prefix.
  function readTimescaleDuration(view, box) {
    var p = box.start + box.header;
    if (p + 20 > box.start + box.size) return null;
    var ver = view.getUint8(p);
    if (ver === 1) {
      if (p + 32 > box.start + box.size) return null;
      return { timescale: view.getUint32(p + 20), duration: u64(view, p + 24) };
    }
    return { timescale: view.getUint32(p + 12), duration: view.getUint32(p + 16) };
  }

  function readHandler(view, box) {
    var p = box.start + box.header;
    if (p + 12 > box.start + box.size) return "";
    return fourcc(view, p + 8);
  }

  function readSttsSum(view, box) {
    var p = box.start + box.header;
    if (p + 8 > box.start + box.size) return 0;
    var count = view.getUint32(p + 4);
    var max = Math.floor((box.start + box.size - (p + 8)) / 8);
    if (count > max) count = max;
    var total = 0;
    var q = p + 8;
    for (var i = 0; i < count; i++) {
      var samples = view.getUint32(q);
      var delta = view.getUint32(q + 4);
      total += samples * delta;
      q += 8;
    }
    return total;
  }

  function readElst(view, box) {
    var p = box.start + box.header;
    if (p + 8 > box.start + box.size) return [];
    var ver = view.getUint8(p);
    var count = view.getUint32(p + 4);
    var stride = ver === 1 ? 20 : 12;
    var max = Math.floor((box.start + box.size - (p + 8)) / stride);
    if (count > max) count = max;
    var entries = [];
    var q = p + 8;
    for (var i = 0; i < count; i++) {
      if (ver === 1) {
        entries.push({ segment: u64(view, q), mediaTime: i64(view, q + 8) });
      } else {
        entries.push({ segment: view.getUint32(q), mediaTime: view.getInt32(q + 4) });
      }
      q += stride;
    }
    return entries;
  }

  function trackPictureEnd(view, trak, movieTimescale) {
    var handler = "";
    var timing = null;
    var edits = null;
    var sampleSum = 0;
    walk(view, trak.start + trak.header, trak.start + trak.size, function (box) {
      if (box.type === "hdlr" && !handler) handler = readHandler(view, box);
      else if (box.type === "mdhd" && !timing) timing = readTimescaleDuration(view, box);
      else if (box.type === "elst" && !edits) edits = readElst(view, box);
      else if (box.type === "stts" && !sampleSum) sampleSum = readSttsSum(view, box);
    }, 0);
    if (handler !== "vide" || !timing || !timing.timescale) return null;

    var sampleEnd = 0;
    if (sampleSum > 0) sampleEnd = sampleSum / timing.timescale;
    else if (timing.duration > 0) sampleEnd = timing.duration / timing.timescale;

    var leadingBlank = 0;
    var editEnd = null;
    if (edits && edits.length && movieTimescale) {
      var seenMedia = false;
      var cursor = 0;
      for (var i = 0; i < edits.length; i++) {
        var seg = edits[i].segment / movieTimescale;
        if (!(seg >= 0)) continue;
        if (edits[i].mediaTime < 0) {
          if (!seenMedia) leadingBlank += seg;
          cursor += seg;
        } else {
          seenMedia = true;
          cursor += seg;
          editEnd = cursor;
        }
      }
    }

    var end = editEnd != null ? editEnd : sampleEnd;
    if (!(end > 0)) return null;
    // A padded edit list (or movie header) must not extend the picture past
    // the last real sample. Leading blank edits still shift that end later.
    if (sampleEnd > 0 && end > sampleEnd + leadingBlank + 0.05) {
      end = sampleEnd + leadingBlank;
    }
    return end;
  }

  /**
   * Seconds of picture in an MP4/MOV, measured on the video track.
   * Movie duration often follows a longer audio track; recording until that
   * duration holds the last frame while audio continues.
   * `input` is an ArrayBuffer or Uint8Array of the whole file or of the moov.
   * Returns null when the file has no readable video track.
   */
  function videoPictureEnd(input) {
    try {
      var bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
      var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      var moov = null;
      forEachBox(view, 0, view.byteLength, function (box) {
        if (!moov && box.type === "moov") moov = box;
      });
      if (!moov) return null;
      var movieTimescale = 0;
      forEachBox(view, moov.start + moov.header, moov.start + moov.size, function (box) {
        if (box.type === "mvhd" && !movieTimescale) {
          var mv = readTimescaleDuration(view, box);
          if (mv) movieTimescale = mv.timescale;
        }
      });
      var best = null;
      forEachBox(view, moov.start + moov.header, moov.start + moov.size, function (box) {
        if (box.type !== "trak") return;
        var end = trackPictureEnd(view, box, movieTimescale);
        if (end && (best == null || end > best)) best = end;
      });
      return best;
    } catch (err) {
      return null;
    }
  }

  return {
    STRENGTH: STRENGTH,
    MAX_CONTENT_EDGE: MAX_CONTENT_EDGE,
    computeLayout: computeLayout,
    contentRects: contentRects,
    drawSBS: drawSBS,
    videoPictureEnd: videoPictureEnd,
  };
});
