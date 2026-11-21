/**
 * Strict schema validation and cross-decision boolean/SAT constraint solver for .mdo and .opt.md.
 */

import { parseConstraintExpr, resolveMdoSatState } from "./sat-solver.mjs";

const ID_PATTERN = /^[a-z][a-z0-9_]*$/;

/**
 * @typedef {number | string | boolean} MdoAttributeValue
 */

/**
 * @typedef {Object} MdoOptionConfig
 * @property {string} label
 * @property {string} summary
 * @property {string[]} details
 * @property {string[]} pros
 * @property {string[]} cons
 * @property {Record<string, MdoAttributeValue>} [attributes]
 */

/**
 * @typedef {Object} MdoDecisionConfig
 * @property {string} label
 * @property {string} category
 * @property {"choice" | "boolean"} [type]
 * @property {"open" | "locked"} status
 * @property {string | null} selected
 * @property {string} rationale
 * @property {Record<string, number>} [confidence]
 * @property {Record<string, MdoOptionConfig>} options
 */

/**
 * @typedef {Object} ValidatedMdoMetadata
 * @property {string} title
 * @property {string} version
 * @property {Record<string, MdoDecisionConfig>} decisions
 * @property {string[]} constraints
 */

/**
 * @typedef {Object} ResolvedDecisionState
 * @property {Record<string, string | null>} effectiveSelections
 * @property {Record<string, string | null>} impliedSelections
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
 * Validates an optional array of non-empty strings, normalizing `undefined` and `[]` to `[]`.
 * @param {unknown} value
 * @param {string} contextLabel
 * @returns {string[]}
 */
function parseOptionalStringList(value, contextLabel) {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new TypeError(`CRITICAL: ${contextLabel} must be an array of strings when provided.`);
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
 * Validates an optional per-option `attributes` map (`Record<string, number | string | boolean>`).
 * @param {unknown} rawAttributes
 * @param {string} contextLabel
 * @returns {Record<string, MdoAttributeValue> | undefined}
 */
function parseOptionalOptionAttributes(rawAttributes, contextLabel) {
  if (rawAttributes === undefined) {
    return undefined;
  }
  if (!isPlainObject(rawAttributes)) {
    throw new TypeError(
      `CRITICAL: ${contextLabel} must be a plain object mapping attribute IDs to finite numbers, non-empty strings, or booleans.`
    );
  }
  /** @type {Record<string, MdoAttributeValue>} */
  const normalized = {};
  for (const [attrKey, attrVal] of Object.entries(rawAttributes)) {
    if (!ID_PATTERN.test(attrKey)) {
      throw new Error(
        `CRITICAL: Invalid attribute ID '${attrKey}' in ${contextLabel}; must match ${ID_PATTERN}.`
      );
    }
    if (typeof attrVal === "number") {
      if (!Number.isFinite(attrVal)) {
        throw new TypeError(
          `CRITICAL: ${contextLabel}.${attrKey} must be a finite number.`
        );
      }
      normalized[attrKey] = attrVal;
    } else if (typeof attrVal === "string") {
      if (!attrVal.trim()) {
        throw new TypeError(
          `CRITICAL: ${contextLabel}.${attrKey} must be a non-empty string.`
        );
      }
      normalized[attrKey] = attrVal.trim();
    } else if (typeof attrVal === "boolean") {
      normalized[attrKey] = attrVal;
    } else {
      throw new TypeError(
        `CRITICAL: ${contextLabel}.${attrKey} must be a finite number, non-empty string, or boolean.`
      );
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

/**
 * Validates an optional decision-level `confidence` weight map against defined options.
 * @param {unknown} rawConfidence
 * @param {Record<string, MdoOptionConfig>} options
 * @param {string} decisionId
 * @returns {Record<string, number> | undefined}
 */
function validateDecisionConfidence(rawConfidence, options, decisionId) {
  if (rawConfidence === undefined) {
    return undefined;
  }
  if (!isPlainObject(rawConfidence)) {
    throw new TypeError(
      `CRITICAL: decisions.${decisionId}.confidence must be a plain object mapping option IDs to non-negative numbers.`
    );
  }
  const optionIds = Object.keys(options);
  /** @type {Record<string, number>} */
  const normalized = {};
  for (const optId of optionIds) {
    normalized[optId] = 0;
  }

  let total = 0;
  for (const [optKey, rawWeight] of Object.entries(rawConfidence)) {
    if (!Object.prototype.hasOwnProperty.call(options, optKey)) {
      throw new Error(
        `CRITICAL: decisions.${decisionId}.confidence references unknown option '${optKey}' (expected one of [${optionIds.join(", ")}]).`
      );
    }
    if (typeof rawWeight !== "number" || !Number.isFinite(rawWeight) || rawWeight < 0) {
      throw new TypeError(
        `CRITICAL: decisions.${decisionId}.confidence.${optKey} must be a non-negative finite number.`
      );
    }
    normalized[optKey] = rawWeight;
    total += rawWeight;
  }

  if (total <= 0) {
    throw new Error(
      `CRITICAL: decisions.${decisionId}.confidence must assign a positive weight to at least one option.`
    );
  }

  return normalized;
}

/**
 * Computes rounded integer percentages (`0`–`100`) from a decision's `confidence` weights,
 * or returns `null` when `decision.confidence` is omitted.
 * @param {{ confidence?: Record<string, number>, options: Record<string, unknown> }} decision
 * @returns {Record<string, number> | null}
 */
export function computeConfidencePercentages(decision) {
  if (!isPlainObject(decision) || !isPlainObject(decision.options)) {
    throw new TypeError(
      "CRITICAL: computeConfidencePercentages requires a decision object with an 'options' map."
    );
  }
  const optionIds = Object.keys(decision.options);
  if (optionIds.length < 2) {
    throw new Error("CRITICAL: decision.options must contain at least 2 options.");
  }
  if (decision.confidence === undefined) {
    return null;
  }
  if (!isPlainObject(decision.confidence)) {
    throw new TypeError("CRITICAL: decision.confidence must be a plain object when provided.");
  }

  let total = 0;
  /** @type {Record<string, number>} */
  const weights = {};
  for (const optId of optionIds) {
    weights[optId] = 0;
  }
  for (const [optKey, weight] of Object.entries(decision.confidence)) {
    if (!Object.prototype.hasOwnProperty.call(decision.options, optKey)) {
      throw new Error(`CRITICAL: decision.confidence references unknown option '${optKey}'.`);
    }
    if (typeof weight !== "number" || !Number.isFinite(weight) || weight < 0) {
      throw new TypeError(
        `CRITICAL: decision.confidence.${optKey} must be a non-negative finite number.`
      );
    }
    weights[optKey] = weight;
    total += weight;
  }

  if (total <= 0) {
    throw new Error("CRITICAL: decision.confidence must have a positive total weight.");
  }

  /** @type {Record<string, number>} */
  const percentages = {};
  for (const optId of optionIds) {
    percentages[optId] = Math.round((weights[optId] / total) * 100);
  }
  return percentages;
}

/**
 * Validates and normalizes a single option configuration object.
 * @param {unknown} rawOption
 * @param {string} decisionId
 * @param {string} optionId
 * @param {string} [defaultLabel]
 * @returns {MdoOptionConfig}
 */
function parseOptionConfig(rawOption, decisionId, optionId, defaultLabel) {
  if (!isPlainObject(rawOption)) {
    throw new TypeError(
      `CRITICAL: decisions.${decisionId}.options.${optionId} must be a plain object.`
    );
  }
  let label;
  if (rawOption.label === undefined && defaultLabel !== undefined) {
    label = defaultLabel;
  } else if (typeof rawOption.label !== "string" || !rawOption.label.trim()) {
    throw new TypeError(
      `CRITICAL: decisions.${decisionId}.options.${optionId}.label must be a non-empty string.`
    );
  } else {
    label = rawOption.label.trim();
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

  const details = parseOptionalStringList(
    rawOption.details,
    `decisions.${decisionId}.options.${optionId}.details`
  );
  const pros = parseOptionalStringList(
    rawOption.pros,
    `decisions.${decisionId}.options.${optionId}.pros`
  );
  const cons = parseOptionalStringList(
    rawOption.cons,
    `decisions.${decisionId}.options.${optionId}.cons`
  );
  const attributes = parseOptionalOptionAttributes(
    rawOption.attributes,
    `decisions.${decisionId}.options.${optionId}.attributes`
  );

  return {
    label,
    summary,
    details,
    pros,
    cons,
    ...(attributes !== undefined ? { attributes } : {}),
  };
}

/**
 * Validates `.mdo` / `.opt.md` frontmatter metadata and cross-decision references.
 * @param {unknown} rawMetadata
 * @returns {ValidatedMdoMetadata}
 */
export function validateMdoMetadata(rawMetadata) {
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
    throw new TypeError("CRITICAL: metadata.decisions must be a plain object mapping decision IDs to definitions.");
  }

  /** @type {Record<string, MdoDecisionConfig>} */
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

    let category = "General";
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

    let decisionType = "choice";
    if (rawDecision.type !== undefined) {
      if (rawDecision.type !== "choice" && rawDecision.type !== "boolean") {
        throw new Error(
          `CRITICAL: decisions.${decisionId}.type must be 'choice' or 'boolean' (got '${String(rawDecision.type)}').`
        );
      }
      decisionType = rawDecision.type;
    }

    let rationale = "";
    if (rawDecision.rationale !== undefined) {
      if (typeof rawDecision.rationale !== "string") {
        throw new TypeError(`CRITICAL: decisions.${decisionId}.rationale must be a string when provided.`);
      }
      rationale = rawDecision.rationale;
    }

    /** @type {Record<string, MdoOptionConfig>} */
    const options = {};
    if (decisionType === "boolean") {
      if (rawDecision.options !== undefined && !isPlainObject(rawDecision.options)) {
        throw new TypeError(`CRITICAL: decisions.${decisionId}.options must be a plain object when provided.`);
      }
      const rawOptionsMap = isPlainObject(rawDecision.options) ? rawDecision.options : {};
      for (const optionId of Object.keys(rawOptionsMap)) {
        if (optionId !== "true" && optionId !== "false") {
          throw new Error(
            `CRITICAL: Boolean decision '${decisionId}' only allows 'true' and 'false' option keys (got '${optionId}').`
          );
        }
      }
      for (const boolKey of ["true", "false"]) {
        const defaultLabel = boolKey === "true" ? "True" : "False";
        options[boolKey] = Object.prototype.hasOwnProperty.call(rawOptionsMap, boolKey)
          ? parseOptionConfig(rawOptionsMap[boolKey], decisionId, boolKey, defaultLabel)
          : { label: defaultLabel, summary: "", details: [], pros: [], cons: [] };
      }
    } else {
      if (!isPlainObject(rawDecision.options)) {
        throw new TypeError(`CRITICAL: decisions.${decisionId}.options must be a plain object.`);
      }
      const optionEntries = Object.entries(rawDecision.options);
      if (optionEntries.length < 2) {
        throw new Error(
          `CRITICAL: decisions.${decisionId}.options must define at least 2 options (found ${optionEntries.length}).`
        );
      }
      for (const [optionId, rawOption] of optionEntries) {
        if (!ID_PATTERN.test(optionId)) {
          throw new Error(
            `CRITICAL: Invalid option ID '${decisionId}.${optionId}'; must match ${ID_PATTERN}.`
          );
        }
        options[optionId] = parseOptionConfig(rawOption, decisionId, optionId);
      }
    }

    const confidence = validateDecisionConfidence(rawDecision.confidence, options, decisionId);

    /** @type {string | null} */
    let selected = null;
    if (rawDecision.selected !== undefined && rawDecision.selected !== null) {
      if (decisionType === "boolean" && typeof rawDecision.selected === "boolean") {
        selected = rawDecision.selected ? "true" : "false";
      } else {
        if (typeof rawDecision.selected !== "string" || !rawDecision.selected.trim()) {
          throw new TypeError(
            decisionType === "boolean"
              ? `CRITICAL: decisions.${decisionId}.selected must be null, true, or false.`
              : `CRITICAL: decisions.${decisionId}.selected must be null or a valid option ID string.`
          );
        }
        if (!Object.prototype.hasOwnProperty.call(options, rawDecision.selected)) {
          throw new Error(
            `CRITICAL: decisions.${decisionId}.selected ('${rawDecision.selected}') is not a defined option in [${Object.keys(options).join(", ")}].`
          );
        }
        selected = rawDecision.selected;
      }
    }

    if (rawDecision.status === "locked" && selected === null) {
      throw new Error(
        `CRITICAL: decisions.${decisionId} has status 'locked' but selected is null.`
      );
    }

    decisions[decisionId] = {
      label: rawDecision.label.trim(),
      category,
      ...(decisionType === "boolean" ? { type: "boolean" } : {}),
      status: rawDecision.status,
      selected,
      rationale,
      ...(confidence !== undefined ? { confidence } : {}),
      options,
    };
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

  /** @type {Array<{ id: string, target: string, text: string, quote?: string, author?: string, resolved: boolean, created_at?: string }>} */
  const comments = [];
  if (rawMetadata.comments !== undefined) {
    if (!Array.isArray(rawMetadata.comments)) {
      throw new TypeError("CRITICAL: metadata.comments must be an array of comment objects.");
    }
    for (let i = 0; i < rawMetadata.comments.length; i += 1) {
      const c = rawMetadata.comments[i];
      if (!isPlainObject(c)) {
        throw new TypeError(`CRITICAL: metadata.comments[${i}] must be a plain object.`);
      }
      if (typeof c.id !== "string" || !c.id.trim()) {
        throw new TypeError(`CRITICAL: metadata.comments[${i}].id must be a non-empty string.`);
      }
      if (typeof c.target !== "string" || !c.target.trim()) {
        throw new TypeError(`CRITICAL: metadata.comments[${i}].target must be a non-empty string.`);
      }
      if (typeof c.text !== "string" || !c.text.trim()) {
        throw new TypeError(`CRITICAL: metadata.comments[${i}].text must be a non-empty string.`);
      }
      const entry = {
        id: c.id.trim(),
        target: c.target.trim(),
        text: c.text.trim(),
        resolved: typeof c.resolved === "boolean" ? c.resolved : false,
      };
      if (typeof c.quote === "string" && c.quote.trim()) entry.quote = c.quote.trim();
      if (typeof c.author === "string" && c.author.trim()) entry.author = c.author.trim();
      if (typeof c.created_at === "string" && c.created_at.trim()) entry.created_at = c.created_at.trim();
      comments.push(entry);
    }
  }

  return {
    title: rawMetadata.title.trim(),
    version,
    decisions,
    constraints,
    ...(comments.length > 0 ? { comments } : {}),
  };
}

/**
 * Resolves effective selections, SAT implications, symmetric lock-aware conflicts, and completions.
 * @param {ValidatedMdoMetadata} metadata
 * @param {Record<string, string | boolean | null>} [overrides={}]
 * @returns {ResolvedDecisionState}
 */
export function resolveDecisionState(metadata, overrides = {}) {
  const validated = validateMdoMetadata(metadata);
  if (!isPlainObject(overrides)) {
    throw new TypeError("CRITICAL: overrides must be a plain object mapping decision IDs to option IDs or null.");
  }

  /** @type {Record<string, string | null>} */
  const normalizedOverrides = {};
  for (const [decisionId, overrideOption] of Object.entries(overrides)) {
    const decision = validated.decisions[decisionId];
    if (!decision) {
      throw new Error(`CRITICAL: Override references unknown decision '${decisionId}'.`);
    }
    if (decision.type === "boolean" && typeof overrideOption === "boolean") {
      normalizedOverrides[decisionId] = overrideOption ? "true" : "false";
      continue;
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
    normalizedOverrides[decisionId] = overrideOption;
  }

  return resolveMdoSatState(validated, normalizedOverrides);
}
