// engine.js
//
// WinceOK web test version: everything that decides something, with no screen
// code in it. The page (app.js) and the tests (tests/) both load this one file,
// so what the tests prove is what the page runs.
//
// It is a JavaScript copy of four parts of the iPhone app:
//   1. The rules engine      (Tools/hurtok_engine_reference.py is the spec;
//                             HurtOK/TriageEngine.swift is the app's copy).
//   2. The question flow     (HurtOK/TriageFlow.swift): which screen is next.
//   3. The site table        (HurtOK/SiteTable.swift): which places to list,
//                             in what order, and whether each is open now.
//   4. The result content    (HurtOK/ResultContent.swift, ResultView.swift):
//                             which lines the result screen shows, in order.
//
// Three things the iPhone app does are left out here ON PURPOSE:
//   a. No photo step. The photo screen is skipped and photo floors never apply.
//   b. No repeat-use rule. Nothing is stored, so there is no earlier check.
//   c. No phone location. Distance starts at the city center, or at the middle
//      of a ZIP code a caregiver types (looked up in data/zips.json).
//
// The level (1 to 4) is set only by triage() below, reading the protocol file.
// Nothing in this file stores anything: no cookies, no localStorage, no network.

(function (root, factory) {                                  // Works in the browser and in Node.
  if (typeof module === "object" && module.exports) {        // Node (the tests).
    module.exports = factory();                              // Hand the functions to require().
  } else {                                                   // A browser page.
    root.WinceOKEngine = factory();                          // One global name for app.js.
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";                                              // Catch common mistakes.

  // ==========================================================================
  // 1. THE RULES ENGINE  (Python: hurtok_engine_reference.py)
  // ==========================================================================

  var MOST_URGENT_LEVEL = 1;                                 // Level 1. Nothing goes below this number.
  var SHORTCUT_TRIGGER = "shortcut_emergency";               // Rule id for the emergency card.
  var GATE_TRIGGER = "selfCareGate";                         // Rule id when the self-care gate set the level.
  var TREATED_ROUTINE_TRIGGER = "treated_routine";           // Rule id when no after-treatment check fired.

  /** True if the object has this key itself (Python: `key in dict`). */
  function has(object, key) {
    return object != null && Object.prototype.hasOwnProperty.call(object, key);
  }

  /** Reads a key, or a default when it is missing (Python: dict.get(key, default)). */
  function get(object, key, fallback) {
    return has(object, key) ? object[key] : fallback;
  }

  /** "YES" or "NO", the way the logic trail writes an answer. */
  function yesNo(answer) {
    return answer ? "YES" : "NO";
  }

  /**
   * True if this question should be asked for this user.
   * Two filters: body region and injury type. Both must match.
   * (Python: question_applies)
   */
  function questionApplies(question, region, injuryType) {
    var regions = get(question, "regions", "all");           // "all" or a list of region ids.
    if (regions !== "all" && regions.indexOf(region) === -1) { // Region mismatch.
      return false;
    }
    var types = get(question, "injuryTypes", null);          // A list of injury types, or none.
    if (types !== null && types.indexOf(injuryType) === -1) { // Type mismatch.
      return false;
    }
    return true;                                             // Passes both filters.
  }

  /**
   * True if this self-care gate question is asked for this injury type.
   * One that is not asked counts as YES (the Python gate loop).
   */
  function gateQuestionApplies(gateQuestion, injuryType) {
    var only = get(gateQuestion, "onlyForInjuryTypes", null); // For example ["skin"].
    if (!only || only.length === 0) {                        // No limit set.
      return true;                                           // Asked for everyone.
    }
    return only.indexOf(injuryType) !== -1;                  // Only for these types.
  }

  /**
   * The level a YES answer assigns, and the early modifier that made it more
   * urgent (or null). (Python: level_for_yes)
   *
   * A region missing from a by-region table defaults to Level 1, the
   * conservative choice. v0.6.3: yesAssignsLevelWithModifier is a table of
   * modifier id -> level; if that modifier is already known to be YES and its
   * level is more urgent, that level wins. This can only raise urgency.
   */
  function levelForYes(question, region, activeModifiers) {
    var level;                                               // The level before modifiers.
    if (has(question, "yesAssignsLevelByRegion")) {          // A per-region table exists.
      level = get(question.yesAssignsLevelByRegion, region, 1); // Missing region -> Level 1.
    } else {
      level = get(question, "yesAssignsLevel", undefined);   // Otherwise the flat value.
    }
    var used = null;                                         // The modifier that changed it.
    var table = get(question, "yesAssignsLevelWithModifier", {}); // Modifier id -> level.
    var ids = Object.keys(table);                            // File order, as Python walks it.
    for (var i = 0; i < ids.length; i++) {
      var modId = ids[i];                                    // For example "rm_diabetes".
      var modLevel = table[modId];                           // For example 1.
      if (activeModifiers && activeModifiers.indexOf(modId) !== -1 && modLevel < level) {
        level = modLevel;                                    // Lower number = more urgent.
        used = modId;                                        // Remember why.
      }
    }
    return { level: level, modifier: used };
  }

  /** Moves a level one step toward 1. Level 1 stays 1. (Python: raise_one) */
  function raiseOne(level) {
    return Math.max(1, level - 1);
  }

  /** The protocol's definition of one level (1 to 4), or null. */
  function levelDefinition(protocol, level) {
    for (var i = 0; i < protocol.levels.length; i++) {
      if (protocol.levels[i].id === level) {
        return protocol.levels[i];
      }
    }
    return null;
  }

  /**
   * The care settings for a level and injury type, primary first.
   * Uses careSettingsByType; falls back to the level's own list only if the
   * table has no entry for this type. (Swift: careSettings(level:injuryType:);
   * Python care_setting_for returns the first entry of this list.)
   */
  function careSettingsForLevel(protocol, level, injuryType) {
    var byType = get(get(protocol, "careSettingsByType", {}), String(level), null);
    if (byType && has(byType, injuryType) && byType[injuryType].length > 0) {
      return byType[injuryType].slice();                     // First entry is primary.
    }
    var definition = levelDefinition(protocol, level);       // The level default.
    return definition ? definition.careSettings.slice() : [];
  }

  /**
   * Every care setting a finished result offers, primary first.
   * (Swift: TriageEngine.careSettings(for:))
   */
  function careSettingsForResult(protocol, result) {
    var branch = protocol.alreadyTreatedBranch;              // The already-treated branch.
    if (result.triggeredBy === TREATED_ROUTINE_TRIGGER) {    // Nothing fired: call the office.
      return [branch.noneFiredCareSetting];
    }
    var treatedFired = branch.questions.some(function (q) { return q.id === result.triggeredBy; });
    if (treatedFired && result.level !== MOST_URGENT_LEVEL) { // A treated item fired below Level 1.
      return branch.level2Override.careSettings.slice();     // The office, then urgent care.
    }
    return careSettingsForLevel(protocol, result.level, result.injuryType); // The usual table.
  }

  /** Assembles the result in one place. (Python: finish) */
  function finish(protocol, level, baseLevel, triggeredBy, injuryHint, injuryType, input, trail,
                  careSetting, triggerModifier) {
    return {
      level: level,                                          // Final level, 1 to 4.
      baseLevel: baseLevel,                                  // Level before modifiers.
      triggeredBy: triggeredBy,                              // Rule id.
      triggerModifier: triggerModifier || null,              // v0.6.3: modifier that raised it, or null.
      careSetting: careSetting || careSettingsForLevel(protocol, level, injuryType)[0],
      injuryHint: injuryHint || "uncertain",                 // Category, or uncertain.
      injuryType: injuryType,                                // Opening-screen flag.
      who: get(input, "who", "self"),                        // Self or other.
      skinWound: injuryType === "skin",                      // Drives wound advice.
      trail: trail                                           // The logic trail.
    };
  }

  /**
   * Runs one session through the protocol and returns the result with its
   * logic trail. (Python: triage)
   *
   * WEB VERSION: steps 4 (photo floors) and 5 (repeat use) of the Python
   * engine are not here. The input's "photo" and "repeatUse" fields are never
   * read. Everything else matches the Python engine line for line.
   */
  function triage(protocol, input) {
    var region = input.region;                               // The body region id.
    var injuryType = get(input, "injuryType", "unsure");     // The opening-screen type.
    var treated = get(input, "alreadyTreated", "no");        // Has a doctor treated it?
    var answers = get(input, "answers", {});                 // Main question answers.
    var trail = ["who: " + get(input, "who", "self") + "; injuryType: " + injuryType +
                 "; alreadyTreated: " + treated];            // First trail line.
    var rules = get(protocol, "engineRules", {});            // The engine switches.

    // ---- Emergency shortcut: no questions, Level 1 ------------------------
    if (get(input, "emergencyShortcut", false)) {            // The emergency card.
      trail.push(SHORTCUT_TRIGGER + " -> Level 1; session ends");
      return finish(protocol, 1, 1, SHORTCUT_TRIGGER, "uncertain", injuryType, input, trail);
    }

    // ---- Already-treated branch -------------------------------------------
    if (treated !== "no") {                                  // Stitches, cast, or surgery.
      var branch = protocol.alreadyTreatedBranch;            // The branch definition.
      var treatedAnswers = get(input, "treatedAnswers", {}); // t01 to t05 answers.
      for (var t = 0; t < branch.questions.length; t++) {    // In order. First YES fires.
        var tq = branch.questions[t];
        var ta = get(treatedAnswers, tq.id, false);          // Missing = NO.
        trail.push(tq.id + ": " + yesNo(ta));                // Record the answer.
        if (ta) {                                            // YES fires.
          var tLevel = tq.yesAssignsLevel;                   // Its level.
          trail.push(tq.id + " -> Level " + tLevel);         // Record the rule.
          if (tLevel === 1) {                                // Level 1 ends at once.
            trail.push("Level 1: session ends");
            return finish(protocol, 1, 1, tq.id, get(tq, "injuryHint", null), injuryType, input, trail);
          }
          // Level 2 in this branch uses the branch override setting.
          var setting = branch.level2Override.careSettings[0]; // The treating office.
          return finish(protocol, tLevel, tLevel, tq.id, get(tq, "injuryHint", null),
                        injuryType, input, trail, setting);
        }
      }
      var noneLevel = branch.noneFiredLevel;                 // Nothing fired: Level 3.
      trail.push(TREATED_ROUTINE_TRIGGER + " -> Level " + noneLevel);
      return finish(protocol, noneLevel, noneLevel, TREATED_ROUTINE_TRIGGER,
                    branch.noneFiredInjuryHint, injuryType, input, trail, branch.noneFiredCareSetting);
    }

    // ---- Level 1 screen first: the scared user gets the answer fastest ----
    var level = null;                                        // No level yet.
    var triggeredBy = null;                                  // No rule has fired yet.
    var injuryHint = null;                                   // No category yet.
    var triggerModifier = null;                              // v0.6.3: modifier that raised the trigger.
    var q, qid, a, i;                                        // Loop variables.
    for (i = 0; i < protocol.questions.length; i++) {        // Protocol order.
      q = protocol.questions[i];
      if (!get(q, "level1Screen", false)) {                  // Only Level 1 screen items here.
        continue;
      }
      if (!questionApplies(q, region, injuryType)) {         // Not for this user.
        continue;
      }
      qid = q.id;
      a = get(answers, qid, false);                          // Missing = NO.
      trail.push(qid + ": " + yesNo(a));                     // Record the answer.
      if (a === true) {                                      // YES fires and ends it.
        level = levelForYes(q, region, []).level;            // Modifiers are not known yet.
        triggeredBy = qid;
        injuryHint = get(q, "injuryHint", null);
        trail.push(triggeredBy + " -> Level " + level + "; Level 1 screen ends session");
        return finish(protocol, level, level, triggeredBy, injuryHint, injuryType, input, trail);
      }
    }

    // ---- Modifiers asked before the gate (v0.6.3: diabetes) ----------------
    // Asked on its own screen after the Level 1 screen and before the
    // self-care gate (Dr. Lee, November 30, 2026).
    var mods = get(input, "modifiers", {});                  // All modifier answers.
    var earlyYes = [];                                       // Early modifiers answered YES.
    var fastBlockedBy = null;                                // Early modifier that turns the fast path off.
    var modifierQuestions = protocol.riskModifiers.questions; // In protocol order.
    var m;                                                   // Loop variable.
    for (i = 0; i < modifierQuestions.length; i++) {
      m = modifierQuestions[i];
      if (!get(m, "askBeforeGate", false)) {                 // Asked later, on the modifier screen.
        continue;
      }
      a = get(mods, m.id, false);                            // Missing = NO.
      trail.push(m.id + ": " + yesNo(a));                    // Record the answer.
      if (a) {                                               // YES.
        earlyYes.push(m.id);                                 // Known from here on.
        if (get(m, "disablesFastPath", false) && fastBlockedBy === null) {
          fastBlockedBy = m.id;                              // The full list will be asked.
        }
      }
    }

    // ---- Gate next (fast path): decide whether this is likely Level 4 ------
    var gate = protocol.selfCareGate;                        // The gate definition.
    var gateInput = get(input, "selfCareGate", {});          // sc1 to sc4 answers.
    var gateAllYes = true;                                   // Assume every answer is YES.
    var gateAnswers = {};                                    // Id -> answer, for the implied rule.
    for (i = 0; i < gate.questions.length; i++) {
      var gq = gate.questions[i];
      if (!gateQuestionApplies(gq, injuryType)) {            // Not asked for this type.
        a = true;                                            // Counts as YES.
      } else {
        a = get(gateInput, gq.id, false);                    // Missing = NO (conservative).
      }
      trail.push(gq.id + ": " + yesNo(a));                   // Record the answer.
      gateAnswers[gq.id] = a;
      if (!a) {                                              // Any NO breaks the gate.
        gateAllYes = false;
      }
    }
    var fast = !!get(get(rules, "fastPath", {}), "enabled", false) // Fast path only when switched on,
      && gateAllYes                                          // every gate answer is YES,
      && fastBlockedBy === null;                             // and no early modifier blocks it.
    if (fast) {                                              // Same three lines as Python.
      trail.push("fast path: yes, Level 1 screen only");
    } else if (fastBlockedBy !== null && gateAllYes) {       // Only the modifier turned it off.
      trail.push("fast path: off because " + fastBlockedBy + " is YES, full question list");
    } else {                                                 // A gate answer was NO.
      trail.push("fast path: no, full question list");
    }

    // ---- Step 1: walk the remaining questions, stop at first trigger -------
    for (i = 0; i < protocol.questions.length; i++) {        // Protocol order.
      q = protocol.questions[i];
      if (get(q, "level1Screen", false)) {                   // Already asked above.
        continue;
      }
      if (!questionApplies(q, region, injuryType)) {         // Not for this user.
        continue;
      }
      if (fast && !get(q, "fastPathRequired", false)) {      // Fast path skips Level 2/3 items.
        continue;
      }
      // Gate floor rule (v0.6.1; v0.6.3: only after a real gate NO).
      if (!gateAllYes && get(rules, "skipQuestionsAtGateFloor", false)) {
        var best;                                            // Most urgent level it could assign.
        if (has(q, "noAssignsLevel")) {
          best = q.noAssignsLevel;
        } else if (has(q, "yesAssignsLevelByRegion")) {
          best = get(q.yesAssignsLevelByRegion, region, 1);
        } else {
          best = get(q, "yesAssignsLevel", 1);
        }
        if (best >= gate.anyNoLevel) {                       // Cannot change the result.
          continue;
        }
      }
      // Implied-answer rule (v0.6.1): a gate YES already answers it.
      var impliedBy = get(q, "impliedByGateYes", null);
      if (!fast && impliedBy && get(gateAnswers, impliedBy, false)) {
        trail.push(q.id + ": implied by " + impliedBy + " YES, skipped");
        continue;
      }
      qid = q.id;
      if (has(q, "noAssignsLevel")) {                        // A NO-triggers question (q11).
        a = get(answers, qid, true);                         // Missing = YES = can bear weight.
        trail.push(qid + ": " + yesNo(a));
        if (a === false) {                                   // NO fires the rule.
          level = q.noAssignsLevel;
          triggeredBy = qid;
          injuryHint = get(q, "injuryHint", null);
          break;                                             // First trigger stops questioning.
        }
      } else {                                               // A normal YES-triggers question.
        a = get(answers, qid, false);                        // Missing = NO.
        trail.push(qid + ": " + yesNo(a));
        if (a === true) {                                    // YES fires the rule.
          var fired = levelForYes(q, region, earlyYes);      // Made more urgent by an early modifier if listed.
          level = fired.level;
          triggerModifier = fired.modifier;                  // Null unless a modifier raised it.
          triggeredBy = qid;
          injuryHint = get(q, "injuryHint", null);
          break;                                             // First trigger stops questioning.
        }
      }
    }

    // ---- Step 2: if nothing fired, the gate answers decide -----------------
    if (level === null) {                                    // Nothing fired.
      level = gateAllYes ? gate.allYesLevel : gate.anyNoLevel; // Level 4 or Level 3.
      triggeredBy = GATE_TRIGGER;
      if (gateAllYes) {                                      // Level 4: hint by injury type.
        injuryHint = get(gate.level4HintRule.byInjuryType, injuryType, "uncertain");
      } else if (has(gate, "level3HintRule")) {              // v0.6.1: Level 3 gets one too.
        injuryHint = get(gate.level3HintRule.byInjuryType, injuryType, "uncertain");
      }
      trail.push(GATE_TRIGGER + " -> Level " + level);
    } else if (triggerModifier !== null) {                   // v0.6.3: say which modifier raised it.
      trail.push(triggeredBy + " with " + triggerModifier + " -> Level " + level);
    } else {
      trail.push(triggeredBy + " -> Level " + level);        // Record the rule.
    }

    var baseLevel = level;                                   // Before modifiers.

    // ---- Level 1 ends the session ------------------------------------------
    if (level === 1 && get(rules, "level1EndsSession", false)) {
      trail.push("Level 1: session ends, remaining rules skipped");
      return finish(protocol, 1, 1, triggeredBy, injuryHint, injuryType, input, trail, null, triggerModifier);
    }

    // ---- Step 3: risk modifiers (raise one, once) --------------------------
    // Early modifiers (rm_diabetes) count here too, together with the rest.
    var hits = [];                                           // Ids answered YES.
    for (i = 0; i < modifierQuestions.length; i++) {
      if (get(mods, modifierQuestions[i].id, false)) {
        hits.push(modifierQuestions[i].id);
      }
    }
    if (hits.length > 0) {                                   // At least one YES.
      level = raiseOne(level);                               // Raise once.
      trail.push("riskModifiers YES (" + hits.join(", ") + ") -> Level " + level);
    }

    // ---- Steps 4 and 5 (photo floors, repeat use): NOT IN THE WEB VERSION ---

    return finish(protocol, level, baseLevel, triggeredBy, injuryHint, injuryType, input, trail,
                  null, triggerModifier);
  }

  /**
   * True if this answer to this main question fires its rule and stops the
   * questions. (Swift: TriageEngine.fires)
   */
  function fires(question, answer) {
    if (has(question, "noAssignsLevel") && !get(question, "level1Screen", false)) { // q11.
      return !answer;                                        // NO fires it.
    }
    return answer;                                           // All others fire on YES.
  }

  /**
   * The most urgent level a question could assign.
   * (Swift: mostUrgentPossibleLevel; the Python gate floor rule.)
   */
  function mostUrgentPossibleLevel(question, region) {
    if (has(question, "noAssignsLevel")) {                   // q11.
      return question.noAssignsLevel;
    }
    if (has(question, "yesAssignsLevelByRegion")) {          // Per region.
      return get(question.yesAssignsLevelByRegion, region, 1);
    }
    return get(question, "yesAssignsLevel", 1);
  }

  /**
   * Why a remaining question is not asked after the gate, or null if it is
   * asked. Returns {kind:"gateFloor"} or {kind:"implied", by:"sc2"}.
   * (Swift: TriageEngine.skip)
   */
  function skipReason(protocol, question, region, fast, gateAnswers) {
    if (fast) {                                              // Fast path: its own rule.
      return null;
    }
    var gateAllYes = true;                                   // True if no gate answer is NO.
    var ids = Object.keys(gateAnswers);
    for (var i = 0; i < ids.length; i++) {
      if (gateAnswers[ids[i]] === false) {
        gateAllYes = false;
      }
    }
    var rules = get(protocol, "engineRules", {});
    if (!gateAllYes && get(rules, "skipQuestionsAtGateFloor", false) &&
        mostUrgentPossibleLevel(question, region) >= protocol.selfCareGate.anyNoLevel) {
      return { kind: "gateFloor" };                          // Cannot change the result.
    }
    var gateId = get(question, "impliedByGateYes", null);
    if (gateId && gateAnswers[gateId] === true) {
      return { kind: "implied", by: gateId };                // Already answered by the gate.
    }
    return null;
  }

  // ==========================================================================
  // 2. THE QUESTION FLOW  (Swift: TriageFlow.swift)
  // ==========================================================================

  var WHERE_WITH_ME = "with_me";                             // "With me".
  var WHERE_ELSEWHERE = "elsewhere";                         // "Somewhere else".

  /** True for exactly five digits 0 to 9. */
  function isValidZipCode(text) {
    return typeof text === "string" && /^[0-9]{5}$/.test(text);
  }

  /** A deep copy of plain JSON data, so Back can restore an earlier state. */
  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  /** The modifiers asked before the gate (today: rm_diabetes), in order. */
  function earlyModifiers(protocol) {
    return protocol.riskModifiers.questions.filter(function (m) { return get(m, "askBeforeGate", false); });
  }

  /**
   * The modifiers shown as checkboxes on the one modifier screen, in protocol
   * order. A modifier asked before the gate has its own screen, so it is left
   * off. (Swift: modifierScreenQuestions)
   */
  function modifierScreenQuestions(protocol) {
    return protocol.riskModifiers.questions.filter(function (m) { return !get(m, "askBeforeGate", false); });
  }

  /**
   * The label shown for a region: labelSkin for skin and soft_tissue when the
   * protocol gives one, otherwise the usual label. (Swift: regionLabel)
   */
  function regionLabel(region, injuryType) {
    if ((injuryType === "skin" || injuryType === "soft_tissue") && region.labelSkin) {
      return region.labelSkin;                               // Skin wording.
    }
    return region.label;                                     // Usual wording.
  }

  /**
   * The regions offered for an injury type (opening.regionAfterType._note):
   * "spine" shows neck and back only; "skin" and "soft_tissue" add the
   * skin-only trunk region; every other type shows the limbs and spine.
   * (Swift: TriageFlow.regions)
   */
  function regionsFor(protocol, injuryType) {
    return protocol.bodyRegions.filter(function (region) {
      if (injuryType === "spine") {                          // Neck or back only.
        return region.group === "spine";
      }
      if (injuryType === "skin" || injuryType === "soft_tissue") { // Everything, plus skin_trunk.
        return true;
      }
      return region.group !== "skin";                        // No skin-only trunk.
    });
  }

  /**
   * One session, from the Start screen to the Result screen. It holds every
   * answer in memory only and works out the current screen fresh from them,
   * so Back only has to restore the answers. (Swift: struct TriageFlow)
   *
   * WEB VERSION: there is no photo screen. After the body region the
   * questions start at once.
   */
  function createFlow(protocol) {
    /** A new, empty set of answers. */
    function emptyState() {
      return {
        gateAnswers: {},                                     // Scope gate id -> answer.
        who: null,                                           // "self" or "other". Null until chosen.
        whereAreThey: null,                                  // "with_me" or "elsewhere". Caregiver only.
        zipCode: null,                                       // Five digits, in memory only. Never saved.
        emergency: false,                                    // True after the emergency card.
        injuryType: null,                                    // Null until chosen.
        alreadyTreated: null,                                // Null until chosen.
        input: null,                                         // Null until a region is picked.
        modifiersDone: false                                 // True once the modifier screen is done.
      };
    }

    var state = emptyState();                                // The answers so far.
    var history = [];                                        // Earlier states, for Back.
    var isDemo = false;                                      // True while a demo case is showing.

    /** Saves the current state for Back, then applies a change. */
    function record(change) {
      history.push(clone(state));                            // Save for Back.
      change(state);                                         // Apply the change.
    }

    /** The question screens, in exactly the engine's order. */
    function questionStep(input) {
      var region = input.region;                             // The body region.
      var type = input.injuryType;                           // The injury type.
      var i, question, answer;                               // Loop variables.

      // Already-treated branch: t01 to t05; first YES ends it. No modifiers.
      if (input.alreadyTreated !== "no") {
        var treatedQuestions = protocol.alreadyTreatedBranch.questions;
        for (i = 0; i < treatedQuestions.length; i++) {      // In order.
          question = treatedQuestions[i];
          if (!has(input.treatedAnswers, question.id)) {     // Not answered yet.
            return { kind: "treatedQuestion", question: question };
          }
          if (input.treatedAnswers[question.id]) {           // First YES fires.
            return { kind: "result" };
          }
        }
        return { kind: "result" };                           // None fired: call the office.
      }

      // Level 1 screen first. Any YES ends the session at the level it assigns.
      for (i = 0; i < protocol.questions.length; i++) {
        question = protocol.questions[i];
        if (!get(question, "level1Screen", false)) {         // Not a Level 1 screen question.
          continue;
        }
        if (!questionApplies(question, region, type)) {      // Not for this user.
          continue;
        }
        if (!has(input.answers, question.id)) {              // Not answered yet.
          return { kind: "question", question: question };
        }
        if (input.answers[question.id]) {                    // YES ends it.
          return { kind: "result" };
        }
      }

      // v0.6.3: modifiers asked before the gate (diabetes), one screen each.
      var fastBlocked = false;                               // True if one turns the fast path off.
      var early = earlyModifiers(protocol);
      for (i = 0; i < early.length; i++) {
        var modifier = early[i];
        if (!has(input.modifiers, modifier.id)) {            // Not answered yet.
          return { kind: "earlyModifier", modifier: modifier };
        }
        if (input.modifiers[modifier.id] && get(modifier, "disablesFastPath", false)) {
          fastBlocked = true;                                // YES turns the fast path off.
        }
      }

      // Self-care gate. sc4 is asked only for the types it lists.
      var gateAllYes = true;                                 // Every answer YES so far.
      var gateAnswers = {};                                  // As the engine sees them.
      var gateQuestions = protocol.selfCareGate.questions;
      for (i = 0; i < gateQuestions.length; i++) {
        var gate = gateQuestions[i];
        if (!gateQuestionApplies(gate, type)) {              // Not asked for this type.
          gateAnswers[gate.id] = true;                       // The engine counts it YES.
          continue;
        }
        if (!has(input.selfCareGate, gate.id)) {             // Not answered yet.
          return { kind: "selfCare", gate: gate };
        }
        answer = input.selfCareGate[gate.id];
        gateAnswers[gate.id] = answer;
        if (!answer) {                                       // Any NO breaks the gate.
          gateAllYes = false;
        }
      }
      var fast = !!get(get(get(protocol, "engineRules", {}), "fastPath", {}), "enabled", false)
        && gateAllYes && !fastBlocked;                       // Same rule as the engine.

      // The remaining questions, stopping at the first one that fires.
      for (i = 0; i < protocol.questions.length; i++) {
        question = protocol.questions[i];
        if (get(question, "level1Screen", false)) {          // Already asked above.
          continue;
        }
        if (!questionApplies(question, region, type)) {      // Not for this user.
          continue;
        }
        if (fast && !get(question, "fastPathRequired", false)) { // The fast path skips it.
          continue;
        }
        if (skipReason(protocol, question, region, fast, gateAnswers) !== null) {
          continue;                                          // Gate floor or implied answer.
        }
        if (!has(input.answers, question.id)) {              // Not answered yet.
          return { kind: "question", question: question };
        }
        if (fires(question, input.answers[question.id])) {   // This answer fired a rule.
          break;                                             // Stop questioning.
        }
      }

      // The level is set. A Level 1 ends the session; otherwise the modifier
      // screen comes next. The engine is asked, so the two cannot disagree.
      var withoutModifiers = clone(input);                   // The answers so far.
      var keep = {};                                         // Keep only the early modifiers
      for (i = 0; i < early.length; i++) {                   // (they can set Level 1).
        if (has(input.modifiers, early[i].id)) {
          keep[early[i].id] = input.modifiers[early[i].id];
        }
      }
      withoutModifiers.modifiers = keep;
      var base = triage(protocol, withoutModifiers);         // The level before modifiers.
      if (base.baseLevel === MOST_URGENT_LEVEL) {            // Level 1.
        return { kind: "result" };                           // Ends the session.
      }
      return state.modifiersDone ? { kind: "result" } : { kind: "modifiers" };
    }

    /** The screen to show now, worked out fresh from the answers. */
    function step() {
      if (state.emergency) {                                 // The emergency card.
        return { kind: "result" };                           // No questions at all.
      }
      if (state.who === null) {                              // No card tapped yet.
        return { kind: "start" };
      }
      var proxy = state.who === "other";                     // Caregiver wording.
      if (proxy) {                                           // A caregiver.
        if (state.whereAreThey === null) {                   // Where are they?
          return { kind: "whereAreThey" };
        }
        if (state.whereAreThey === WHERE_ELSEWHERE && state.zipCode === null) { // Their ZIP code.
          return { kind: "zipCode" };
        }
      }
      // Scope gate, in array order.
      var gates = protocol.scopeGate.questions;
      for (var i = 0; i < gates.length; i++) {
        var gate = gates[i];
        if (!has(state.gateAnswers, gate.id)) {              // Not answered yet.
          return { kind: "scopeGate", gate: gate };          // Ask it.
        }
        var answer = state.gateAnswers[gate.id];
        var noMessage = proxy ? get(gate, "noMessageProxy", get(gate, "noMessage", null))
                              : get(gate, "noMessage", null);
        if (!answer && noMessage) {                          // A NO that ends it.
          return { kind: "ended", message: noMessage };
        }
        var yesMessage = proxy ? get(gate, "yesMessageProxy", get(gate, "yesMessage", null))
                               : get(gate, "yesMessage", null);
        if (answer && get(gate, "yesEndsSession", false) === true && yesMessage) { // A YES that ends it.
          return { kind: "ended", message: yesMessage };
        }
      }
      if (state.injuryType === null) {                       // What kind of injury?
        return { kind: "injuryType" };
      }
      if (state.alreadyTreated === null) {                   // Already treated?
        return { kind: "alreadyTreated" };
      }
      if (state.input === null) {                            // No region yet.
        return { kind: "region" };
      }
      // WEB VERSION: the app shows the photo screen here. The web has none.
      return questionStep(state.input);                      // The questions.
    }

    /** A Yes or No button, on any question screen. */
    function answer(value) {
      var current = step();                                  // The screen being answered.
      record(function (s) {                                  // Store it in the right place.
        if (current.kind === "scopeGate") {
          s.gateAnswers[current.gate.id] = value;
        } else if (current.kind === "treatedQuestion" && s.input) {
          s.input.treatedAnswers[current.question.id] = value;
        } else if (current.kind === "question" && s.input) {
          s.input.answers[current.question.id] = value;
        } else if (current.kind === "earlyModifier" && s.input) {
          s.input.modifiers[current.modifier.id] = value;
        } else if (current.kind === "selfCare" && s.input) {
          s.input.selfCareGate[current.gate.id] = value;
        }                                                    // Any other screen: not a Yes / No screen.
      });
    }

    /** The Start screen's "I'm hurt" ("self") and "Someone else is hurt" ("other") cards. */
    function chooseWho(id) {
      record(function (s) { s.who = id; });
    }

    /** "Where are they right now?": "with_me" or "elsewhere". */
    function chooseWhere(id) {
      record(function (s) { s.whereAreThey = id; });
    }

    /** The ZIP code screen's Continue button. Only five digits are accepted. */
    function enterZipCode(zip) {
      if (!isValidZipCode(zip)) {                            // Not five digits.
        return;                                              // Ignored; the screen stays.
      }
      record(function (s) { s.zipCode = zip; });
    }

    /** The Start screen's "This is an emergency" card. Level 1, no questions. */
    function chooseEmergency() {
      record(function (s) { s.emergency = true; });
    }

    /** The injury type buttons. */
    function chooseInjuryType(id) {
      record(function (s) { s.injuryType = id; });
    }

    /** The already-treated buttons. */
    function chooseAlreadyTreated(id) {
      record(function (s) { s.alreadyTreated = id; });
    }

    /** The body region picker. (No repeat-use check on the web: nothing is stored.) */
    function chooseRegion(id) {
      record(function (s) {
        s.input = {                                          // Start the input
          region: id,                                        // from the opening answers.
          who: s.who || "self",
          injuryType: s.injuryType || "unsure",
          alreadyTreated: s.alreadyTreated || "no",
          emergencyShortcut: false,
          answers: {},
          treatedAnswers: {},
          selfCareGate: {},
          modifiers: {}
        };
      });
    }

    /**
     * The modifier screen's Continue button. checked holds the ticked ids;
     * every other modifier on the screen is recorded as NO.
     */
    function finishModifiers(checked) {
      var onScreen = modifierScreenQuestions(protocol);      // The six on the screen.
      record(function (s) {
        for (var i = 0; i < onScreen.length; i++) {
          if (s.input) {
            s.input.modifiers[onScreen[i].id] = checked.indexOf(onScreen[i].id) !== -1;
          }
        }
        s.modifiersDone = true;                              // Move on to the result.
      });
    }

    /** Start over: forget every answer. */
    function restart() {
      state = emptyState();                                  // Clear the answers.
      history = [];                                          // Clear the history.
      isDemo = false;                                        // Back to a real session.
    }

    /**
     * Fills in a whole demo case and jumps to its result. (Swift: runDemo)
     * WEB VERSION: a case's photo findings are ignored (no photo step).
     */
    function runDemo(demo) {
      restart();                                             // Begin clean.
      if (get(demo, "emergencyShortcut", false)) {           // The emergency card.
        chooseEmergency();
      } else {
        var who = get(demo, "who", "self");
        chooseWho(who);                                      // The Start card.
        if (who === "other") {                               // A caregiver demo:
          chooseWhere(WHERE_WITH_ME);                        // they are with the user.
        }
        var gates = protocol.scopeGate.questions;
        for (var i = 0; i < gates.length; i++) {             // Pass the scope gate.
          answer(get(gates[i], "yesEndsSession", false) !== true); // NO only where YES would end it.
        }
        chooseInjuryType(get(demo, "injuryType", "unsure"));
        chooseAlreadyTreated(get(demo, "alreadyTreated", "no"));
        chooseRegion(demo.region);                           // Pick the region.
      }
      fillFrom(demo);                                        // Answer every screen from the case.
      isDemo = true;                                         // A demo case is showing.
      history = [];                                          // Nothing to go back to.
    }

    /**
     * Answers each question screen from a case until no question is left.
     * A missing answer takes the same default as the engine: NO, except q11
     * (YES = can bear weight). The tests drive random inputs through here too.
     */
    function fillFrom(demo) {
      for (var guard = 0; guard < 500; guard++) {            // Until no question is left.
        var current = step();
        if (current.kind === "treatedQuestion") {            // An already-treated question.
          answer(get(get(demo, "treatedAnswers", {}), current.question.id, false));
        } else if (current.kind === "question") {            // A main question.
          var safeAnswer = has(current.question, "noAssignsLevel"); // q11 defaults to YES.
          answer(get(get(demo, "answers", {}), current.question.id, safeAnswer));
        } else if (current.kind === "earlyModifier") {       // v0.6.3: diabetes, from the case.
          answer(get(get(demo, "modifiers", {}), current.modifier.id, false));
        } else if (current.kind === "selfCare") {            // A self-care question.
          answer(get(get(demo, "selfCareGate", {}), current.gate.id, false));
        } else if (current.kind === "modifiers") {           // The modifier screen.
          var mods = get(demo, "modifiers", {});
          finishModifiers(Object.keys(mods).filter(function (id) { return mods[id] === true; }));
        } else {                                             // The result (or a non-question screen).
          return;
        }
      }
    }

    /** The input the engine will run. The emergency card needs no region. */
    function currentInput() {
      if (state.emergency) {                                 // No questions were asked.
        return { region: "", who: state.who || "self", emergencyShortcut: true };
      }
      return state.input;                                    // Null before a region.
    }

    /** The result, once the session reaches the Result screen. Otherwise null. */
    function result() {
      var input = currentInput();
      if (step().kind !== "result" || input === null) {      // Not finished yet.
        return null;
      }
      return triage(protocol, input);                        // The engine decides.
    }

    return {
      step: step,
      answer: answer,
      chooseWho: chooseWho,
      chooseWhere: chooseWhere,
      enterZipCode: enterZipCode,
      chooseEmergency: chooseEmergency,
      chooseInjuryType: chooseInjuryType,
      chooseAlreadyTreated: chooseAlreadyTreated,
      chooseRegion: chooseRegion,
      finishModifiers: finishModifiers,
      runDemo: runDemo,
      fillFrom: fillFrom,
      restart: restart,
      result: result,
      /** True if there is an earlier screen to return to. */
      canGoBack: function () { return history.length > 0; },
      /** The Back button: restore the answers from before the last action. */
      goBack: function () { if (history.length > 0) { state = history.pop(); } },
      /** True while a demo case is showing. */
      isDemo: function () { return isDemo; },
      /** True when the questions should use caregiver wording. */
      isProxy: function () { return state.who === "other"; },
      /** The injury type chosen so far. Null before it is chosen. */
      injuryType: function () { return state.injuryType; },
      /** The body region. Null before one is picked. */
      region: function () { var input = currentInput(); return input ? input.region : null; },
      /** The risk modifier answers, for the "Why this result" section. */
      modifierAnswers: function () { return state.input ? clone(state.input.modifiers) : {}; },
      /** The ZIP code a caregiver typed for someone who is somewhere else, or null. */
      caregiverZipCode: function () {
        if (state.who !== "other" || state.whereAreThey !== WHERE_ELSEWHERE) {
          return null;                                       // Distance starts at the city center.
        }
        return state.zipCode;
      }
    };
  }

  // ==========================================================================
  // 3. THE SITE TABLE  (Swift: SiteTable.swift, CaregiverLocation.swift)
  // ==========================================================================

  var EMERGENCY_SETTING = "emergency_department";            // The care setting id for an ED.
  var ZIP_COVERAGE_MILES = 40.0;                             // Swift: SiteTable.zipCoverageMiles.
  var GROUP_CLINIC_SETTINGS = ["urgent_care", "primary_care"]; // Swift: groupClinicSettings.

  /**
   * The distance between two points, in miles. The app uses Apple's
   * CLLocation.distance (a WGS-84 ellipsoid distance) divided by 1609.344.
   * This is Vincenty's formula on the same ellipsoid, so the two agree to
   * well under a hundredth of a mile over a city.
   */
  function milesBetween(a, b) {
    var meters = vincentyMeters(a.lat, a.lng, b.lat, b.lng);
    return meters / 1609.344;                                // Meters to miles.
  }

  /** Vincenty's inverse formula on the WGS-84 ellipsoid. Returns meters. */
  function vincentyMeters(lat1, lng1, lat2, lng2) {
    var toRad = Math.PI / 180;                               // Degrees to radians.
    var a = 6378137.0;                                       // WGS-84 equatorial radius, meters.
    var f = 1 / 298.257223563;                               // WGS-84 flattening.
    var b = (1 - f) * a;                                     // Polar radius.
    var L = (lng2 - lng1) * toRad;                           // Difference in longitude.
    var U1 = Math.atan((1 - f) * Math.tan(lat1 * toRad));    // Reduced latitude 1.
    var U2 = Math.atan((1 - f) * Math.tan(lat2 * toRad));    // Reduced latitude 2.
    var sinU1 = Math.sin(U1), cosU1 = Math.cos(U1);
    var sinU2 = Math.sin(U2), cosU2 = Math.cos(U2);
    var lambda = L;                                          // First guess.
    var sinSigma = 0, cosSigma = 0, sigma = 0, cosSqAlpha = 0, cos2SigmaM = 0;
    for (var i = 0; i < 200; i++) {                          // Converges in a few rounds.
      var sinLambda = Math.sin(lambda), cosLambda = Math.cos(lambda);
      sinSigma = Math.sqrt(Math.pow(cosU2 * sinLambda, 2) +
                           Math.pow(cosU1 * sinU2 - sinU1 * cosU2 * cosLambda, 2));
      if (sinSigma === 0) {                                  // The same point.
        return 0;
      }
      cosSigma = sinU1 * sinU2 + cosU1 * cosU2 * cosLambda;
      sigma = Math.atan2(sinSigma, cosSigma);
      var sinAlpha = cosU1 * cosU2 * sinLambda / sinSigma;
      cosSqAlpha = 1 - sinAlpha * sinAlpha;
      cos2SigmaM = cosSqAlpha === 0 ? 0 : cosSigma - 2 * sinU1 * sinU2 / cosSqAlpha;
      var C = f / 16 * cosSqAlpha * (4 + f * (4 - 3 * cosSqAlpha));
      var previous = lambda;
      lambda = L + (1 - C) * f * sinAlpha *
        (sigma + C * sinSigma * (cos2SigmaM + C * cosSigma * (-1 + 2 * cos2SigmaM * cos2SigmaM)));
      if (Math.abs(lambda - previous) < 1e-12) {             // Close enough.
        var uSq = cosSqAlpha * (a * a - b * b) / (b * b);
        var A = 1 + uSq / 16384 * (4096 + uSq * (-768 + uSq * (320 - 175 * uSq)));
        var B = uSq / 1024 * (256 + uSq * (-128 + uSq * (74 - 47 * uSq)));
        var deltaSigma = B * sinSigma * (cos2SigmaM + B / 4 *
          (cosSigma * (-1 + 2 * cos2SigmaM * cos2SigmaM) -
           B / 6 * cos2SigmaM * (-3 + 4 * sinSigma * sinSigma) * (-3 + 4 * cos2SigmaM * cos2SigmaM)));
        return b * A * (sigma - deltaSigma);                 // The distance in meters.
      }
    }
    return haversineMeters(lat1, lng1, lat2, lng2);          // Did not settle (near-opposite points).
  }

  /** A simple sphere distance, used only if Vincenty does not settle. Meters. */
  function haversineMeters(lat1, lng1, lat2, lng2) {
    var toRad = Math.PI / 180;
    var dLat = (lat2 - lat1) * toRad, dLng = (lng2 - lng1) * toRad;
    var h = Math.pow(Math.sin(dLat / 2), 2) +
            Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.pow(Math.sin(dLng / 2), 2);
    return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  // ---- Open or closed (Swift: enum SiteHours) -------------------------------

  var DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]; // Monday is day 0.

  // Matches "Mon 8:00 AM to 3:00 PM", "Mon to Fri 8:00 AM to 3:00 PM",
  // "Sat and Sun 9:00 AM to 5:00 PM", and "Fri 8:00 to 11:00 AM", where the
  // opening time has no AM or PM of its own. Same pattern as the app.
  var HOURS_PATTERN = new RegExp(
    "^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?: (to|and) (Mon|Tue|Wed|Thu|Fri|Sat|Sun))? " +
    "(\\d{1,2}):(\\d{2})(?: (AM|PM))? to (\\d{1,2}):(\\d{2}) (AM|PM)");

  /** Turns a clock time into minutes after midnight. 12 AM is 0, 12 PM is noon. */
  function clockMinutes(hour, minute, period) {
    return (hour % 12 + (period === "PM" ? 12 : 0)) * 60 + minute;
  }

  /** Reads one piece of an hours line. Returns null if it does not match. */
  function parseHoursPiece(text) {
    var match = HOURS_PATTERN.exec(text);                    // Try the pattern.
    if (!match) {                                            // No match.
      return null;
    }
    var first = DAYS.indexOf(match[1]);                      // The first day named.
    var openHour = parseInt(match[4], 10), openMinute = parseInt(match[5], 10);
    var closeHour = parseInt(match[7], 10), closeMinute = parseInt(match[8], 10);
    var closePeriod = match[9];                              // AM or PM on the closing time.
    var closes = clockMinutes(closeHour, closeMinute, closePeriod);
    // "8:00 to 11:00 AM": the opening time shares the closing AM or PM. If that
    // would open at or after closing ("11:00 to 1:00 PM"), it is a morning
    // opening instead.
    var opens;
    if (match[6]) {                                          // Written out.
      opens = clockMinutes(openHour, openMinute, match[6]);
    } else {
      opens = clockMinutes(openHour, openMinute, closePeriod);
      if (opens >= closes) {                                 // Crosses noon.
        opens = clockMinutes(openHour, openMinute, "AM");
      }
    }
    var covered = [first];                                   // A single day.
    if (match[2] && match[3]) {                              // A second day.
      var last = DAYS.indexOf(match[3]);
      if (match[2] === "to") {                               // A range, Mon to Fri.
        covered = [];
        for (var d = first; d <= Math.max(first, last); d++) {
          covered.push(d);
        }
      } else {                                               // A pair, Sat and Sun.
        covered = [first, last];
      }
    }
    return { days: covered, opens: opens, closes: closes };
  }

  var clockFormatters = {};                                  // Time zone -> a ready clock reader.

  /**
   * The weekday (Monday = 0) and minutes after midnight for a moment, on the
   * clock of the given time zone (for example "America/Chicago"), whatever
   * time zone the phone or browser is set to.
   */
  function clockIn(timeZone, date) {
    var key = timeZone || "";                                // One formatter per zone, built once.
    if (!has(clockFormatters, key)) {
      var options = { weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
      if (timeZone) {                                        // The table names its zone.
        options.timeZone = timeZone;                         // Without one: the device's zone, as in the app.
      }
      clockFormatters[key] = new Intl.DateTimeFormat("en-US", options);
    }
    var parts = clockFormatters[key].formatToParts(date);
    var weekday = "Mon", hour = 0, minute = 0;
    for (var i = 0; i < parts.length; i++) {
      if (parts[i].type === "weekday") { weekday = parts[i].value; }
      if (parts[i].type === "hour") { hour = parseInt(parts[i].value, 10) % 24; } // "24" would mean midnight.
      if (parts[i].type === "minute") { minute = parseInt(parts[i].value, 10); }
    }
    return { day: DAYS.indexOf(weekday.slice(0, 3)), minutes: hour * 60 + minute };
  }

  /**
   * Whether a site is open at this moment, on the city's clock:
   * "open", "closed", or "unknown". (Swift: SiteHours.status)
   *
   * A day the line does not list is closed. A line that names a single day
   * says nothing about the other days, so on those days the answer is unknown.
   */
  function hoursStatus(hours, date, timeZone) {
    if (hours === null || hours === undefined) {             // No hours in the table.
      return "unknown";
    }
    if (hours.indexOf("vary") !== -1) {                      // The line admits it is unsure.
      return "unknown";
    }
    if (hours.indexOf("Open 24 hours") === 0) {              // Always open.
      return "open";
    }
    var pieces = hours.split(";").map(function (piece) {     // Split into day groups
      return piece.replace(/^[ \t]+|[ \t]+$/g, "");          // and tidy each one.
    });
    var spans = [];
    for (var i = 0; i < pieces.length; i++) {
      var span = parseHoursPiece(pieces[i]);
      if (span === null) {                                   // Something did not read.
        return "unknown";                                    // Do not guess.
      }
      spans.push(span);
    }
    var clock = clockIn(timeZone, date);                     // Today and now, in the city.
    for (i = 0; i < spans.length; i++) {
      if (spans[i].days.indexOf(clock.day) !== -1) {         // Today is listed (first match wins).
        return clock.minutes >= spans[i].opens && clock.minutes < spans[i].closes ? "open" : "closed";
      }
    }
    if (spans.length === 1 && spans[0].days.length === 1) {  // A single-day line.
      return "unknown";                                      // Other days are not known.
    }
    return "closed";                                         // The line lists its days, not today.
  }

  // ---- Which sites, in what order (Swift: extension SiteTable) --------------

  /** The middle of the city. */
  function tableCenter(table) {
    return { lat: table.centerLat, lng: table.centerLng };
  }

  /**
   * The position of the first of the result's care settings this site
   * matches: 0 for the primary setting, 1 for the next. -1 if none.
   */
  function settingRank(site, careSettings) {
    for (var i = 0; i < careSettings.length; i++) {
      if (site.categories.indexOf(careSettings[i]) !== -1) {
        return i;
      }
    }
    return -1;
  }

  /**
   * The sites a result may list: any site whose categories match one of the
   * care settings, minus any site that will not see this injury or this body
   * region. Sites for a coverage group (VA, tribal health) count only when
   * that group is the one given.
   */
  function eligibleSites(table, careSettings, triggeredBy, region, group) {
    return table.sites.filter(function (site) {
      var siteGroup = get(site, "group", null);              // "va", "tribal", or none.
      return settingRank(site, careSettings) !== -1          // The right kind of place.
        && site.excludeIfTrigger.indexOf(triggeredBy) === -1 // It sees this injury.
        && (get(site, "regionsExcluded", null) || []).indexOf(region) === -1 // It sees this body region.
        && (siteGroup === null || siteGroup === (group || null)); // For everyone, or the group tapped.
    });
  }

  /**
   * Everything the site lookups share for one result screen.
   *   table        the city file
   *   triggeredBy  the rule that fired
   *   region       the body region
   *   origin       {kind:"center"} | {kind:"zip", point:{lat,lng}} |
   *                {kind:"notCovered"} | {kind:"zipNotFound"}
   *   now          the moment the result was shown (a Date)
   *   sortPoints   site id -> {lat,lng}: an APPROXIMATE point (the middle of
   *                the site's ZIP code) for a site the table gives no
   *                coordinates. WEB VERSION ONLY. It is used to put that site
   *                in order; no distance is ever shown from it.
   */
  function createSitesModel(table, triggeredBy, region, origin, now, sortPoints) {
    var start = origin.kind === "zip" ? origin.point : tableCenter(table); // Where distance starts.
    var timeZone = get(table, "timeZone", null);             // The zone the hours are written in.
    var approx = sortPoints || {};

    /** False when a caregiver's ZIP code is outside the area or was not found. */
    function listsSites() {
      return origin.kind !== "notCovered" && origin.kind !== "zipNotFound";
    }

    /** True if distances are measured from the city center. */
    function usesCityCenter() {
      return origin.kind !== "zip";
    }

    /**
     * Every matching site, in the list order: the tapped coverage group's
     * sites first; then open before closed; when sameDay is true, confirmed
     * before unconfirmed; then by the site's best care setting; then nearest
     * first. (Swift: sortedRows)
     */
    function sortedRows(careSettings, sameDay, group) {
      var ranked = eligibleSites(table, careSettings, triggeredBy, region, group).map(function (site, index) {
        var miles = null;                                    // Shown distance. Null if not known.
        var sortMiles = Infinity;                            // Unknown sorts last.
        if (typeof site.lat === "number" && typeof site.lng === "number") { // Listed in the table.
          miles = milesBetween(start, { lat: site.lat, lng: site.lng });
          sortMiles = miles;
        } else if (has(approx, site.id)) {                   // WEB ONLY: order by the ZIP code's middle.
          sortMiles = milesBetween(start, approx[site.id]);  // Never shown.
        }
        var closed = hoursStatus(site.hours, now, timeZone) === "closed";
        var unconfirmed = sameDay && site.verification === "unverified"; // Nobody has confirmed it.
        var inGroup = !!group && get(site, "group", null) === group; // The tapped group's site.
        return {
          row: { site: site, miles: miles, isClosedNow: closed, isGroupFallback: false },
          keys: [inGroup ? 0 : 1, closed ? 1 : 0, unconfirmed ? 1 : 0,
                 Math.max(0, settingRank(site, careSettings)), sortMiles],
          index: index                                       // File order breaks exact ties.
        };
      });
      ranked.sort(function (x, y) {                          // Compare the keys in order.
        for (var k = 0; k < x.keys.length; k++) {
          if (x.keys[k] < y.keys[k]) { return -1; }
          if (x.keys[k] > y.keys[k]) { return 1; }
        }
        return x.index - y.index;                            // Equal on everything: file order.
      });
      return ranked.map(function (item) { return item.row; });
    }

    /**
     * A coverage group's own clinic: its nearest open urgent care or primary
     * care site, or the nearest closed one if none is open. Marked
     * isGroupFallback ("Your clinic"). Null if the group has none.
     */
    function groupClinic(group) {
      var candidates = sortedRows(GROUP_CLINIC_SETTINGS, true, group)
        .filter(function (row) { return get(row.site, "group", null) === group; });
      var best = null;                                       // Open before closed, then nearest.
      for (var i = 0; i < candidates.length; i++) {
        var c = candidates[i];
        if (best === null) { best = c; continue; }
        var cKey = [c.isClosedNow ? 1 : 0, c.miles === null ? Infinity : c.miles];
        var bKey = [best.isClosedNow ? 1 : 0, best.miles === null ? Infinity : best.miles];
        if (cKey[0] < bKey[0] || (cKey[0] === bKey[0] && cKey[1] < bKey[1])) {
          best = c;
        }
      }
      if (best === null) {
        return null;
      }
      return { site: best.site, miles: best.miles, isClosedNow: best.isClosedNow, isGroupFallback: true };
    }

    /**
     * The rows to show for a result, in order. Level 1 lists only the nearest
     * emergency department (plus the tapped group's own ED); Level 4 lists
     * nothing. (Swift: rows)
     */
    function rows(level, careSettings, group) {
      if (level.siteLookup === "none") {                     // Level 4 has no sites.
        return [];
      }
      var sameDay = level.id === 2;                          // Open status matters today.
      if (level.siteLookup === "nearest_ed_only") {          // Level 1.
        var list = sortedRows(careSettings, sameDay, null).slice(0, 1); // The nearest regular ED.
        if (group) {
          var groupRows = sortedRows(careSettings, sameDay, group);
          for (var i = 0; i < groupRows.length; i++) {
            if (get(groupRows[i].site, "group", null) === group) {
              list.push(groupRows[i]);                       // The group's ED right after it.
              break;
            }
          }
        }
        return list;
      }
      var all = sortedRows(careSettings, sameDay, group);    // Group sites first, if any.
      // None of the group's sites match: still list the group's own clinic,
      // as "Your clinic", above the regular sites.
      if (group && !all.some(function (row) { return get(row.site, "group", null) === group; })) {
        var clinic = groupClinic(group);
        if (clinic !== null) {
          return [clinic].concat(all);
        }
      }
      return all;
    }

    /** True when there is a list and every site on it is closed right now. */
    function allClosed(list) {
      return list.length > 0 && list.every(function (row) { return row.isClosedNow; });
    }

    /**
     * The nearest emergency department, offered when every site on a list is
     * closed. Null if the list already includes emergency departments.
     */
    function nearestEmergencyDepartmentFor(careSettings) {
      if (careSettings.indexOf(EMERGENCY_SETTING) !== -1) {  // EDs are on the list already.
        return null;
      }
      var list = sortedRows([EMERGENCY_SETTING], false, null); // Open first, then nearest.
      return list.length > 0 ? list[0] : null;
    }

    /** The nearest ED under the main list, only when the whole list is closed. */
    function nearestEmergencyDepartment(level, careSettings, group) {
      if (!allClosed(rows(level, careSettings, group))) {    // Something is open.
        return null;
      }
      return nearestEmergencyDepartmentFor(careSettings);
    }

    /**
     * The one site shown under a "Get seen right away if" group: the nearest
     * site for that care setting. If every such site is closed right now, the
     * nearest emergency department instead (isEmergencyFallback true).
     */
    function goNowNearest(careSetting) {
      if (!listsSites()) {                                   // Outside the city's area.
        return null;
      }
      var list = sortedRows([careSetting], true, null);
      if (allClosed(list)) {                                 // Every one is closed now.
        var ed = nearestEmergencyDepartmentFor([careSetting]);
        if (ed !== null) {
          return { row: ed, isEmergencyFallback: true };     // The ED instead.
        }
      }
      return list.length > 0 ? { row: list[0], isEmergencyFallback: false } : null;
    }

    /**
     * The site under "Cannot reach the office?": the first open site from the
     * given care settings; if none is open, the first one on the list.
     */
    function nearestOpen(careSettings) {
      if (!listsSites()) {                                   // Outside the city's area.
        return null;
      }
      var list = sortedRows(careSettings, true, null);
      for (var i = 0; i < list.length; i++) {
        if (!list[i].isClosedNow) {
          return list[i];
        }
      }
      return list.length > 0 ? list[0] : null;
    }

    return {
      origin: origin,
      listsSites: listsSites,
      usesCityCenter: usesCityCenter,
      sortedRows: sortedRows,
      rows: rows,
      allClosed: allClosed,
      nearestEmergencyDepartment: nearestEmergencyDepartment,
      goNowNearest: goNowNearest,
      nearestOpen: nearestOpen
    };
  }

  // ---- Caregiver ZIP code (Swift: CaregiverLocation.swift) -------------------

  /**
   * True if a five-digit ZIP code is a real United States ZIP code, read from
   * the compact list in data/zips.json: one bit per number from 00000 to
   * 99999, packed into bytes and written as base64.
   */
  function isKnownZip(zipData, zip) {
    var bytes = zipData._validBytes;                         // Decoded once, on first use.
    if (!bytes) {
      bytes = decodeBase64(zipData.validZipBitmap);
      zipData._validBytes = bytes;
    }
    var n = parseInt(zip, 10);                               // 0 to 99999.
    return (bytes[n >> 3] & (1 << (n & 7))) !== 0;           // Is that number's bit set?
  }

  /** Turns base64 text into an array of byte values, in the browser or in Node. */
  function decodeBase64(text) {
    if (typeof atob === "function") {                        // Browsers and Node 16+.
      var binary = atob(text);
      var out = new Uint8Array(binary.length);
      for (var i = 0; i < binary.length; i++) {
        out[i] = binary.charCodeAt(i);
      }
      return out;
    }
    return new Uint8Array(Buffer.from(text, "base64"));      // Older Node.
  }

  /**
   * Where the site lists start from. (Swift: CaregiverLocation.searchOrigin)
   *   - No ZIP code (the user is the hurt person, or chose "With me"): the
   *     city center. (The app would use the phone's location; the web never
   *     asks for it.)
   *   - A ZIP code whose middle is within 40 miles of the city center: that point.
   *   - A real ZIP code farther away: not covered.
   *   - Not a real ZIP code: not found.
   */
  function searchOrigin(zipCode, zipData, table) {
    if (zipCode === null || zipCode === undefined) {         // No ZIP code asked for.
      return { kind: "center" };
    }
    var point = has(zipData.zips, zipCode)                   // In the nearby list?
      ? { lat: zipData.zips[zipCode][0], lng: zipData.zips[zipCode][1] }
      : null;
    if (point === null) {                                    // Not within 150 miles of the city.
      return isKnownZip(zipData, zipCode) ? { kind: "notCovered" } : { kind: "zipNotFound" };
    }
    if (milesBetween(point, tableCenter(table)) <= ZIP_COVERAGE_MILES) { // Inside the city's area.
      return { kind: "zip", point: point };
    }
    return { kind: "notCovered" };                           // A real ZIP code, too far away.
  }

  /**
   * WEB VERSION ONLY. For each site the table gives no coordinates, the middle
   * of the ZIP code at the end of its address, if data/zips.json has it. The
   * app looks these addresses up with Apple Maps while online; the web makes
   * no outside request, so it uses this rough point to ORDER the site and
   * shows no distance for it.
   */
  function approximateSitePoints(table, zipData) {
    var points = {};
    table.sites.forEach(function (site) {
      if (typeof site.lat === "number" && typeof site.lng === "number") {
        return;                                              // The table has real coordinates.
      }
      var match = /\b[A-Z]{2} (\d{5})\b/.exec(site.address); // "... OK 73112".
      if (match && has(zipData.zips, match[1])) {
        points[site.id] = { lat: zipData.zips[match[1]][0], lng: zipData.zips[match[1]][1] };
      }
    });
    return points;
  }

  // ==========================================================================
  // 4. THE RESULT CONTENT  (Swift: ResultContent.swift, ResultView.swift)
  // ==========================================================================

  /** True if the already-treated branch fired an item below Level 1. */
  function isTreatedLevel2(protocol, result) {
    return result.level !== MOST_URGENT_LEVEL &&
      protocol.alreadyTreatedBranch.questions.some(function (q) { return q.id === result.triggeredBy; });
  }

  /** True if the already-treated branch ended with nothing fired. */
  function isTreatedRoutine(result) {
    return result.triggeredBy === TREATED_ROUTINE_TRIGGER;
  }

  /** True for any result reached through the already-treated branch. */
  function isTreated(protocol, result) {
    return isTreatedRoutine(result) ||
      protocol.alreadyTreatedBranch.questions.some(function (q) { return q.id === result.triggeredBy; });
  }

  /** Level 1 keeps the screen short. Every other section is for Levels 2 to 4. */
  function showsFullResult(result) {
    return result.level !== MOST_URGENT_LEVEL;
  }

  /** The large headline. The treated branch has its own headlines. */
  function headline(protocol, result) {
    var proxy = result.who === "other";
    var branch = protocol.alreadyTreatedBranch;
    if (isTreatedRoutine(result)) {                          // Call the office.
      return proxy ? branch.noneFiredHeadlineProxy : branch.noneFiredHeadline;
    }
    if (isTreatedLevel2(protocol, result)) {                 // Call the office today.
      return proxy ? branch.level2Override.headlineProxy : branch.level2Override.headline;
    }
    var level = levelDefinition(protocol, result.level);
    if (!level) { return ""; }
    return proxy ? level.userHeadlineProxy : level.userHeadline;
  }

  /** The short line under the headline. */
  function bodyLine(protocol, result) {
    var proxy = result.who === "other";
    var branch = protocol.alreadyTreatedBranch;
    if (isTreatedRoutine(result)) {                          // Call the office.
      return branch.noneFiredBody;
    }
    if (isTreatedLevel2(protocol, result)) {                 // Call first, then urgent care.
      return proxy ? branch.level2Override.bodyProxy : branch.level2Override.body;
    }
    var level = levelDefinition(protocol, result.level);
    if (!level) { return ""; }
    return proxy ? level.userBodyProxy : level.userBody;
  }

  /**
   * The first self-care gate question answered NO, read from the trail
   * ("sc2: NO"), or null if every gate answer was YES.
   */
  function firstGateNo(protocol, result) {
    var gateIds = protocol.selfCareGate.questions.map(function (q) { return q.id; });
    for (var i = 0; i < result.trail.length; i++) {
      var parts = result.trail[i].split(": ");
      if (parts.length === 2 && gateIds.indexOf(parts[0]) !== -1 && parts[1] === "NO") {
        return parts[0];
      }
    }
    return null;
  }

  /**
   * "Because ..." from whyPrefix and the trigger's why text, ending in a
   * period. Null if there is nothing to say. (Swift: whyLine)
   *
   * December 2, 2026 decision: the line shows at every level, Level 1
   * included. The emergency shortcut has no trigger, so it shows no line.
   */
  function whyLine(protocol, result) {
    if (result.triggeredBy === SHORTCUT_TRIGGER) {           // The emergency card: no line.
      return null;
    }
    var level = levelDefinition(protocol, result.level);
    if (!level) { return null; }
    var other = result.who === "other";                      // Answering for someone else.
    var id = result.triggeredBy;                             // The rule that fired.
    var text = null;                                         // The words after "Because".
    var q = find(protocol.questions, id);                    // A main question?
    var t = find(protocol.alreadyTreatedBranch.questions, id); // t01 to t05?
    var gateNo = id === GATE_TRIGGER ? firstGateNo(protocol, result) : null;
    var table = other ? protocol.whyTextsProxy : protocol.whyTexts;
    if (q) {
      var withModifier = get(q, other ? "whyTextProxyWithModifier" : "whyTextWithModifier", null);
      if (result.triggerModifier && withModifier && has(withModifier, result.triggerModifier)) {
        text = withModifier[result.triggerModifier];         // "... and you have diabetes".
      } else {
        text = other ? q.whyTextProxy : q.whyText;           // The usual reason.
      }
    } else if (t) {
      text = other ? t.whyTextProxy : t.whyText;
    } else if (gateNo !== null) {                            // The gate set Level 3 (any NO):
      text = get(get(table, "selfCareGateNo", {}), gateNo, null); // name the answer that caused it.
    } else {                                                 // A rule that is not a question.
      var entry = get(table, id, null);                      // Level 4 keeps selfCareGate.
      text = typeof entry === "string" ? entry : null;
    }
    if (!text) {                                             // Nothing to say.
      return null;
    }
    return level.whyPrefix + " " + text + ".";
  }

  /** The item with this id in a list, or null. */
  function find(list, id) {
    for (var i = 0; i < list.length; i++) {
      if (list[i].id === id) {
        return list[i];
      }
    }
    return null;
  }

  /** Joins places with a final "or": "A", "A or B", "A, B, or C". */
  function listPhrase(items) {
    if (items.length <= 1) { return items[0] || ""; }
    if (items.length === 2) { return items[0] + " or " + items[1]; }
    return items.slice(0, -1).join(", ") + ", or " + items[items.length - 1];
  }

  /** "an urgent care" becomes "An urgent care". */
  function capitalizingFirst(text) {
    return text.length === 0 ? text : text.charAt(0).toUpperCase() + text.slice(1);
  }

  /** The lines of the "Where to go" block. (Swift: whereToGoLines) */
  function whereToGoLines(protocol, result) {
    var copy = protocol.whereToGo;
    var proxy = result.who === "other";
    if (result.level === MOST_URGENT_LEVEL) {                // Level 1.
      return [copy.level1];
    }
    if (result.level === 4) {                                // Home care.
      return [proxy ? copy.level4Proxy : copy.level4];
    }
    var settings = careSettingsForLevel(protocol, result.level, result.injuryType); // Levels 2 and 3.
    var names = [];
    settings.forEach(function (id) {
      var setting = get(protocol.careSettings, id, null);
      if (setting && setting.labelShort) {
        names.push(setting.labelShort);                      // "an urgent care".
      }
    });
    var phrase = listPhrase(names);
    var first = copy.prefix === "" ? capitalizingFirst(phrase) + "." : copy.prefix + " " + phrase + ".";
    return [first, proxy ? copy.anyOneWorksProxy : copy.anyOneWorks];
  }

  /** The key of the go-now list shown: "treated", or the injury type, or "unsure". */
  function goNowListKey(protocol, result) {
    var table = protocol.careAdvice.goNowByTypeV2;
    if (isTreated(protocol, result) && Array.isArray(table.treated)) {
      return "treated";                                      // Stitches, cast, or surgery.
    }
    return Array.isArray(table[result.injuryType]) ? result.injuryType : "unsure";
  }

  /** The go-now items grouped by care setting, in file order. (Swift: goNowGroups) */
  function goNowGroups(protocol, result) {
    var table = protocol.careAdvice.goNowByTypeV2;
    var proxy = result.who === "other";
    var items = table[goNowListKey(protocol, result)] || [];
    var order = [];                                          // Settings in first-seen order.
    var bySetting = {};                                      // Setting -> its items.
    items.forEach(function (item) {
      if (!has(bySetting, item.careSetting)) {
        order.push(item.careSetting);
        bySetting[item.careSetting] = [];
      }
      bySetting[item.careSetting].push(item);
    });
    return order.map(function (setting) {
      var group = bySetting[setting];
      var fallback = group.length > 0 ? (proxy ? group[0].whereProxy : group[0].where) : "";
      return {
        careSetting: setting,
        heading: get(table.groupHeadings, setting, fallback), // "Urgent care today if:"
        signs: group.map(function (item) { return proxy ? item.signProxy : item.sign; })
      };
    });
  }

  /** The line above the go-now list. v0.6.3: a list may have its own intro. */
  function goNowIntro(protocol, result) {
    var table = protocol.careAdvice.goNowByTypeV2;
    var proxy = result.who === "other";
    var own = get(get(table, "introByType", {}), goNowListKey(protocol, result), null);
    if (own && typeof own === "object") {                    // This list has its own intro.
      return proxy ? own.introProxy : own.intro;
    }
    return proxy ? table.introProxy : table.intro;           // The table-wide intro.
  }

  /** At most three advice items for the level. (Swift: adviceLines) */
  function adviceLines(protocol, result) {
    var advice = protocol.careAdvice;
    var lines;
    if (isTreated(protocol, result)) {                       // Already under a doctor's care.
      lines = result.who === "other" ? advice.treatedLevel2Proxy : advice.treatedLevel2;
    } else if (result.level === 1) {
      lines = advice.level1FirstAid;
    } else if (result.level === 2) {
      lines = result.skinWound ? advice.level2Wound : advice.level2FirstAid;
    } else if (result.level === 3) {
      lines = result.skinWound ? advice.level3Wound : advice.level3Interim;
    } else {
      lines = result.skinWound ? advice.level4Wound : advice.level4;
    }
    return lines.slice(0, 3);                                // Three at most.
  }

  /** The question text for an id, in the wording the user saw, or null. */
  function questionText(protocol, id, proxy) {
    var q = find(protocol.questions, id) || find(protocol.selfCareGate.questions, id) ||
            find(protocol.alreadyTreatedBranch.questions, id);
    if (!q) {
      var early = earlyModifiers(protocol);                  // v0.6.3: diabetes, asked before the gate.
      q = find(early, id);
    }
    if (!q) {
      return null;                                           // A rule line.
    }
    return proxy ? q.textProxy : q.text;
  }

  /**
   * The rows for "Why this result": every engine trail line, with the
   * question text beside it, then every risk modifier the user answered on
   * the modifier screen. (Swift: trailRows)
   */
  function trailRows(protocol, copy, result, modifierAnswers) {
    var proxy = result.who === "other";
    var rows = [];
    result.trail.forEach(function (line) {
      var parts = line.split(": ");                          // "id: YES" has two parts.
      var text = parts.length === 2 ? questionText(protocol, parts[0], proxy) : null;
      if (text === null) {                                   // A rule line.
        rows.push({ title: line, answer: null, raw: line });
        return;
      }
      var gate = find(protocol.selfCareGate.questions, parts[0]);
      var answer;
      if (gate && !gateQuestionApplies(gate, result.injuryType)) {
        answer = copy.doesNotApply;                          // sc4 was not asked.
      } else {
        answer = parts[1].indexOf("YES") === 0 ? copy.yes : copy.no;
      }
      rows.push({ title: text, answer: answer, raw: line });
    });
    modifierScreenQuestions(protocol).forEach(function (modifier) { // Each modifier on the screen,
      if (has(modifierAnswers, modifier.id)) {               // only those answered.
        var yes = modifierAnswers[modifier.id];
        rows.push({ title: proxy ? modifier.textProxy : modifier.text,
                    answer: yes ? copy.yes : copy.no,
                    raw: modifier.id + ": " + yesNo(yes) });
      }
    });
    return rows;
  }

  /** The tel: link for a site's phone number: digits only. (Swift: phoneURL) */
  function siteTelHref(phone) {
    return "tel:" + String(phone).replace(/[^0-9]/g, "");
  }

  /**
   * The tel: link for a number as the protocol writes it. An extension
   * ("1-800-349-7026, ext. 6542") is dialed after a pause (the comma).
   * (Swift: notifyDialURL)
   */
  function notifyTelHref(phone) {
    var parts = String(phone).toLowerCase().split("ext");
    var main = parts[0].replace(/[^0-9]/g, "");
    if (main === "") { return null; }
    var ext = parts.length > 1 ? parts[1].replace(/[^0-9]/g, "") : "";
    return "tel:" + main + (ext === "" ? "" : "," + ext);
  }

  /**
   * Everything the result screen shows, top to bottom, as plain data. The page
   * only draws this; it makes no choices of its own.
   *
   * options:
   *   modifierAnswers  the risk modifier answers, for "Why this result"
   *   region           the body region, for filtering sites
   *   origin           from searchOrigin()
   *   now              the moment the result was first shown (a Date)
   *   coverageGroup    "va", "tribal", or null (tapped on the result screen)
   *   sortPoints       from approximateSitePoints()
   */
  function buildResult(protocol, copy, table, result, options) {
    var proxy = result.who === "other";                      // Caregiver wording.
    var full = showsFullResult(result);                      // Levels 2 to 4.
    var level = levelDefinition(protocol, result.level);     // The level's definition.
    var treated = isTreated(protocol, result);               // Through the treated branch.
    var group = options.coverageGroup || null;               // The coverage group tapped.
    var model = createSitesModel(table, result.triggeredBy, options.region || "", options.origin,
                                 options.now, options.sortPoints);
    var careSettings = careSettingsForResult(protocol, result); // Primary first.
    var siteSettings = careSettings.filter(function (id) { return id !== "treating_provider"; });
    var view = {};                                           // What the page will draw.

    // ---- The band ----------------------------------------------------------
    view.prototypeNotice = copy.prototypeNotice;             // Slim band at the very top.
    view.level = result.level;                               // Picks the band color.
    view.headline = headline(protocol, result);              // 1. Headline.
    view.body = bodyLine(protocol, result);                  //    Its short line.
    view.whyLine = whyLine(protocol, result);                // 2. "Because ..." (every level).

    // ---- "Where to go": the kind of place, before any site ------------------
    // Not on treated results below Level 1, which have their own office block.
    view.whereToGo = !(treated && full)
      ? { heading: copy.whereToGoHeading, lines: whereToGoLines(protocol, result) }
      : null;

    // ---- 3. The treating office, "Cannot reach the office?", the site list ---
    // WEB VERSION: the app's "Find their number in Contacts" button cannot
    // exist on the web, so only the hint line shows.
    view.treatingProvider = careSettings.indexOf("treating_provider") !== -1
      ? { hint: proxy ? copy.officePhoneHintProxy : copy.officePhoneHint }
      : null;
    view.unreachable = null;
    if (treated && full) {                                   // Not at Level 1.
      var unreachable = protocol.careAdvice.treatedUnreachable;
      view.unreachable = {
        heading: unreachable.heading,                        // "Cannot reach the office?"
        body: proxy ? unreachable.bodyProxy : unreachable.body,
        site: model.nearestOpen(unreachable.careSettings)    // The nearest open urgent care.
      };
    }
    var hasMainList = !!level && level.siteLookup !== "none" && siteSettings.length > 0;
    var mainSiteId = null;                                   // The "go here" card, if one is shown.
    view.main = null;
    if (hasMainList && model.listsSites()) {                 // The usual case.
      var rows = model.rows(level, siteSettings, group);
      var shown = level.id === 1 ? rows.length : 1;          // Level 1 shows every row it has.
      var ed = model.nearestEmergencyDepartment(level, siteSettings, group);
      mainSiteId = rows.length > 0 ? rows[0].site.id : null;
      view.main = {
        kind: "sites",
        call911: level.id === 1,                             // Level 1 only.
        emptyText: rows.length === 0 ? copy.sitesEmpty : null,
        allClosedNotice: model.allClosed(rows) ? copy.allClosedNotice : null,
        shown: rows.slice(0, shown),                         // The one to go to.
        more: rows.slice(shown),                             // Behind "More places".
        nearestEd: ed ? { label: copy.nearestEdLabel, row: ed } : null,
        distanceNote: model.usesCityCenter() && rows.length > 0 ? copy.distanceFromCenterNote : null
      };
    } else if (hasMainList) {                                // The ZIP code is too far away, or unknown.
      var setting = get(protocol.careSettings, siteSettings[0], null);
      view.main = {
        kind: "notCovered",
        call911: level.id === 1,
        careSettingLabel: setting ? setting.label : null,    // For example "Urgent care".
        message: options.origin.kind === "zipNotFound" ? copy.zipNotFound : copy.zipNotCovered,
        messageId: options.origin.kind === "zipNotFound" ? "zipNotFound" : "zipNotCovered"
      };
    }

    // ---- 4. "Get seen right away if:" ----------------------------------------
    view.goNow = null;
    if (full) {
      view.goNow = {
        heading: copy.goNowHeading,
        intro: goNowIntro(protocol, result),
        groups: goNowGroups(protocol, result).map(function (g) {
          var nearest = model.goNowNearest(g.careSetting);   // Null outside the area.
          var card = null;
          if (nearest !== null) {
            var same = nearest.row.site.id === mainSiteId;   // Already shown above.
            card = {
              notice: nearest.isEmergencyFallback ? copy.allClosedNotice : null,
              sameAsAbove: same ? copy.sameAsAbove : null,
              label: nearest.isEmergencyFallback ? copy.nearestEdLabel : copy.goNowNearest,
              row: same ? null : nearest.row
            };
          }
          return { heading: g.heading, signs: g.signs, nearest: card };
        })
      };
    }

    // ---- Coverage (every level): VA or tribal health ---------------------------
    view.coverage = null;
    var coverage = get(protocol, "coverageGroups", null);
    if (coverage) {
      var details = null;
      var selected = group ? find(coverage.groups, group) : null;
      if (selected) {
        var lines = [get(selected.rules, String(result.level), null), selected.otherInsurance]
          .filter(function (line) { return !!line; });
        var notifyHeading = null, notifyLines = [];
        if (result.level === 1) {                            // Who to call within 72 hours.
          if (Array.isArray(selected.notifyLines) && selected.notifyLines.length > 0) {
            notifyHeading = copy.coverageNotifyHeading;      // Tribal: several offices.
            notifyLines = selected.notifyLines;
          } else if (selected.notifyPhone) {                 // VA: one number.
            notifyLines = [{ name: selected.label, phone: selected.notifyPhone }];
          }
        }
        details = {
          lines: lines,
          notifyHeading: notifyHeading,
          notifyLines: notifyLines.map(function (line) {
            return { name: line.name, phone: line.phone, href: notifyTelHref(line.phone) };
          }).filter(function (line) { return line.href !== null; })
        };
      }
      view.coverage = {
        prompt: proxy ? coverage.promptProxy : coverage.prompt,
        groups: coverage.groups.map(function (g) {
          return { id: g.id, label: g.label, selected: g.id === group };
        }),
        details: details
      };
    }

    // ---- 5. Likely injury, 6. care advice, 8. closing line (not at Level 1) ----
    view.injury = null;
    view.advice = null;
    view.closingLine = null;
    if (full) {
      var category = find(protocol.injuryCategories.list, result.injuryHint);
      view.injury = {
        heading: copy.injuryHeading,
        label: category ? category.label : "",
        sentence: protocol.injuryCategories.fixedSentence
      };
      view.advice = { heading: copy.adviceHeading, lines: adviceLines(protocol, result) };
      view.closingLine = proxy ? protocol.careAdvice.closingLineProxy : protocol.careAdvice.closingLine;
    }

    // ---- 9. Why this result, 10. the disclaimer --------------------------------
    view.why = {
      heading: copy.whyHeading,
      rows: trailRows(protocol, copy, result, options.modifierAnswers || {})
    };
    view.disclaimer = protocol.disclaimer.result;            // Never resultWithPhoto on the web.
    return view;
  }

  // ==========================================================================
  // What the page and the tests may use.
  // ==========================================================================

  return {
    // Engine.
    triage: triage,
    questionApplies: questionApplies,
    gateQuestionApplies: gateQuestionApplies,
    levelForYes: levelForYes,
    careSettingsForLevel: careSettingsForLevel,
    careSettingsForResult: careSettingsForResult,
    fires: fires,
    skipReason: skipReason,
    // Flow.
    createFlow: createFlow,
    isValidZipCode: isValidZipCode,
    modifierScreenQuestions: modifierScreenQuestions,
    regionsFor: regionsFor,
    regionLabel: regionLabel,
    WHERE_WITH_ME: WHERE_WITH_ME,
    WHERE_ELSEWHERE: WHERE_ELSEWHERE,
    // Sites.
    milesBetween: milesBetween,
    hoursStatus: hoursStatus,
    parseHoursPiece: parseHoursPiece,
    clockIn: clockIn,
    eligibleSites: eligibleSites,
    createSitesModel: createSitesModel,
    searchOrigin: searchOrigin,
    isKnownZip: isKnownZip,
    approximateSitePoints: approximateSitePoints,
    ZIP_COVERAGE_MILES: ZIP_COVERAGE_MILES,
    // Result content.
    buildResult: buildResult,
    whyLine: whyLine,
    headline: headline,
    whereToGoLines: whereToGoLines,
    goNowGroups: goNowGroups,
    adviceLines: adviceLines,
    trailRows: trailRows,
    siteTelHref: siteTelHref,
    notifyTelHref: notifyTelHref
  };
});
