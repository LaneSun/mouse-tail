import St from "gi://St";
import Clutter from "gi://Clutter";
import GLib from "gi://GLib";
import Shell from "gi://Shell";
import GObject from "gi://GObject";

import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";

import {
  readStyleState,
  effectiveFor,
  ensureStyleMigrated,
  parseRainbowStops,
  timeColorAt,
} from "./styleEngine.js";

import { drawTrail, calculatePointColors } from "./trailRender.js";

// Paints the actor with an invert blend instead of normal alpha blending:
//   out = src * (1 - dst) + dst * (1 - src)
// With a white trail of (premultiplied) coverage a this gives
//   out = a * (1 - dst) + (1 - a) * dst,
// i.e. the background is inverted under the trail and the fade still
// works. Cairo cannot do this itself, since its surface never sees what
// lies behind the actor.
const INVERT_BLEND =
  "RGB = ADD(SRC_COLOR * (1 - DST_COLOR[RGB]), DST_COLOR * (1 - SRC_COLOR[RGB])) " +
  "A = ADD(SRC_COLOR, DST_COLOR * (1 - SRC_COLOR[A]))";

// Quantize the offscreen effect container in invert mode to 128px steps
// with shrink hysteresis while keeping the inner St.DrawingArea tightly
// cropped. Moving a fixed-size actor preserves Clutter.OffscreenEffect's
// FBO, texture, and pipeline instead of reallocating them on every tick.
const INVERT_FBO_STEP = 128;
const INVERT_FBO_SHRINK_HOLD_MS = 600;
const INVERT_FBO_FAST_SHRINK_MS = 200;
const INVERT_FBO_FAST_SHRINK_RATIO = 3;
const INVERT_FBO_IDLE_RESET_MS = 2000;

const InvertBlendEffect = GObject.registerClass(
  class MouseTailInvertBlendEffect extends Clutter.OffscreenEffect {
    vfunc_set_actor(actor) {
      if (!actor) this._blendedPipeline = null;
      super.vfunc_set_actor(actor);
    }

    // create_pipeline is not overridable from GJS, so patch the blend
    // mode of the effect's own pipeline right before it paints
    vfunc_paint_target(node, paintContext) {
      const pipeline = this.get_pipeline();
      if (pipeline && pipeline !== this._blendedPipeline && !this._blendFailed) {
        try {
          pipeline.set_blend(INVERT_BLEND);
          this._blendedPipeline = pipeline;
        } catch (e) {
          // Fall back to normal blending (a plain white trail)
          this._blendFailed = true;
          console.warn(`mouse-tail: invert blend unavailable: ${e.message}`);
        }
      }
      super.vfunc_paint_target(node, paintContext);
    }
  },
);

export default class MouseTrailExtension extends Extension {
  enable() {
    this._settings = this.getSettings();
    ensureStyleMigrated(this._settings);
    this._style = readStyleState(this._settings);

    this._points = [];
    // Canvas origin (top-left corner of the trail bounding box)
    this._originX = 0;
    this._originY = 0;

    this._cont = new Clutter.Actor({ reactive: false });

    // Wrapper carrying InvertBlendEffect in invert mode; clip_to_allocation
    // fixes its paint volume to its quantized allocation while keeping
    // _drawingLayer tightly cropped at (0, 0).
    this._effectBox = new Clutter.Actor({
      reactive: false,
      visible: false,
      clip_to_allocation: true,
    });
    this._fboW = 0;
    this._fboH = 0;
    this._fboShrinkSince = null;
    this._lastTrailVisibleAt = 0;

    this._drawingLayer = new St.DrawingArea({ reactive: false });

    Shell.util_set_hidden_from_pick(this._cont, true);
    Shell.util_set_hidden_from_pick(this._effectBox, true);
    Shell.util_set_hidden_from_pick(this._drawingLayer, true);

    this._effectBox.add_child(this._drawingLayer);
    this._cont.add_child(this._effectBox);
    global.stage.add_child(this._cont);

    this._repaintId = this._drawingLayer.connect("repaint", (area) => {
      const cr = area.get_context();
      this._onRepaint(cr);
      cr.$dispose();
    });

    this._updateMonitorCoverage();

    this._monitorsChangedId = Main.layoutManager.connect(
      "monitors-changed",
      () => {
        this._updateMonitorCoverage();
      },
    );

    this._overviewShowingId = Main.overview.connect("showing", () => {
      global.stage.set_child_above_sibling(this._cont, null);
    });

    // -- Style-state watching: recompute whenever the system color scheme
    // or either style key changes --
    // St.Settings singleton: newer shells expose static get(), older ones
    // only get_default()
    this._stSettings = St.Settings.get
      ? St.Settings.get()
      : St.Settings.get_default();
    this._colorSchemeId = this._stSettings.connect(
      "notify::color-scheme",
      () => this._recompute(),
    );

    this._styleKeysIds = [
      "style-defaults",
      "style-dark-overrides",
    ].map((key) =>
      this._settings.connect(`changed::${key}`, () => {
        this._style = readStyleState(this._settings);
        this._recompute();
      }),
    );

    this._recompute();

    // Fullscreen windows are normally scanned out directly (unredirected),
    // which bypasses the stage, so the trail is invisible over them.
    // Optionally inhibit that while the trail is drawn.
    this._unredirectInhibited = false;
    this._showOverFullscreen = this._settings.get_boolean(
      "show-over-fullscreen",
    );
    this._showOverFullscreenId = this._settings.connect(
      "changed::show-over-fullscreen",
      () => {
        this._showOverFullscreen = this._settings.get_boolean(
          "show-over-fullscreen",
        );
        // Enabling takes effect on the next tick that draws the trail
        if (!this._showOverFullscreen) this._setUnredirectInhibited(false);
      },
    );

    // Pointer tracking goes through Meta.CursorTracker (available since
    // GNOME 47 with this exact API). GNOME Shell 51 removed the
    // ui/pointerWatcher.js helper module that used to wrap this.
    // The 'position-invalidated' signal only sets a dirty flag; sampling
    // happens once per _tick() so the number of trail points stays the
    // same as with the old 20 ms pointer watcher, and no work is done
    // while the pointer is idle (the signal is not emitted then).
    this._cursorTracker = global.backend.get_cursor_tracker();
    this._pointerDirty = true;
    this._lastPointerX = null;
    this._lastPointerY = null;
    this._pointerPositionId = this._cursorTracker.connect(
      "position-invalidated",
      () => {
        this._pointerDirty = true;
      },
    );

    this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 20, () => {
      this._tick();
      return GLib.SOURCE_CONTINUE;
    });
  }

  _updateMonitorCoverage() {
    if (this._effectBox) this._effectBox.visible = false;
    this._fboW = 0;
    this._fboH = 0;
    this._fboShrinkSince = null;
    const monitors = Main.layoutManager.monitors;
    if (monitors.length === 0) {
      this._monitorOffsetX = 0;
      this._monitorOffsetY = 0;
      this._cont.set_position(0, 0);
      this._cont.set_size(global.stage.width, global.stage.height);
      return;
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const monitor of monitors) {
      minX = Math.min(minX, monitor.x);
      minY = Math.min(minY, monitor.y);
      maxX = Math.max(maxX, monitor.x + monitor.width);
      maxY = Math.max(maxY, monitor.y + monitor.height);
    }

    this._monitorOffsetX = minX;
    this._monitorOffsetY = minY;
    this._cont.set_position(minX, minY);
    this._cont.set_size(maxX - minX, maxY - minY);
    this._points = [];
  }

  // System color-scheme check. DEFAULT/PREFER_LIGHT count as light
  // (matching libadwaita); the legacy LIGHT/DARK enum values are also
  // covered; GNOME 50 removed them (undefined, so the comparisons are
  // just always false).
  _isDarkSystem() {
    const scheme = this._stSettings.color_scheme;
    return !(
      scheme === St.SystemColorScheme.DEFAULT ||
      scheme === St.SystemColorScheme.PREFER_LIGHT ||
      scheme === St.SystemColorScheme.LIGHT
    );
  }

  // Recompute style: default patch + (in dark style) override patch,
  // applied to to the render fields
  _recompute() {
    const effective = effectiveFor(this._style, this._isDarkSystem());

    this._fadeLength = effective["fade-duration"];
    this._lineWidth = effective["line-width"];
    this._colorArray = effective["color"];
    this._alpha = effective["alpha"];
    this._colorMode = effective["color-mode"];
    this._parseRainbowConfig(effective);
    this._updateInvertEffect();

    this._drawingLayer?.queue_repaint();
  }

  _updateInvertEffect() {
    const box = this._effectBox;
    if (!box) return;
    const want = this._colorMode === "invert";
    const effect = box.get_effect("mouse-tail-invert");
    if (want && !effect) {
      box.add_effect_with_name("mouse-tail-invert", new InvertBlendEffect());
      this._fboW = 0;
      this._fboH = 0;
      this._fboShrinkSince = null;
    } else if (!want && effect) {
      box.remove_effect(effect);
      this._fboW = 0;
      this._fboH = 0;
      this._fboShrinkSince = null;
      if (this._drawingLayer && box.visible) {
        box.set_size(this._drawingLayer.width, this._drawingLayer.height);
      }
    }
  }

  _computeInvertBoxSize(w, h, now) {
    const step = INVERT_FBO_STEP;
    const qw = Math.max(step, Math.ceil(w / step) * step);
    const qh = Math.max(step, Math.ceil(h / step) * step);
    let curW = this._fboW;
    let curH = this._fboH;

    if (curW === 0 || curH === 0 || qw > curW || qh > curH) {
      curW = curW === 0 ? qw : Math.max(curW, qw);
      curH = curH === 0 ? qh : Math.max(curH, qh);
      this._fboW = curW;
      this._fboH = curH;
      this._fboShrinkSince = null;
      return [curW, curH];
    }

    if (qw < curW || qh < curH) {
      if (this._fboShrinkSince === null) {
        this._fboShrinkSince = now;
      } else {
        const elapsed = now - this._fboShrinkSince;
        const oversize = curW * curH > INVERT_FBO_FAST_SHRINK_RATIO * qw * qh;
        if (
          elapsed >= INVERT_FBO_SHRINK_HOLD_MS ||
          (oversize && elapsed >= INVERT_FBO_FAST_SHRINK_MS)
        ) {
          this._fboW = qw;
          this._fboH = qh;
          this._fboShrinkSince = null;
          return [qw, qh];
        }
      }
    } else {
      this._fboShrinkSince = null;
    }

    return [curW, curH];
  }

  _tick() {
    const layer = this._drawingLayer;
    const box = this._effectBox;
    if (!layer || !box) return;

    if (this._pointerDirty && this._cursorTracker) {
      this._pointerDirty = false;
      const [coords] = this._cursorTracker.get_pointer();
      const { x, y } = coords;
      // Skip stationary positions, like the old pointer watcher did
      if (x !== this._lastPointerX || y !== this._lastPointerY) {
        this._lastPointerX = x;
        this._lastPointerY = y;
        this._onCapturedEvent(x, y);
      }
    }

    const now = Date.now();
    const pts = (this._points = this._points.filter(
      (p) => now - p[2] < this._fadeLength,
    ));

    if (pts.length < 3) {
      box.visible = false;
      this._setUnredirectInhibited(false);
      if (
        this._colorMode === "invert" &&
        (this._fboW > INVERT_FBO_STEP || this._fboH > INVERT_FBO_STEP) &&
        this._lastTrailVisibleAt > 0 &&
        now - this._lastTrailVisibleAt >= INVERT_FBO_IDLE_RESET_MS
      ) {
        // Release oversized FBO after being idle so VRAM does not stay pinned
        this._fboW = 0;
        this._fboH = 0;
        this._fboShrinkSince = null;
        const eff = box.get_effect("mouse-tail-invert");
        if (eff) {
          eff.set_enabled(false);
          eff.set_enabled(true);
        }
      }
      return;
    }

    let xMin = Infinity;
    let xMax = -Infinity;
    let yMin = Infinity;
    let yMax = -Infinity;
    let maxSq = 0;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (p[0] < xMin) xMin = p[0];
      if (p[0] > xMax) xMax = p[0];
      if (p[1] < yMin) yMin = p[1];
      if (p[1] > yMax) yMax = p[1];
      for (let k = 1; k <= 2 && i + k < pts.length; k++) {
        const dx = pts[i + k][0] - p[0];
        const dy = pts[i + k][1] - p[1];
        const sq = dx * dx + dy * dy;
        if (sq > maxSq) maxSq = sq;
      }
    }

    const pad = this._lineWidth * 2 + Math.ceil(Math.sqrt(maxSq) * 0.167) + 1;
    const ox = Math.floor(xMin - pad);
    const oy = Math.floor(yMin - pad);
    const w = Math.ceil(xMax + pad) - ox;
    const h = Math.ceil(yMax + pad) - oy;
    this._originX = ox;
    this._originY = oy;

    this._lastTrailVisibleAt = now;
    const [boxW, boxH] =
      this._colorMode === "invert"
        ? this._computeInvertBoxSize(w, h, now)
        : [w, h];

    const boxResized = boxW !== box.width || boxH !== box.height;
    const layerResized = w !== layer.width || h !== layer.height;
    box.set_position(ox, oy);
    if (boxResized) box.set_size(boxW, boxH);
    if (layerResized) layer.set_size(w, h);
    box.visible = true;
    this._setUnredirectInhibited(this._showOverFullscreen);
    if (!layerResized) layer.queue_repaint();
  }

  // disable_unredirect()/enable_unredirect() are reference counted, so
  // track our own state to keep the calls balanced
  _setUnredirectInhibited(inhibit) {
    const next = Boolean(inhibit);
    if (next === Boolean(this._unredirectInhibited)) return;
    const compositor = global.compositor;
    if (!compositor) return;
    if (next) compositor.disable_unredirect();
    else compositor.enable_unredirect();
    this._unredirectInhibited = next;
  }

  disable() {
    if (this._showOverFullscreenId) {
      this._settings?.disconnect(this._showOverFullscreenId);
      this._showOverFullscreenId = null;
    }
    this._setUnredirectInhibited(false);
    this._showOverFullscreen = false;

    if (this._colorSchemeId) {
      this._stSettings.disconnect(this._colorSchemeId);
      this._colorSchemeId = null;
    }
    this._stSettings = null;

    for (const id of this._styleKeysIds ?? []) {
      this._settings?.disconnect(id);
    }
    this._styleKeysIds = null;

    if (this._timeoutId) {
      GLib.Source.remove(this._timeoutId);
      this._timeoutId = null;
    }

    if (this._pointerPositionId) {
      this._cursorTracker?.disconnect(this._pointerPositionId);
      this._pointerPositionId = null;
    }
    this._cursorTracker = null;
    this._pointerDirty = false;

    if (this._overviewShowingId) {
      Main.overview.disconnect(this._overviewShowingId);
      this._overviewShowingId = null;
    }

    if (this._monitorsChangedId) {
      Main.layoutManager.disconnect(this._monitorsChangedId);
      this._monitorsChangedId = null;
    }

    if (this._repaintId) {
      this._drawingLayer?.disconnect(this._repaintId);
      this._repaintId = null;
    }

    if (this._drawingLayer) {
      const eff = this._effectBox?.get_effect("mouse-tail-invert");
      if (eff) this._effectBox.remove_effect(eff);
      global.stage.remove_child(this._cont);
      this._drawingLayer.destroy();
      this._effectBox?.destroy();
      this._cont?.destroy();
      this._drawingLayer = null;
      this._effectBox = null;
      this._cont = null;
    }
    this._fboW = 0;
    this._fboH = 0;
    this._fboShrinkSince = null;
    this._lastTrailVisibleAt = 0;

    this._points = [];
    this._style = null;

    this._settings = null;
  }

  _parseRainbowConfig(effective) {
    const mode = this._colorMode;
    this._rainbow = parseRainbowStops(
      mode,
      effective[`rainbow-${mode.replace("rainbow-", "")}-config`],
    );
  }

  _onCapturedEvent(x, y) {
    function noise_cancel(points, width) {
      if (points.length <= 2) return points;
      const next = points.at(-1);
      const cur = points.at(-2);
      const prev = points.at(-3);
      if ((next[0] - prev[0]) ** 2 + (next[1] - prev[1]) ** 2 < width ** 2) {
        points.splice(-2, 1);
      } else {
        cur[0] = Math.round((next[0] + prev[0] + cur[0]) / 3);
        cur[1] = Math.round((next[1] + prev[1] + cur[1]) / 3);
        cur[2] = Math.round((next[2] + prev[2] + cur[2]) / 3);
      }
    }

    const offsetX = this._monitorOffsetX ?? 0;
    const offsetY = this._monitorOffsetY ?? 0;

    if (this._colorMode === "rainbow-time") {
      const [r, g, b] = timeColorAt(this._rainbow, Date.now());
      this._points.push([x - offsetX, y - offsetY, Date.now(), r, g, b]);
    } else {
      this._points.push([x - offsetX, y - offsetY, Date.now()]);
    }

    noise_cancel(this._points, this._lineWidth);
  }

  _onRepaint(cr) {
    if (!this._drawingLayer) return;

    const pts = this._points;
    if (pts.length < 3) return;

    const colorMode = this._colorMode;
    let pointColors = null;
    if (colorMode === "rainbow-fixed" || colorMode === "rainbow-ratio") {
      pointColors = calculatePointColors(pts, colorMode, this._rainbow);
    }

    cr.translate(-this._originX, -this._originY);
    drawTrail(cr, pts, {
      size: this._lineWidth,
      fadeLength: this._fadeLength,
      colorMode,
      color: this._colorArray,
      alpha: this._alpha,
      now: Date.now(),
      pointColors,
    });
  }
}
