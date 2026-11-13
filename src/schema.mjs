/**
 * Strict schema validation and cross-decision boolean/SAT constraint solver for .xspec.mdx.
 */

import { parseConstraintExpr, resolveXspecSatState } from "./sat-solver.mjs";

const ID_PATTERN = /^[a-z][a-z0-9_]*$/;

/**
 * @typedef {Object} XspecOptionSpec
 * @property {string} label
 * @property {string} summary
 * @property {string[]} pros
 * @property {string[]} cons
 * @property {Record<string, string>} tokens
 * @property {Record<string, string>} implies
 * @property {Record<string, string[]>} disables
 */

/**
 * @typedef {Object} XspecDecisionSpec
 * @property {string} label
 * @property {string} category
 * @property {"open" | "locked"} status
 * @property {string | null} selected
 * @property {string} rationale
 * @property {Record<string, XspecOptionSpec>} options
 */

/**
 * @typedef {Object} ValidatedXspecMetadata
 * @property {string} title
 * @property {string} version
 * @property {Record<string, XspecDecisionSpec>} decisions
 * @property {string[]} constraints
 */

/**
 * @typedef {Object} ResolvedDecisionState
 * @property {Record<string, string | null>} effectiveSelections
 * @property {Record<string, Array<{ sourceDecisionId: string, sourceOptionId: string, targetOptionId: string }>>} impliedBy
 * @property {Record<string, Record<string, Array<{ sourceDecisionId: string, sourceOptionId: string }>>>} disabledOptions
 * @property {string[]} conflicts
 * @property {Record<string, string[]>} decisionConflicts
 * @property {boolean} isSatisfiable
 * @property {Record<string, string> | null} validCompletion
 */

/**
 * Checks whether a value is a non-null plain object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates that a string array is non-empty and contains only non-empty strings.
 * @param {unknown} value
 * @param {string} contextLabel
 * @returns {string[]}
 */
function requireNonEmptyStringList(value, contextLabel) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError(`CRITICAL: ${contextLabel} must be a non-empty array of strings.`);
  }
  return value.map((entry, idx) => {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new TypeError(
        `CRITICAL: ${contextLabel}[${idx}] must be a non-empty string.`
      );
    }
    return entry.trim();
  });
}

/**
 * Validates `.xspec.mdx` frontmatter metadata and cross-decision references.
 * @param {unknown} rawMetadata
 * @returns {ValidatedXspecMetadata}
 */
export function validateXspecMetadata(rawMetadata) {
  if (!isPlainObject(rawMetadata)) {
    throw new TypeError("CRITICAL: metadata must be a non-null plain object.");
  }

  if (typeof rawMetadata.title !== "string" || !rawMetadata.title.trim()) {
    throw new TypeError("CRITICAL: metadata.title must be a non-empty string.");
  }

  let version = "0.1.0";
  if (rawMetadata.version !== undefined) {
    if (typeof rawMetadata.version !== "string" || !rawMetadata.version.trim()) {
      throw new TypeError("CRITICAL: metadata.version must be a non-empty string when provided.");
    }
    version = rawMetadata.version.trim();
  }

  if (!isPlainObject(rawMetadata.decisions)) {
    throw new TypeError("CRITICAL: metadata.decisions must be a plain object mapping decision IDs to specs.");
  }

  /** @type {Record<string, XspecDecisionSpec>} */
  const decisions = {};

  for (const [decisionId, rawDecision] of Object.entries(rawMetadata.decisions)) {
    if (!ID_PATTERN.test(decisionId)) {
      throw new Error(
        `CRITICAL: Invalid decision ID '${decisionId}'; must match ${ID_PATTERN}.`
      );
    }
    if (!isPlainObject(rawDecision)) {
      throw new TypeError(`CRITICAL: decisions.${decisionId} must be a plain object.`);
    }
    if (typeof rawDecision.label !== "string" || !rawDecision.label.trim()) {
      throw new TypeError(`CRITICAL: decisions.${decisionId}.label must be a non-empty string.`);
    }

    let category = "Architecture";
    if (rawDecision.category !== undefined) {
      if (typeof rawDecision.category !== "string" || !rawDecision.category.trim()) {
        throw new TypeError(
          `CRITICAL: decisions.${decisionId}.category must be a non-empty string when provided.`
        );
      }
      category = rawDecision.category.trim();
    }

    if (rawDecision.status !== "open" && rawDecision.status !== "locked") {
      throw new Error(
        `CRITICAL: decisions.${decisionId}.status must be 'open' or 'locked' (got '${String(rawDecision.status)}').`
      );
    }

    let rationale = "";
    if (rawDecision.rationale !== undefined) {
      if (typeof rawDecision.rationale !== "string") {
        throw new TypeError(`CRITICAL: decisions.${decisionId}.rationale must be a string when provided.`);
      }
      rationale = rawDecision.rationale;
    }

    if (!isPlainObject(rawDecision.options)) {
      throw new TypeError(`CRITICAL: decisions.${decisionId}.options must be a plain object.`);
    }
    const optionEntries = Object.entries(rawDecision.options);
    if (optionEntries.length < 2) {
      throw new Error(
        `CRITICAL: decisions.${decisionId}.options must define at least 2 options (found ${optionEntries.length}).`
      );
    }

    /** @type {Record<string, XspecOptionSpec>} */
    const options = {};
    for (const [optionId, rawOption] of optionEntries) {
      if (!ID_PATTERN.test(optionId)) {
        throw new Error(
          `CRITICAL: Invalid option ID '${decisionId}.${optionId}'; must match ${ID_PATTERN}.`
        );
      }
      if (!isPlainObject(rawOption)) {
        throw new TypeError(
          `CRITICAL: decisions.${decisionId}.options.${optionId} must be a plain object.`
        );
      }
      if (typeof rawOption.label !== "string" || !rawOption.label.trim()) {
        throw new TypeError(
          `CRITICAL: decisions.${decisionId}.options.${optionId}.label must be a non-empty string.`
        );
      }

      let summary = "";
      if (rawOption.summary !== undefined) {
        if (typeof rawOption.summary !== "string") {
          throw new TypeError(
            `CRITICAL: decisions.${decisionId}.options.${optionId}.summary must be a string.`
          );
        }
        summary = rawOption.summary.trim();
      }

      const pros = requireNonEmptyStringList(
        rawOption.pros,
        `decisions.${decisionId}.options.${optionId}.pros`
      );
      const cons = requireNonEmptyStringList(
        rawOption.cons,
        `decisions.${decisionId}.options.${optionId}.cons`
      );

      /** @type {Record<string, string>} */
      const tokens = {};
      if (rawOption.tokens !== undefined) {
        if (!isPlainObject(rawOption.tokens)) {
          throw new TypeError(
            `CRITICAL: decisions.${decisionId}.options.${optionId}.tokens must be a plain object.`
          );
        }
        for (const [tokenKey, tokenVal] of Object.entries(rawOption.tokens)) {
          if (typeof tokenVal !== "string" || !tokenVal.trim()) {
            throw new TypeError(
              `CRITICAL: decisions.${decisionId}.options.${optionId}.tokens.${tokenKey} must be a non-empty string.`
            );
          }
          tokens[tokenKey] = tokenVal;
        }
      }

      /** @type {Record<string, string>} */
      const implies = {};
      if (rawOption.implies !== undefined) {
        if (!isPlainObject(rawOption.implies)) {
          throw new TypeError(
            `CRITICAL: decisions.${decisionId}.options.${optionId}.implies must be a plain object.`
          );
        }
        for (const [targetId, targetOpt] of Object.entries(rawOption.implies)) {
          if (typeof targetOpt !== "string" || !targetOpt.trim()) {
            throw new TypeError(
              `CRITICAL: decisions.${decisionId}.options.${optionId}.implies.${targetId} must be a non-empty option ID string.`
            );
          }
          implies[targetId] = targetOpt.trim();
        }
      }

      /** @type {Record<string, string[]>} */
      const disables = {};
      if (rawOption.disables !== undefined) {
        if (!isPlainObject(rawOption.disables)) {
          throw new TypeError(
            `CRITICAL: decisions.${decisionId}.options.${optionId}.disables must be a plain object.`
          );
        }
        for (const [targetId, disabledList] of Object.entries(rawOption.disables)) {
          disables[targetId] = requireNonEmptyStringList(
            disabledList,
            `decisions.${decisionId}.options.${optionId}.disables.${targetId}`
          );
        }
      }

      options[optionId] = {
        label: rawOption.label.trim(),
        summary,
        pros,
        cons,
        tokens,
        implies,
        disables,
      };
    }

    /** @type {string | null} */
    let selected = null;
    if (rawDecision.selected !== undefined && rawDecision.selected !== null) {
      if (typeof rawDecision.selected !== "string" || !rawDecision.selected.trim()) {
        throw new TypeError(
          `CRITICAL: decisions.${decisionId}.selected must be null or a valid option ID string.`
        );
      }
      if (!Object.prototype.hasOwnProperty.call(options, rawDecision.selected)) {
        throw new Error(
          `CRITICAL: decisions.${decisionId}.selected ('${rawDecision.selected}') is not a defined option in [${Object.keys(options).join(", ")}].`
        );
      }
      selected = rawDecision.selected;
    }

    if (rawDecision.status === "locked" && selected === null) {
      throw new Error(
        `CRITICAL: decisions.${decisionId} has status 'locked' but selected is null.`
      );
    }

    decisions[decisionId] = {
      label: rawDecision.label.trim(),
      category,
      status: rawDecision.status,
      selected,
      rationale,
      options,
    };
  }

  // Cross-decision reference validation for implies / disables
  for (const [decisionId, decision] of Object.entries(decisions)) {
    for (const [optionId, option] of Object.entries(decision.options)) {
      for (const [targetDecisionId, targetOptionId] of Object.entries(option.implies)) {
        if (targetDecisionId === decisionId) {
          throw new Error(
            `CRITICAL: decisions.${decisionId}.options.${optionId}.implies cannot reference itself.`
          );
        }
        const targetDecision = decisions[targetDecisionId];
        if (!targetDecision) {
          throw new Error(
            `CRITICAL: decisions.${decisionId}.options.${optionId}.implies references unknown decision '${targetDecisionId}'.`
          );
        }
        if (!Object.prototype.hasOwnProperty.call(targetDecision.options, targetOptionId)) {
          throw new Error(
            `CRITICAL: decisions.${decisionId}.options.${optionId}.implies['${targetDecisionId}'] references unknown option '${targetOptionId}'.`
          );
        }
      }

      for (const [targetDecisionId, targetOptionIds] of Object.entries(option.disables)) {
        if (targetDecisionId === decisionId) {
          throw new Error(
            `CRITICAL: decisions.${decisionId}.options.${optionId}.disables cannot reference itself.`
          );
        }
        const targetDecision = decisions[targetDecisionId];
        if (!targetDecision) {
          throw new Error(
            `CRITICAL: decisions.${decisionId}.options.${optionId}.disables references unknown decision '${targetDecisionId}'.`
          );
        }
        for (const disabledOptId of targetOptionIds) {
          if (!Object.prototype.hasOwnProperty.call(targetDecision.options, disabledOptId)) {
            throw new Error(
              `CRITICAL: decisions.${decisionId}.options.${optionId}.disables['${targetDecisionId}'] references unknown option '${disabledOptId}'.`
            );
          }
        }
      }
    }
  }

  /** @type {string[]} */
  const constraints = [];
  if (rawMetadata.constraints !== undefined) {
    if (!Array.isArray(rawMetadata.constraints)) {
      throw new TypeError("CRITICAL: metadata.constraints must be an array of boolean expression strings.");
    }
    for (let i = 0; i < rawMetadata.constraints.length; i += 1) {
      const expr = rawMetadata.constraints[i];
      if (typeof expr !== "string" || !expr.trim()) {
        throw new TypeError(`CRITICAL: metadata.constraints[${i}] must be a non-empty string.`);
      }
      parseConstraintExpr(expr.trim(), decisions);
      constraints.push(expr.trim());
    }
  }

  return {
    title: rawMetadata.title.trim(),
    version,
    decisions,
    constraints,
  };
}

/**
 * Resolves effective selections, SAT implications, symmetric lock-aware conflicts, and completions.
 * @param {ValidatedXspecMetadata} metadata
 * @param {Record<string, string | null>} [overrides={}]
 * @returns {ResolvedDecisionState}
 */
export function resolveDecisionState(metadata, overrides = {}) {
  const validated = validateXspecMetadata(metadata);
  if (!isPlainObject(overrides)) {
    throw new TypeError("CRITICAL: overrides must be a plain object mapping decision IDs to option IDs or null.");
  }

  for (const [decisionId, overrideOption] of Object.entries(overrides)) {
    const decision = validated.decisions[decisionId];
    if (!decision) {
      throw new Error(`CRITICAL: Override references unknown decision '${decisionId}'.`);
    }
    if (overrideOption !== null && typeof overrideOption !== "string") {
      throw new TypeError(
        `CRITICAL: Override for '${decisionId}' must be a valid option ID string or null.`
      );
    }
    if (
      typeof overrideOption === "string" &&
      !Object.prototype.hasOwnProperty.call(decision.options, overrideOption)
    ) {
      throw new Error(
        `CRITICAL: Override for '${decisionId}' references unknown option '${overrideOption}'.`
      );
    }
  }

  return resolveXspecSatState(validated, overrides);
}
