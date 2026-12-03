// app.js
//
// WinceOK web test version: the screens. This file only draws. Every decision
// (which screen is next, the level, which places to list, which lines a result
// shows) is made in engine.js, which the tests check against the Python
// reference engine.
//
// Wording: every sentence a person reads comes from the protocol file or the
// UI copy file, loaded below. The few strings the web version needs that are
// in neither file are in WEB_ONLY, right here, and listed in NOTES.md.
//
// Privacy: nothing is stored and nothing is sent. The page asks only its own
// folder for its own data files. It never asks for the phone's location.

(function () {
  "use strict";                                              // Catch common mistakes.

  var Engine = window.WinceOKEngine;                         // Everything from engine.js.

  // ---- The only strings written for the web version (see NOTES.md) -------------
  var WEB_ONLY = {
    startSelfSub: "A few questions",                         // Replaces "A few questions and a photo": the web has no photo step.
    startNote: "Web test version. The photo step is only in the iPhone app.",
    privacyLabel: "Privacy",                                 // Link to privacy/ beside this page.
    supportLabel: "Support",                                 // Link to support/ beside this page.
    demoPhotoNote: "Shown here without the photo. The photo step is only in the iPhone app.",
    loadError: "This page could not load. Check your connection and reload."
  };

  // ---- Web-only settings ------------------------------------------------------------
  var TAP_GUARD_MS = 250;          // A tap this soon after a new screen appears is ignored, so a
                                   // fast double tap cannot answer the next question by accident.
                                   // The iPhone app has no such guard. Set to 0 to turn it off.

  // ---- Data files, loaded once from this page's own folder ------------------------------
  var FILES = {
    protocol: "data/hurtok_protocol_v0.6.json",              // Clinical content and wording.
    copy: "data/hurtok_ui_copy.json",                        // Button labels and headings.
    table: "data/hurtok_sites_okc_v0.3.json",                // The city's sites.
    zips: "data/zips.json"                                   // ZIP code middles, for a caregiver's ZIP.
  };
  var CASES_FILE = "data/hurtok_cases_v0.6.json";            // Loaded only with ?demo=1.

  var data = {};                                             // The loaded files, by name.
  var demoCases = null;                                      // The demo cases, or null without ?demo=1.
  var flow = null;                                           // The session. In memory only.
  var sortPoints = {};                                       // Rough points for sites with no coordinates.
  var root = document.getElementById("app");                 // Where every screen is drawn.

  // What the screen on show remembers. Cleared when the screen changes. Never saved.
  var ui = {
    showingDemos: false,                                     // True while the demo list is open.
    coverageGroup: null,                                     // "va", "tribal", or null. Result screen only.
    resultNow: null,                                         // The moment the result was first shown.
    resultOrigin: null,                                      // Where distance starts for this result.
    moreOpen: false,                                         // Is "More places" open?
    whyOpen: false,                                          // Is "Why this result" open?
    checked: [],                                             // Ticked boxes on the modifier screen.
    shownAt: 0                                               // When the screen appeared, for the tap guard.
  };

  // ==========================================================================
  // Small drawing helpers
  // ==========================================================================

  /**
   * Makes one HTML element. props may hold: class, text, attrs (a map),
   * on (event name -> function). children are elements, strings, or null.
   * Text is always set as text, never as HTML.
   */
  function el(tag, props, children) {
    var node = document.createElement(tag);
    props = props || {};
    if (props["class"]) { node.className = props["class"]; }
    if (props.text !== undefined && props.text !== null) { node.textContent = props.text; }
    var name;
    if (props.attrs) {
      for (name in props.attrs) {
        if (props.attrs[name] !== null && props.attrs[name] !== undefined) {
          node.setAttribute(name, props.attrs[name]);
        }
      }
    }
    if (props.on) {
      for (name in props.on) { node.addEventListener(name, props.on[name]); }
    }
    (children || []).forEach(function (child) {
      if (child === null || child === undefined) { return; } // Skip what is not shown.
      node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    });
    return node;
  }

  /** Makes one SVG element with the given attributes and children. */
  function svg(tag, attrs, children) {
    var node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (var name in attrs) { node.setAttribute(name, attrs[name]); }
    (children || []).forEach(function (child) {
      node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    });
    return node;
  }

  /** Wraps a tap handler so a tap right after a screen change does nothing. */
  function guarded(action) {
    return function (event) {
      if (Date.now() - ui.shownAt < TAP_GUARD_MS) {          // Too soon: likely a double tap.
        event.preventDefault();
        return;
      }
      action(event);
    };
  }

  /**
   * The logo: the OK mark (shield with bandage and feathers as the O, then a
   * white K). The shapes are copied from Docs/Design/HurtOK_icon.svg, without
   * its blue square, as the Visual Spec says.
   */
  function logo() {
    var line = function (x1, y1, x2, y2) {
      return svg("line", { x1: x1, y1: y1, x2: x2, y2: y2 });
    };
    return svg("svg", { "class": "logo", viewBox: "100 240 840 650", role: "img",
                        "aria-label": data.protocol.productName }, [
      // Feather fringe: seven feathers, drawn as white strokes.
      svg("g", { stroke: "#FFFFFF", "stroke-width": "24", "stroke-linecap": "round", fill: "none" }, [
        line(150, 640, 128, 760), line(210, 690, 196, 815), line(275, 725, 268, 855), line(340, 740, 340, 870),
        line(405, 725, 412, 855), line(470, 690, 484, 815), line(530, 640, 552, 760)
      ]),
      // Feather shafts: a thin brown line down the middle of each feather.
      svg("g", { stroke: "#8B5A2B", "stroke-width": "5", "stroke-linecap": "round" }, [
        line(150, 650, 130, 750), line(210, 700, 197, 805), line(275, 735, 269, 845), line(340, 750, 340, 860),
        line(405, 735, 411, 845), line(470, 700, 483, 805), line(530, 650, 550, 750)
      ]),
      // The shield.
      svg("circle", { cx: 340, cy: 512, r: 240, fill: "#E8D4A8", stroke: "#8B5A2B", "stroke-width": "34" }),
      // The bandage.
      svg("g", { transform: "rotate(-30 340 512)" }, [
        svg("rect", { x: 170, y: 462, width: 340, height: 100, rx: 50, fill: "#F4C7A1",
                      stroke: "#8B5A2B", "stroke-width": "10" }),
        svg("rect", { x: 290, y: 486, width: 100, height: 52, rx: 14, fill: "#E9A878" })
      ]),
      // The K.
      svg("text", { x: 580, y: 705, "font-family": "Helvetica Neue, Arial, sans-serif", "font-weight": "800",
                    "font-size": "520", fill: "#FFFFFF" }, ["K"])
    ]);
  }

  // ==========================================================================
  // Screen frame
  // ==========================================================================

  /** The Back control, or null when there is nothing to go back to. */
  function backButton() {
    if (!flow.canGoBack()) { return null; }
    return el("button", { "class": "back", attrs: { type: "button", id: "backButton" },
                          on: { click: guarded(function () { flow.goBack(); show(); }) } },
              [el("span", { "class": "chevron", text: "‹", attrs: { "aria-hidden": "true" } }),
               data.copy.back]);
  }

  /**
   * Draws one screen: band, rim rule, content, and an optional bottom bar.
   * options: bandClass, band (children), content (children), bottom
   * (children or null), bottomHalf (true: the bar starts at mid-screen),
   * top (an element above the band), contentClass.
   */
  function frame(options) {
    var parts = [];
    if (options.top) { parts.push(options.top); }
    parts.push(el("header", { "class": "band " + (options.bandClass || "") }, options.band || []));
    parts.push(el("div", { "class": "rim", attrs: { "aria-hidden": "true" } }));
    parts.push(el("main", { "class": "content " + (options.contentClass || "") }, options.content || []));
    if (options.bottom) {
      parts.push(el("div", { "class": "bottom" + (options.bottomHalf ? " bottom-half" : "") }, options.bottom));
    }
    return el("div", { "class": "screen " + (options.screenClass || "") }, parts);
  }

  /** Puts a screen on the page. A new screen starts at the top. */
  function mount(screen, keepScroll) {
    var scrollY = window.scrollY;                            // Where the reader is now.
    root.textContent = "";                                   // Clear the old screen.
    root.appendChild(screen);
    if (keepScroll) {                                        // A change inside the same screen.
      window.scrollTo(0, scrollY);
      return;
    }
    ui.shownAt = Date.now();                                 // Start the tap guard.
    window.scrollTo(0, 0);                                   // Each screen starts at the top.
    var heading = root.querySelector("h1");                  // Screen readers start at the heading.
    if (heading) {
      heading.setAttribute("tabindex", "-1");
      heading.focus({ preventScroll: true });
    }
    setThemeColor(root.querySelector(".prototype-band") || root.querySelector(".band"));
  }

  /** Colors the browser's top bar like the band at the top of the screen. */
  function setThemeColor(topElement) {
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta && topElement) {
      meta.setAttribute("content", window.getComputedStyle(topElement).backgroundColor);
    }
  }

  // ==========================================================================
  // The screens
  // ==========================================================================

  /** A large choice card: a bold title and an optional line under it. */
  function choiceCard(title, sub, accentClass, id, action, bigTitle, note) {
    return el("button", { "class": "card" + (accentClass ? " accent " + accentClass : ""),
                          attrs: { type: "button", id: id }, on: { click: guarded(action) } },
              [el("span", { "class": "choice-title" + (bigTitle ? " big" : ""), text: title }),
               sub ? el("span", { "class": "choice-sub", text: sub }) : null,
               note ? el("span", { "class": "demo-note", text: note }) : null]);
  }

  /** Start: logo, name, tagline, three cards, footer. */
  function startScreen() {
    var copy = data.copy;
    var content = [
      choiceCard(copy.startEmergency, copy.startEmergencySub, "accent-emergency", "startEmergency",
                 function () { flow.chooseEmergency(); show(); }, true),
      choiceCard(copy.startSelf, WEB_ONLY.startSelfSub, "accent-self", "startSelf",
                 function () { flow.chooseWho("self"); show(); }, true),
      choiceCard(copy.startOther, copy.startOtherSub, "accent-other", "startOther",
                 function () { flow.chooseWho("other"); show(); }, true),
      el("p", { "class": "foot center", text: copy.startFooter, attrs: { id: "startFooter" } }),
      el("p", { "class": "foot center", text: WEB_ONLY.startNote, attrs: { id: "webNote" } }),
      el("nav", { "class": "links" }, [
        el("a", { text: WEB_ONLY.privacyLabel, attrs: { href: "privacy/" } }),
        el("a", { text: WEB_ONLY.supportLabel, attrs: { href: "support/" } })
      ])
    ];
    if (demoCases !== null) {                                // Only with ?demo=1 in the address.
      content.push(el("button", { "class": "text-button", text: copy.demoTitle,
                                  attrs: { type: "button", id: "demoOpen" },
                                  on: { click: guarded(function () { ui.showingDemos = true; show(); }) } }));
    }
    return frame({
      bandClass: "band-start",
      band: [logo(),
             el("h1", { "class": "name", text: data.protocol.productName, attrs: { id: "startTitle" } }),
             el("p", { "class": "tagline", text: copy.startTagline })],
      content: content,
      contentClass: "content-start"
    });
  }

  /** The hidden demo list: one card per demo case, then Done. */
  function demoScreen() {
    var cards = demoCases.map(function (demo) {
      var hasPhotoFinding = Object.keys(demo.photo || {}).some(function (id) { return demo.photo[id] === true; });
      return choiceCard(demo.title, null, null, "demo_" + demo.id, function () {
        ui.showingDemos = false;                             // Close the list.
        flow.runDemo(demo);                                  // Fill the case in and jump to its result.
        show();
      }, false, hasPhotoFinding ? WEB_ONLY.demoPhotoNote : null);
    });
    return frame({
      bandClass: "band-demo",
      band: [el("h1", { "class": "headline", text: data.copy.demoTitle })],
      content: cards.concat([
        el("button", { "class": "primary", text: data.copy.done, attrs: { type: "button", id: "demoDone" },
                       on: { click: guarded(function () { ui.showingDemos = false; show(); }) } })
      ]),
      contentClass: "content-end"
    });
  }

  /** One single-choice screen: a question and one large card per option. */
  function choiceScreen(title, choices, prefix, onChoose) {
    return frame({
      band: [backButton()],
      content: [el("h1", { "class": "title", text: title, attrs: { id: "choiceTitle" } })].concat(
        choices.map(function (choice) {
          return choiceCard(choice.label, null, null, prefix + "_" + choice.id,
                            function () { onChoose(choice.id); show(); });
        })),
      contentClass: "content-end"
    });
  }

  /** The small section label and its one-line why, in the band above a question. */
  function sectionHeader(section, proxy) {
    if (!section) { return []; }                             // Scope gate screens have none.
    return [el("p", { "class": "section-label", text: section.label, attrs: { id: "sectionLabel" } }),
            el("p", { "class": "section-why", text: proxy ? section.whyProxy : section.why,
                      attrs: { id: "sectionWhy" } })];
  }

  /** One Yes / No question, with Yes and No low on the screen. */
  function questionScreen(text, section, proxy) {
    var answer = function (value) {
      return guarded(function () { flow.answer(value); show(); });
    };
    return frame({
      bandClass: "band-question",
      band: [backButton()].concat(sectionHeader(section, proxy)),
      content: [el("h1", { "class": "title", text: text, attrs: { id: "questionText" } })],
      bottom: [
        el("button", { "class": "card answer", text: data.copy.yes, attrs: { type: "button", id: "answerYes" },
                       on: { click: answer(true) } }),
        el("button", { "class": "card answer", text: data.copy.no, attrs: { type: "button", id: "answerNo" },
                       on: { click: answer(false) } })
      ],
      bottomHalf: true
    });
  }

  /** The risk modifier screen: checkboxes, "None of these" ticked by default. */
  function modifiersScreen(proxy) {
    var p = data.protocol;
    var items = Engine.modifierScreenQuestions(p);
    /** One checkbox card. */
    function box(text, on, id, action) {
      return el("button", { "class": "card check" + (on ? " accent accent-blue" : ""),
                            attrs: { type: "button", role: "checkbox", "aria-checked": on ? "true" : "false", id: id },
                            on: { click: function () { action(); mount(modifiersScreen(proxy), true); } } },
                [el("span", { "class": "check-row" },
                    [el("span", { "class": "box", attrs: { "aria-hidden": "true" } }), el("span", { text: text })])]);
    }
    var boxes = items.map(function (item) {
      var on = ui.checked.indexOf(item.id) !== -1;
      return box(proxy ? item.textProxy : item.text, on, "modifier_" + item.id, function () {
        if (on) {                                            // Untick.
          ui.checked = ui.checked.filter(function (id) { return id !== item.id; });
        } else {                                             // Tick.
          ui.checked = ui.checked.concat([item.id]);
        }
      });
    });
    boxes.push(box(data.copy.noneOfThese, ui.checked.length === 0, "modifier_none", function () {
      ui.checked = [];                                       // Back to the default.
    }));
    return frame({
      bandClass: "band-question",
      band: [backButton()].concat(sectionHeader(p.questionSections.riskModifiers, proxy)),
      content: [el("h1", { "class": "title",
                           text: proxy ? p.riskModifiers.screenTextProxy : p.riskModifiers.screenText })].concat(boxes),
      bottom: [el("button", { "class": "primary", text: data.copy.continueLabel,
                              attrs: { type: "button", id: "modifiersContinue" },
                              on: { click: guarded(function () { flow.finishModifiers(ui.checked); show(); }) } })]
    });
  }

  /** The ZIP code screen, for a caregiver whose person is somewhere else. */
  function zipScreen() {
    var copy = data.copy;
    var input = el("input", { "class": "zip-input",
                              attrs: { id: "zipField", type: "text", inputmode: "numeric", pattern: "[0-9]*",
                                       maxlength: "5", autocomplete: "off", placeholder: copy.zipPlaceholder,
                                       "aria-labelledby": "zipPrompt" } });
    var button = el("button", { "class": "primary", text: copy.continueLabel,
                                attrs: { type: "button", id: "zipContinue", disabled: "disabled" } });
    /** Continue: only with five digits. */
    function go() {
      if (Engine.isValidZipCode(input.value)) {
        flow.enterZipCode(input.value);                      // In memory only. Never saved.
        show();
      }
    }
    input.addEventListener("input", function () {            // Keep five digits at most.
      var digits = input.value.replace(/[^0-9]/g, "").slice(0, 5);
      if (digits !== input.value) { input.value = digits; }
      button.disabled = !Engine.isValidZipCode(digits);      // Five digits first.
    });
    input.addEventListener("keydown", function (event) {     // The keyboard's Go key.
      if (event.key === "Enter") { go(); }
    });
    button.addEventListener("click", go);
    var screen = frame({
      band: [backButton()],
      content: [el("h1", { "class": "title", text: copy.zipPrompt, attrs: { id: "zipPrompt" } }),
                el("div", { "class": "card zip-card" }, [input]),
                el("p", { "class": "sub", text: copy.zipNote, attrs: { id: "zipNote" } }),
                button],
      contentClass: "content-end"
    });
    return screen;
  }

  /** The message shown when the scope gate ends a session. */
  function endedScreen(message) {
    return frame({
      band: [backButton()],
      content: [el("h1", { "class": "card accent accent-rim ended", text: message, attrs: { id: "endedMessage" } }),
                startOverButton()],
      contentClass: "content-end"
    });
  }

  /** Start over: forget every answer. */
  function startOverButton() {
    return el("button", { "class": "primary", text: data.copy.startOver, attrs: { type: "button", id: "startOverButton" },
                          on: { click: guarded(function () { flow.restart(); show(); }) } });
  }

  // ==========================================================================
  // The result screen
  // ==========================================================================

  /** A directions link: Apple Maps on Apple devices, Google Maps elsewhere. */
  function directionsHref(address) {
    var apple = /iPhone|iPad|iPod|Macintosh|Mac OS X/.test(navigator.userAgent);
    return apple
      ? "https://maps.apple.com/?daddr=" + encodeURIComponent(address)
      : "https://www.google.com/maps/dir/?api=1&destination=" + encodeURIComponent(address);
  }

  /** One site: name, distance, hours, Call, and Directions. */
  function siteCard(row, idPrefix, outlined) {
    var copy = data.copy;
    var site = row.site;
    var actions = [];
    if (site.phone) {                                        // A tappable phone number.
      actions.push(el("a", { text: copy.call, attrs: { href: Engine.siteTelHref(site.phone), id: "call_" + idPrefix + site.id } }));
    }
    actions.push(el("a", { text: copy.directions,            // Opens in the maps app or a new tab,
                           attrs: { href: directionsHref(site.address), target: "_blank", // so this page keeps its answers.
                                    rel: "noopener noreferrer", id: "directions_" + idPrefix + site.id } }));
    return el("div", { "class": "site " + (outlined ? "outlined" : "card") + (row.isClosedNow ? " closed" : ""),
                       attrs: { id: idPrefix + site.id } }, [
      row.isGroupFallback ? el("p", { "class": "sub strong site-line", text: copy.yourClinicLabel }) : null,
      el("p", { "class": "site-name", text: site.name }),
      row.miles !== null ? el("p", { "class": "site-line", text: row.miles.toFixed(1) + " " + copy.milesUnit }) : null,
      row.isClosedNow ? el("p", { "class": "sub strong site-line", text: copy.closedNow }) : null,
      el("p", { "class": "sub site-line", text: site.hours || copy.hoursUnknown }),
      el("div", { "class": "site-actions" }, actions)
    ]);
  }

  /** The red Call 911 button. Level 1 results only. */
  function call911Button() {
    return el("a", { "class": "call911", text: data.copy.call911, attrs: { href: "tel:911", id: "call911Button" } });
  }

  /** A headed white card. */
  function section(id, heading, children) {
    return el("section", { "class": "card", attrs: { id: id } },
              [el("h2", { text: heading })].concat(children));
  }

  /** A bulleted list of lines. */
  function bullets(lines) {
    return el("ul", { "class": "bullets" }, lines.map(function (line) {
      return el("li", {}, [el("span", { text: line })]);
    }));
  }

  /** The result screen, drawn from what engine.js decided. */
  function resultScreen(result) {
    var copy = data.copy;
    var view = Engine.buildResult(data.protocol, copy, data.table, result, {
      modifierAnswers: flow.modifierAnswers(),
      region: flow.region() || "",
      origin: ui.resultOrigin,
      now: ui.resultNow,
      coverageGroup: ui.coverageGroup,
      sortPoints: sortPoints
    });
    var content = [];

    // "Where to go": the kind of place, before any site.
    if (view.whereToGo) {
      content.push(section("whereToGoBlock", view.whereToGo.heading, view.whereToGo.lines.map(function (line, index) {
        return el("p", { "class": index === 0 ? "strong" : "", text: line });
      })));
    }
    // The treating office: where to find its number.
    if (view.treatingProvider) {
      content.push(el("section", { "class": "card", attrs: { id: "treatingProvider" } },
                      [el("p", { "class": "title3", text: view.treatingProvider.hint, attrs: { id: "officePhoneHint" } })]));
    }
    // "Cannot reach the office?"
    if (view.unreachable) {
      content.push(section("treatedUnreachableSection", view.unreachable.heading, [
        el("p", { text: view.unreachable.body }),
        view.unreachable.site ? siteCard(view.unreachable.site, "unreachable_site_", true) : null
      ]));
    }
    // The site list, or its stand-in when a ZIP code is outside the area.
    if (view.main && view.main.kind === "sites") {
      var main = view.main;
      var list = [];
      if (main.call911) { list.push(call911Button()); }
      if (main.emptyText) { list.push(el("p", { text: main.emptyText })); }
      if (main.allClosedNotice) { list.push(el("p", { "class": "strong", text: main.allClosedNotice, attrs: { id: "allClosedNotice" } })); }
      main.shown.forEach(function (row) { list.push(siteCard(row, "site_", false)); });
      if (main.more.length > 0) {                            // Others exist, behind "More places".
        var more = el("details", { "class": "more", attrs: { id: "morePlaces" } }, [
          el("summary", { text: copy.morePlaces }),
          el("div", { "class": "more-list" }, main.more.map(function (row) { return siteCard(row, "site_", false); }))
        ]);
        more.open = ui.moreOpen;
        more.addEventListener("toggle", function () { ui.moreOpen = more.open; });
        list.push(more);
      }
      if (main.nearestEd) {                                  // Every place is closed.
        list.push(el("p", { "class": "strong", text: main.nearestEd.label, attrs: { id: "nearestEdLabel" } }));
        list.push(siteCard(main.nearestEd.row, "ed_site_", false));
      }
      if (main.distanceNote) { list.push(el("p", { "class": "foot", text: main.distanceNote, attrs: { id: "distanceFromCenterNote" } })); }
      content.push(el("div", { "class": "sites", attrs: { id: "sitesSection" } }, list));
    } else if (view.main) {
      content.push(el("section", { "class": "card", attrs: { id: "notCovered" } }, [
        view.main.call911 ? call911Button() : null,
        view.main.careSettingLabel ? el("p", { "class": "title3 strong", text: view.main.careSettingLabel }) : null,
        el("p", { text: view.main.message, attrs: { id: view.main.messageId } })
      ]));
    }
    // "Get seen right away if:"
    if (view.goNow) {
      var goChildren = [el("p", { text: view.goNow.intro, attrs: { id: "goNowIntro" } })];
      view.goNow.groups.forEach(function (group, index) {
        var parts = [el("h3", { text: group.heading }), bullets(group.signs)];
        if (group.nearest) {
          if (group.nearest.notice) { parts.push(el("p", { "class": "sub", text: group.nearest.notice })); }
          if (group.nearest.sameAsAbove) {                   // The card is already above.
            parts.push(el("p", { "class": "sub strong", text: group.nearest.sameAsAbove }));
          } else {
            parts.push(el("p", { "class": "sub strong", text: group.nearest.label }));
            parts.push(siteCard(group.nearest.row, "goNow" + index + "_site_", true));
          }
        }
        goChildren.push(el("div", { "class": "go-group", attrs: { id: "goNowGroup_" + index } }, parts));
      });
      content.push(section("goNowSection", view.goNow.heading, goChildren));
    }
    // Coverage: VA or tribal health. Never changes the level. Nothing is saved.
    if (view.coverage) {
      var coverageChildren = [el("div", { "class": "row" }, view.coverage.groups.map(function (group) {
        return el("button", { "class": "toggle", text: group.label,
                              attrs: { type: "button", "aria-pressed": group.selected ? "true" : "false",
                                       id: "coverage_" + group.id },
                              on: { click: function () {
                                ui.coverageGroup = group.selected ? null : group.id; // Tap again to clear.
                                mount(resultScreen(result), true);   // Redraw in place: the site list re-sorts.
                              } } });
      }))];
      if (view.coverage.details) {
        view.coverage.details.lines.forEach(function (line, index) {
          coverageChildren.push(el("p", { "class": index === 0 ? "strong" : "", text: line,
                                          attrs: { id: index === 0 ? "coverageRule" : "coverageOtherInsurance" } }));
        });
        if (view.coverage.details.notifyHeading) {
          coverageChildren.push(el("h3", { "class": "notify-heading", text: view.coverage.details.notifyHeading }));
        }
        view.coverage.details.notifyLines.forEach(function (line, index) {
          coverageChildren.push(el("a", { "class": "notify", attrs: { href: line.href, id: "coverageNotify_" + index } },
                                   [el("span", { text: line.name }), el("span", { "class": "phone", text: line.phone })]));
        });
      }
      content.push(section("coverageSection", view.coverage.prompt, coverageChildren));
    }
    // Likely injury, care advice, closing line.
    if (view.injury) {
      content.push(section("injurySection", view.injury.heading, [
        el("p", { "class": "strong", text: view.injury.label, attrs: { id: "injuryLabel" } }),
        el("p", { "class": "sub", text: view.injury.sentence })
      ]));
    }
    if (view.advice) {
      content.push(section("adviceSection", view.advice.heading, [bullets(view.advice.lines)]));
    }
    if (view.closingLine) {
      content.push(el("p", { "class": "card accent accent-rim closing", text: view.closingLine, attrs: { id: "closingLine" } }));
    }
    // Why this result: the logic trail, closed until tapped.
    var why = el("details", { "class": "card", attrs: { id: "whyThisResult" } }, [
      el("summary", { text: view.why.heading }),
      el("div", { "class": "trail" }, view.why.rows.map(function (row) {
        return el("div", { "class": "trail-row" }, [
          el("p", { text: row.title }),
          row.answer !== null ? el("p", { "class": "strong", text: row.answer }) : null,
          el("p", { "class": "raw", text: row.raw })
        ]);
      }))
    ]);
    why.open = ui.whyOpen;
    why.addEventListener("toggle", function () { ui.whyOpen = why.open; });
    content.push(why);
    content.push(el("p", { "class": "foot", text: view.disclaimer, attrs: { id: "resultDisclaimer" } }));
    content.push(startOverButton());

    return frame({
      top: el("p", { "class": "prototype-band", text: view.prototypeNotice, attrs: { id: "prototypeNotice" } }),
      bandClass: "level-" + view.level,
      band: [backButton(),
             el("h1", { "class": "headline", text: view.headline, attrs: { id: "resultHeadline" } }),
             el("p", { "class": "result-body", text: view.body, attrs: { id: "resultBody" } }),
             view.whyLine ? el("p", { "class": "why-line", text: view.whyLine, attrs: { id: "whyLine" } }) : null],
      content: content,
      contentClass: "content-end",
      screenClass: "screen-result"
    });
  }

  // ==========================================================================
  // Which screen to draw
  // ==========================================================================

  /** Draws the screen for the session's current step. */
  function show() {
    var p = data.protocol;
    var copy = data.copy;
    var proxy = flow.isProxy();                              // Caregiver wording.
    var step = flow.step();                                  // engine.js decides the screen.
    var sections = p.questionSections;

    // What the last screen remembered is forgotten on every screen change.
    ui.coverageGroup = null;
    ui.moreOpen = false;
    ui.whyOpen = false;
    ui.checked = [];
    ui.resultNow = null;
    ui.resultOrigin = null;

    if (ui.showingDemos && demoCases !== null) {             // The demo list is open.
      mount(demoScreen());
      return;
    }
    switch (step.kind) {
      case "start":
        mount(startScreen());
        break;
      case "scopeGate":                                      // No section label on scope gate screens.
        mount(questionScreen(proxy ? (step.gate.textProxy || step.gate.text) : step.gate.text, null, proxy));
        break;
      case "ended":
        mount(endedScreen(step.message));
        break;
      case "whereAreThey":
        mount(choiceScreen(copy.whereAreTheyTitle,
                           [{ id: Engine.WHERE_WITH_ME, label: copy.whereWithMe },
                            { id: Engine.WHERE_ELSEWHERE, label: copy.whereElsewhere }],
                           "where", function (id) { flow.chooseWhere(id); }));
        break;
      case "zipCode":
        mount(zipScreen());
        document.getElementById("zipField").focus({ preventScroll: true }); // Ready to type, as in the app.
        break;
      case "injuryType":
        mount(choiceScreen(proxy ? (p.opening.injuryType.textProxy || p.opening.injuryType.text) : p.opening.injuryType.text,
                           p.opening.injuryType.options, "type", function (id) { flow.chooseInjuryType(id); }));
        break;
      case "alreadyTreated":
        mount(choiceScreen(proxy ? (p.opening.alreadyTreated.textProxy || p.opening.alreadyTreated.text)
                                 : p.opening.alreadyTreated.text,
                           p.opening.alreadyTreated.options, "treated", function (id) { flow.chooseAlreadyTreated(id); }));
        break;
      case "region":
        mount(choiceScreen(proxy ? copy.regionTitleProxy : copy.regionTitle,
                           Engine.regionsFor(p, flow.injuryType()).map(function (region) {
                             return { id: region.id, label: Engine.regionLabel(region, flow.injuryType()) };
                           }),
                           "region", function (id) { flow.chooseRegion(id); }));
        break;
      case "treatedQuestion":
        mount(questionScreen(proxy ? step.question.textProxy : step.question.text, sections.alreadyTreated, proxy));
        break;
      case "question":
        mount(questionScreen(proxy ? step.question.textProxy : step.question.text,
                             step.question.level1Screen ? sections.level1Screen : sections.sameDay, proxy));
        break;
      case "earlyModifier":                                  // The health question (diabetes).
        mount(questionScreen(proxy ? step.modifier.textProxy : step.modifier.text, sections.healthQuestion, proxy));
        break;
      case "selfCare":
        mount(questionScreen(proxy ? step.gate.textProxy : step.gate.text, sections.selfCareGate, proxy));
        break;
      case "modifiers":
        mount(modifiersScreen(proxy));
        break;
      case "result":
        var result = flow.result();
        if (result === null) {                               // Should not happen.
          mount(endedScreen(copy.resultError));
          break;
        }
        ui.resultNow = new Date();                           // Open or closed is judged at this moment.
        ui.resultOrigin = Engine.searchOrigin(flow.caregiverZipCode(), data.zips, data.table);
        mount(resultScreen(result));
        break;
      default:
        mount(endedScreen(copy.resultError));
    }
  }

  // ==========================================================================
  // Start up
  // ==========================================================================

  /** Loads one JSON file from this page's own folder. */
  function load(file) {
    return fetch(file).then(function (response) {
      if (!response.ok) { throw new Error(file); }
      return response.json();
    });
  }

  var wantsDemo = new URLSearchParams(window.location.search).get("demo") === "1"; // ?demo=1
  var names = Object.keys(FILES);
  var jobs = names.map(function (name) { return load(FILES[name]); });
  if (wantsDemo) { jobs.push(load(CASES_FILE)); }            // The case list, only for the demo control.

  Promise.all(jobs).then(function (loaded) {
    names.forEach(function (name, index) { data[name] = loaded[index]; });
    if (wantsDemo) {
      demoCases = loaded[names.length].cases.filter(function (c) { return c.demo === true; });
    }
    sortPoints = Engine.approximateSitePoints(data.table, data.zips);
    flow = Engine.createFlow(data.protocol);                 // A fresh session, in memory only.
    document.title = data.protocol.productName;
    show();
  }, function () {                                           // A data file did not load: say so plainly.
    root.textContent = "";
    root.appendChild(el("p", { "class": "noscript", text: WEB_ONLY.loadError, attrs: { id: "loadError" } }));
  });
})();
