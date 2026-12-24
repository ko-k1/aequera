/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

"use strict";

// AequeraHover: what holds a hover-opened chrome surface (the tab rail, the
// bookmarks drawer) open: the pointer on it (track), focus (focusHolds), and
// the popups opened from it (openPopups), with the delays they share. Loaded
// into each browser window by aequera-main.js, before the surfaces that use
// it.
//
// Hover starts on mouseover and ends on a mouseout whose destination is
// outside the element (not the slower mouseenter/leave, which Gecko flags in
// chrome). The owner decides open or closed; the tracker asks it to re-decide
// after aequera.hover.openDelayMs when hover starts and closeDelayMs when it
// ends.
//
// While the surface is exposed (open over the page, so it can come to lie
// under a resting pointer: opened by the address bar, a window retile) and
// not hovered, Gecko sends that resting pointer a mouseover (a synthesized
// move after layout). That is not hover, or it would hold the surface open
// after the address bar blurs. So in that state only the pointer acting is
// hover: moving (synthesized moves never reach the DOM as mousemove; a
// motion event without motion does not count), pressing, or scrolling. The
// listeners for those exist only in that state, so ordinary pointer moves
// run no handler.
//
// A surface may hold a part that is not on it (`ignore`: the floating
// notification cards in the top bar's subtree, notifications/): the pointer
// there is off the surface, as if it had left it.
var AequeraHover = (() => {
  const OPEN_DELAY_PREF = "aequera.hover.openDelayMs";
  const CLOSE_DELAY_PREF = "aequera.hover.closeDelayMs";
  /** What the pointer does, as opposed to what moves under it. */
  const POINTER_ACTS = ["mousemove", "mousedown", "wheel"];

  const openDelay = () => Services.prefs.getIntPref(OPEN_DELAY_PREF, 40);
  const closeDelay = () => Services.prefs.getIntPref(CLOSE_DELAY_PREF, 150);

  /** The popups opened from a surface that are still showing. */
  class OpenPopups {
    constructor() {
      this.popups = new Set();
    }

    add(popup) {
      this.popups.add(popup);
    }

    /** Whether `popup` was one of them. */
    delete(popup) {
      return this.popups.delete(popup);
    }

    clear() {
      this.popups.clear();
    }

    /** Whether any still shows. A popup removed from the document while open
     * fires no popuphidden, so those are forgotten here. */
    any() {
      for (const popup of this.popups) {
        if (!popup.isConnected || popup.state == "closed") {
          this.popups.delete(popup);
        }
      }
      return this.popups.size > 0;
    }
  }

  class HoverTracker {
    /**
     * @param {Element} element the surface (its subtree counts as on it)
     * @param {(delay: number) => void} settle re-decide after `delay` ms
     * @param {{ignore?: Element | null}} [options] a part of the subtree that
     *   does not count as on the surface
     */
    constructor(element, settle, { ignore = null } = {}) {
      this.element = element;
      this.settle = settle;
      this.ignore = ignore;
      this.hovered = false;
      this.exposed = false;
      this.awaitingPointer = false;
      element.addEventListener("mouseover", this);
      element.addEventListener("mouseout", this);
    }

    /** The pointer is on the surface (also from a drag, which sends no
     * mouseover): re-decide after the open delay if that is new. */
    enter() {
      if (!this.hovered) {
        this.hovered = true;
        this.sync();
        this.settle(openDelay());
      }
    }

    /** The pointer left the surface: re-decide after the close delay. */
    leave() {
      this.hovered = false;
      this.sync();
      this.settle(closeDelay());
    }

    /** Hover read from coordinates (drag events carry no mouseout). */
    set(inside) {
      if (inside) {
        this.hovered = false;
        this.enter();
      } else {
        this.leave();
      }
    }

    /** Forget hover without re-deciding (the surface was turned off). */
    reset() {
      this.hovered = false;
      this.sync();
    }

    /** Whether the open surface can come to lie under a resting pointer. */
    setExposed(exposed) {
      this.exposed = exposed;
      this.sync();
    }

    sync() {
      const on = this.exposed && !this.hovered;
      if (on === this.awaitingPointer) {
        return;
      }
      this.awaitingPointer = on;
      for (const type of POINTER_ACTS) {
        if (on) {
          this.element.addEventListener(type, this, { passive: true });
        } else {
          this.element.removeEventListener(type, this, { passive: true });
        }
      }
    }

    handleEvent(event) {
      // Over the ignored part the pointer is off the surface: moving onto
      // it from the surface leaves, and nothing it does there enters.
      if (this.ignore?.contains(event.target)) {
        if (event.type == "mouseover" && this.hovered) {
          this.leave();
        }
        return;
      }
      switch (event.type) {
        case "mouseover":
          if (!this.awaitingPointer) {
            this.enter();
          }
          break;
        case "mouseout":
          if (!this.element.contains(event.relatedTarget)) {
            this.leave();
          }
          break;
        // Only while awaiting the pointer (sync).
        case "mousemove":
          if (event.movementX || event.movementY) {
            this.enter();
          }
          break;
        case "mousedown":
        case "wheel":
          this.enter();
          break;
      }
    }
  }

  return {
    /** Track hover on `element`; `settle(delay)` re-decides its surface.
     * `options.ignore`: a part of its subtree that is off the surface. */
    track(element, settle, options) {
      return new HoverTracker(element, settle, options);
    },

    openPopups() {
      return new OpenPopups();
    },

    /**
     * Whether focus holds a surface open: the address bar's (unless
     * `addressBar` is false), or keyboard focus (:focus-visible) in `element`
     * and outside `ignore`; a mouse-clicked button never does. Only in the
     * active window: a background window keeps its focused element but shows
     * no caret or focus ring. Lowering a window clears the active window and
     * then blurs, so focusout re-decides; raising focuses again (focusin).
     */
    focusHolds(element, { addressBar = true, ignore = null } = {}) {
      if (Services.focus.activeWindow !== window) {
        return false;
      }
      if (addressBar && gURLBar.focused) {
        return true;
      }
      const el = document.activeElement;
      return !!el && element.contains(el) && !ignore?.contains(el) && el.matches(":focus-visible");
    },

    /** Delays before a surface opens and closes (ms). */
    get openDelay() {
      return openDelay();
    },
    get closeDelay() {
      return closeDelay();
    },
  };
})();
