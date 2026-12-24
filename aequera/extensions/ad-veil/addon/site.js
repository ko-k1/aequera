/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

"use strict";

// Ad Veil's sites: which site a URL belongs to, and when two are the same.
// Shared by the model (model.js: background, pages, parent API, node:test) and
// the content script, which runs in every frame and does not load the model:
// keep this file small. No browser APIs.

var VeilSite = (() => {
  function parse(url) {
    try {
      const parsed = new URL(url);
      return parsed.protocol == "http:" || parsed.protocol == "https:" ? parsed : null;
    } catch {
      return null;
    }
  }

  // The site a page belongs to, as the user names it: its host without a
  // leading "www.". Null for anything that is not an http(s) page.
  function siteOf(url) {
    const parsed = parse(url);
    if (!parsed || !parsed.hostname) {
      return null;
    }
    return parsed.hostname.replace(/^www\./, "");
  }

  function hostOf(url) {
    return parse(url)?.hostname || null;
  }

  // A site's key for "same site": the registrable domain, as an
  // approximation of the public suffix list. Its last two host labels, three
  // when the last two look like a country's second level (example.co.uk), or
  // one more when the host is a tenant of a shared platform
  // (evil.github.io and victim.github.io are different sites, not one).
  //
  // HOSTING_SUFFIXES: platforms where each `<name>.<suffix>` belongs to a
  // different owner, so the name label is part of the key. Only unrelated-
  // tenant platforms belong here (medium.com is one site and must not be);
  // kept small on purpose, and overviewed by the country-code rule below.
  const HOSTING_SUFFIXES = [
    "blogspot.com", "wordpress.com", "tumblr.com", "weebly.com", "wixsite.com",
    "github.io", "gitlab.io", "netlify.app", "vercel.app", "pages.dev",
    "web.app", "firebaseapp.com", "onrender.com", "fly.dev", "glitch.me",
    "surge.sh", "herokuapp.com", "azurewebsites.net", "cloudfront.net",
    "s3.amazonaws.com", "workers.dev", "ondigitalocean.app",
  ];

  function siteKey(url) {
    const host = hostOf(url);
    if (!host) {
      return null;
    }
    if (/^[\d.]+$/.test(host) || host.includes(":")) {
      return host;
    }
    const labels = host.split(".");
    for (const suffix of HOSTING_SUFFIXES) {
      if (host == suffix || host.endsWith(`.${suffix}`)) {
        return labels.slice(-(suffix.split(".").length + 1)).join(".");
      }
    }
    const n = labels.length >= 3 && labels.at(-1).length == 2 && labels.at(-2).length <= 3 ? 3 : 2;
    return labels.slice(-n).join(".");
  }

  const sameSite = (a, b) => !!siteKey(a) && siteKey(a) == siteKey(b);

  // How recent the click behind a new window must be to count (ms).
  const CLICK_WINDOW_MS = 1000;

  return { parse, siteOf, hostOf, siteKey, sameSite, CLICK_WINDOW_MS };
})();

if (typeof module == "object" && module.exports) {
  module.exports = VeilSite;
}
