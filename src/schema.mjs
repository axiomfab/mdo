// @ts-check
/**
 * Strict schema validation and cross-decision boolean/SAT constraint solver for .mdo and .opt.md.
 */

import {
  parseConstraintExpr,
  parseNamedValueExpr,
  resolveMdoSatState,
  isNumericDecision,
  isPermutationDecision,
  isValidPermutationSelection,
  getNumericDomainInfo,
  isNumericDecisionValueValid,
} from "./sat-solver.mjs";

const ID_PATTERN = /^[a-z][a-z0-9_]*$/;
const RESERVED_VALUE_IDS = new Set([
  "sum",
  "pos",
  "before",
  "after",
  "next",
  "adjacent",
  "true",
  "false",
]);
export const MIN_PERMUTATION_ITEMS = 2;
export const MAX_PERMUTATION_ITEMS = 10;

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
 * @property {number} [pinned]
 */

/**
 * @typedef {Object} PermutationConfidenceEntry
 * @property {string[]} order
 * @property {number} weight
 */

/**
 * @typedef {Object} NumericConfidenceEntry
 * @property {number} value
 * @property {number} weight
 */

/**
 * @typedef {Object} MdoDecisionConfig
 * @property {string} label
 * @property {"select" | "boolean" | "integer" | "number" | "permutation"} [type]
 * @property {"open" | "locked"} status
 * @property {string | number | string[] | null} selected
 * @property {string} rationale
 * @property {Record<string, number> | PermutationConfidenceEntry[] | NumericConfidenceEntry[]} [confidence]
 * @property {Record<string, MdoOptionConfig>} [options]
 * @property {Record<string, MdoOptionConfig>} [items]
 * @property {boolean} [cyclic]
 * @property {number} [min]
 * @property {number} [max]
 * @property {number} [step]
 * @property {number[]} [values]
 * @property {Record<string, MdoAttributeValue>} [attributes]
 */

/**
 * @typedef {Object} NumericDecisionBounds
 * @property {number} min
 * @property {number} max
 * @property {number[]} [viableValues]
 */

/**
 * @typedef {Object} PermutationDecisionBounds
 * @property {Record<string, number[]>} viablePositions
 * @property {Record<string, number>} pinnedPositions
 * @property {Record<string, number>} minPos
 * @property {Record<string, number>} maxPos
 * @property {string[]} suggestedOrder
 */

/**
 * @typedef {Object} ValidatedMdoMetadata
 * @property {string} title
 * @property {string} version
 * @property {Record<string, MdoDecisionConfig>} decisions
 * @property {Record<string, string>} [values]
 * @property {string[]} constraints
 * @property {Array<{ id: string, target: string, text: string, quote?: string, author?: string, resolved: boolean, created_at?: string }>} [comments]
 */

/**
 * @typedef {Object} ResolvedDecisionState
 * @property {Record<string, string | number | string[] | null>} effectiveSelections
 * @property {Record<string, string | number | string[] | null>} impliedSelections
 * @property {Record<string, Array<{ sourceDecisionId: string, sourceOptionId: string, targetOptionId: string }>>} impliedBy
 * @property {Record<string, Record<string, Array<{ sourceDecisionId: string, sourceOptionId: string }>>>} disabledOptions
 * @property {Record<string, NumericDecisionBounds>} [numericBounds]
 * @property {Record<string, PermutationDecisionBounds>} [permutationBounds]
 * @property {string[]} conflicts
 * @property {Record<string, string[]>} decisionConflicts
 * @property {boolean} isSatisfiable
 * @property {Record<string, string | number | string[]> | null} validCompletion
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
 * Validates an exact permutation array against the defined `itemIds` of a permutation decision.
 * @param {unknown} rawOrder
 * @param {string[]} itemIds
 * @param {string} contextLabel
 * @returns {string[]}
 */
function validatePermutationOrderArray(rawOrder, itemIds, contextLabel) {
  if (!Array.isArray(rawOrder)) {
    throw new TypeError(
      `CRITICAL: ${contextLabel} must be an array of item IDs permuting [${itemIds.join(", ")}].`
    );
  }
  if (rawOrder.length !== itemIds.length) {
    throw new Error(
      `CRITICAL: ${contextLabel} must contain all ${itemIds.length} items (got ${rawOrder.length}); expected permutation of [${itemIds.join(", ")}].`
    );
  }
  const allowed = new Set(itemIds);
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {string[]} */
  const normalized = [];
  for (let i = 0; i < rawOrder.length; i += 1) {
    const entry = rawOrder[i];
    if (typeof entry !== "string" || !entry.trim()) {
      throw new TypeError(`CRITICAL: ${contextLabel}[${i}] must be a non-empty item ID string.`);
    }
    const id = entry.trim();
    if (!allowed.has(id)) {
      throw new Error(
        `CRITICAL: ${contextLabel}[${i}] references unknown item '${id}' (expected one of [${itemIds.join(", ")}]).`
      );
    }
    if (seen.has(id)) {
      throw new Error(`CRITICAL: ${contextLabel} contains duplicate item '${id}'.`);
    }
    seen.add(id);
    normalized.push(id);
  }
  return normalized;
}

/**
 * Validates that every explicitly pinned permutation item appears at its declared 1-based slot.
 * @param {string[]} order
 * @param {Record<string, MdoOptionConfig> | Record<string, unknown>} items
 * @param {string} contextLabel
 */
function validatePermutationPinnedOrder(order, items, contextLabel) {
  if (!isPlainObject(items)) {
    return;
  }
  for (const [itemId, itemCfg] of Object.entries(items)) {
    if (isPlainObject(itemCfg) && Number.isInteger(itemCfg.pinned)) {
      const expectedSlot = /** @type {number} */ (itemCfg.pinned);
      const actualItem = order[expectedSlot - 1];
      if (actualItem !== itemId) {
        throw new Error(
          `CRITICAL: ${contextLabel} must place pinned item '${itemId}' at position ${expectedSlot} (found '${String(actualItem)}' at position ${expectedSlot}).`
        );
      }
    }
  }
}

/**
 * Validates an optional `confidence` candidate preset list on a `permutation` decision.
 * @param {unknown} rawConfidence
 * @param {string[]} itemIds
 * @param {string} decisionId
 * @param {Record<string, MdoOptionConfig> | Record<string, unknown>} [items]
 * @returns {PermutationConfidenceEntry[] | undefined}
 */
function validatePermutationConfidence(rawConfidence, itemIds, decisionId, items) {
  if (rawConfidence === undefined) {
    return undefined;
  }
  if (!Array.isArray(rawConfidence) || rawConfidence.length === 0) {
    throw new TypeError(
      `CRITICAL: decisions.${decisionId}.confidence on a 'permutation' decision must be a non-empty array of { order, weight } objects.`
    );
  }
  /** @type {PermutationConfidenceEntry[]} */
  const normalized = [];
  /** @type {Set<string>} */
  const seenOrders = new Set();
  let total = 0;

  for (let idx = 0; idx < rawConfidence.length; idx += 1) {
    const entry = rawConfidence[idx];
    const ctx = `decisions.${decisionId}.confidence[${idx}]`;
    if (!isPlainObject(entry)) {
      throw new TypeError(`CRITICAL: ${ctx} must be a plain object with 'order' and 'weight'.`);
    }
    for (const key of Object.keys(entry)) {
      if (key !== "order" && key !== "weight") {
        throw new Error(`CRITICAL: Unsupported key '${key}' in ${ctx} (allowed: order, weight).`);
      }
    }
    const order = validatePermutationOrderArray(entry.order, itemIds, `${ctx}.order`);
    if (items) {
      validatePermutationPinnedOrder(order, items, `${ctx}.order`);
    }
    const sig = order.join(",");
    if (seenOrders.has(sig)) {
      throw new Error(`CRITICAL: ${ctx}.order duplicates an earlier candidate permutation [${order.join(", ")}].`);
    }
    seenOrders.add(sig);

    const rawWeight = entry.weight;
    if (typeof rawWeight !== "number" || !Number.isFinite(rawWeight) || rawWeight < 0) {
      throw new TypeError(`CRITICAL: ${ctx}.weight must be a non-negative finite number.`);
    }
    total += rawWeight;
    normalized.push({ order, weight: rawWeight });
  }

  if (total <= 0) {
    throw new Error(
      `CRITICAL: decisions.${decisionId}.confidence must assign a positive weight to at least one candidate permutation.`
    );
  }

  return normalized;
}

/**
 * Computes rounded integer percentages (`0`–`100`) for a `permutation` decision's `confidence` presets,
 * sorted in descending weight order (preserving declaration order on ties), or `null` when omitted.
 * @param {{ type?: string, confidence?: unknown, items?: Record<string, unknown> }} decision
 * @returns {Array<{ order: string[], weight: number, percentage: number }> | null}
 */
export function computePermutationConfidence(decision) {
  if (!isPermutationDecision(decision) || decision.confidence === undefined) {
    return null;
  }
  if (!isPlainObject(decision.items)) {
    throw new TypeError("CRITICAL: computePermutationConfidence requires a permutation decision with 'items'.");
  }
  const itemIds = Object.keys(decision.items);
  const validated = validatePermutationConfidence(decision.confidence, itemIds, "permutation", decision.items);
  if (!validated) {
    return null;
  }
  const total = validated.reduce((acc, entry) => acc + entry.weight, 0);
  const withIndex = validated.map((entry, idx) => ({
    order: [...entry.order],
    weight: entry.weight,
    percentage: Math.round((entry.weight / total) * 100),
    idx,
  }));
  withIndex.sort((a, b) => (b.weight !== a.weight ? b.weight - a.weight : a.idx - b.idx));
  return withIndex.map(({ order, weight, percentage }) => ({ order, weight, percentage }));
}

/**
 * Validates an optional `confidence` candidate preset list on an `integer` or `number` decision.
 * @param {unknown} rawConfidence
 * @param {{ type?: string, min?: number, max?: number, step?: number, values?: number[] }} numericConfig
 * @param {string} decisionId
 * @returns {NumericConfidenceEntry[] | undefined}
 */
function validateNumericConfidence(rawConfidence, numericConfig, decisionId) {
  if (rawConfidence === undefined) {
    return undefined;
  }
  const decisionType = numericConfig.type === "number" ? "number" : "integer";
  if (!Array.isArray(rawConfidence) || rawConfidence.length === 0) {
    throw new TypeError(
      `CRITICAL: decisions.${decisionId}.confidence on a '${decisionType}' decision must be a non-empty array of { value, weight } objects.`
    );
  }
  const requireInt = decisionType === "integer";
  /** @type {NumericConfidenceEntry[]} */
  const normalized = [];
  /** @type {Set<number>} */
  const seenValues = new Set();
  let total = 0;

  for (let idx = 0; idx < rawConfidence.length; idx += 1) {
    const entry = rawConfidence[idx];
    const ctx = `decisions.${decisionId}.confidence[${idx}]`;
    if (!isPlainObject(entry)) {
      throw new TypeError(`CRITICAL: ${ctx} must be a plain object with 'value' and 'weight'.`);
    }
    for (const key of Object.keys(entry)) {
      if (key !== "value" && key !== "weight") {
        throw new Error(`CRITICAL: Unsupported key '${key}' in ${ctx} (allowed: value, weight).`);
      }
    }

    const rawVal = entry.value;
    if (typeof rawVal !== "number" || !Number.isFinite(rawVal)) {
      throw new TypeError(`CRITICAL: ${ctx}.value must be a finite number.`);
    }
    if (requireInt && !Number.isSafeInteger(rawVal)) {
      throw new TypeError(
        `CRITICAL: ${ctx}.value must be a safe integer when type is 'integer' (got ${rawVal}).`
      );
    }
    if (!isNumericDecisionValueValid(numericConfig, rawVal)) {
      throw new Error(
        `CRITICAL: ${ctx}.value (${rawVal}) is outside allowed domain for '${decisionId}'.`
      );
    }
    const cleanVal = Object.is(rawVal, -0) ? 0 : rawVal;
    if (seenValues.has(cleanVal)) {
      throw new Error(`CRITICAL: ${ctx}.value duplicates an earlier candidate value ${cleanVal}.`);
    }
    seenValues.add(cleanVal);

    const rawWeight = entry.weight;
    if (typeof rawWeight !== "number" || !Number.isFinite(rawWeight) || rawWeight < 0) {
      throw new TypeError(`CRITICAL: ${ctx}.weight must be a non-negative finite number.`);
    }
    const cleanWeight = Object.is(rawWeight, -0) ? 0 : rawWeight;
    total += cleanWeight;
    normalized.push({ value: cleanVal, weight: cleanWeight });
  }

  if (total <= 0) {
    throw new Error(
      `CRITICAL: decisions.${decisionId}.confidence must assign a positive weight to at least one candidate value.`
    );
  }

  return normalized;
}

/**
 * Computes rounded integer percentages (`0`–`100`) for an `integer` or `number` decision's `confidence` entries,
 * sorted in descending weight order (preserving declaration order on ties), or `null` when omitted.
 * @param {{ type?: string, confidence?: unknown, min?: number, max?: number, step?: number, values?: number[] }} decision
 * @returns {Array<{ value: number, weight: number, percentage: number }> | null}
 */
export function computeNumericConfidence(decision) {
  if (!isNumericDecision(decision) || decision.confidence === undefined) {
    return null;
  }
  const validated = validateNumericConfidence(decision.confidence, decision, "numeric");
  if (!validated) {
    return null;
  }
  const total = validated.reduce((acc, entry) => acc + entry.weight, 0);
  const withIndex = validated.map((entry, idx) => ({
    value: entry.value,
    weight: entry.weight,
    percentage: Math.round((entry.weight / total) * 100),
    idx,
  }));
  withIndex.sort((a, b) => (b.weight !== a.weight ? b.weight - a.weight : a.idx - b.idx));
  return withIndex.map(({ value, weight, percentage }) => ({ value, weight, percentage }));
}

/**
 * Computes rounded integer percentages (`0`–`100`) from a decision's `confidence` weights,
 * or returns `null` when `decision.confidence` is omitted (or on `permutation` / numeric decisions, which use `computePermutationConfidence` / `computeNumericConfidence`).
 * @param {{ type?: string, confidence?: unknown, options?: Record<string, unknown>, items?: Record<string, unknown> }} decision
 * @returns {Record<string, number> | null}
 */
export function computeConfidencePercentages(decision) {
  if (isNumericDecision(decision)) {
    return null;
  }
  if (isPermutationDecision(decision)) {
    return null;
  }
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
 * Validates and normalizes a single option or permutation item configuration object.
 * @param {unknown} rawOption
 * @param {string} decisionId
 * @param {string} optionId
 * @param {string} [defaultLabel]
 * @param {"options" | "items"} [collectionKey="options"]
 * @returns {MdoOptionConfig}
 */
function parseOptionConfig(rawOption, decisionId, optionId, defaultLabel, collectionKey = "options") {
  const baseCtx = `decisions.${decisionId}.${collectionKey}.${optionId}`;
  if (!isPlainObject(rawOption)) {
    throw new TypeError(
      `CRITICAL: ${baseCtx} must be a plain object.`
    );
  }
  let label;
  if (rawOption.label === undefined && defaultLabel !== undefined) {
    label = defaultLabel;
  } else if (typeof rawOption.label !== "string" || !rawOption.label.trim()) {
    throw new TypeError(
      `CRITICAL: ${baseCtx}.label must be a non-empty string.`
    );
  } else {
    label = rawOption.label.trim();
  }

  let summary = "";
  if (rawOption.summary !== undefined) {
    if (typeof rawOption.summary !== "string") {
      throw new TypeError(
        `CRITICAL: ${baseCtx}.summary must be a string.`
      );
    }
    summary = rawOption.summary.trim();
  }

  const details = parseOptionalStringList(
    rawOption.details,
    `${baseCtx}.details`
  );
  const pros = parseOptionalStringList(
    rawOption.pros,
    `${baseCtx}.pros`
  );
  const cons = parseOptionalStringList(
    rawOption.cons,
    `${baseCtx}.cons`
  );
  const attributes = parseOptionalOptionAttributes(
    rawOption.attributes,
    `${baseCtx}.attributes`
  );
  if (collectionKey === "items" && attributes && Object.prototype.hasOwnProperty.call(attributes, "pos")) {
    throw new Error(
      `CRITICAL: ${baseCtx}.attributes cannot define reserved property 'pos' (used for 1-based permutation position).`
    );
  }

  /** @type {number | undefined} */
  let pinned;
  if (rawOption.pinned !== undefined) {
    if (collectionKey !== "items") {
      throw new Error(
        `CRITICAL: ${baseCtx}.pinned is only supported on permutation 'items'.`
      );
    }
    if (typeof rawOption.pinned !== "number" || !Number.isInteger(rawOption.pinned)) {
      throw new TypeError(
        `CRITICAL: ${baseCtx}.pinned must be a positive integer.`
      );
    }
    pinned = rawOption.pinned;
  }

  return {
    label,
    summary,
    details,
    pros,
    cons,
    ...(attributes !== undefined ? { attributes } : {}),
    ...(pinned !== undefined ? { pinned } : {}),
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

    if (rawDecision.status !== "open" && rawDecision.status !== "locked") {
      throw new Error(
        `CRITICAL: decisions.${decisionId}.status must be 'open' or 'locked' (got '${String(rawDecision.status)}').`
      );
    }

    /** @type {"select" | "boolean" | "integer" | "number" | "permutation"} */
    let decisionType = "select";
    if (rawDecision.type !== undefined) {
      if (
        rawDecision.type !== "select" &&
        rawDecision.type !== "choice" &&
        rawDecision.type !== "boolean" &&
        rawDecision.type !== "integer" &&
        rawDecision.type !== "number" &&
        rawDecision.type !== "permutation"
      ) {
        throw new Error(
          `CRITICAL: decisions.${decisionId}.type must be 'select', 'boolean', 'integer', 'number', or 'permutation' (got '${String(rawDecision.type)}').`
        );
      }
      decisionType = rawDecision.type === "choice" ? "select" : rawDecision.type;
    } else if (
      rawDecision.items !== undefined &&
      rawDecision.options === undefined &&
      rawDecision.min === undefined &&
      rawDecision.max === undefined &&
      rawDecision.values === undefined
    ) {
      decisionType = "permutation";
    } else if (
      rawDecision.options === undefined &&
      (rawDecision.min !== undefined ||
        rawDecision.max !== undefined ||
        rawDecision.values !== undefined)
    ) {
      const candidateNums = Array.isArray(rawDecision.values)
        ? rawDecision.values
        : [rawDecision.min, rawDecision.max, rawDecision.step].filter((v) => v !== undefined);
      const hasFloat = candidateNums.some(
        (v) => typeof v === "number" && Number.isFinite(v) && !Number.isInteger(v)
      );
      decisionType = hasFloat ? "number" : "integer";
    }

    let rationale = "";
    if (rawDecision.rationale !== undefined) {
      if (typeof rawDecision.rationale !== "string") {
        throw new TypeError(`CRITICAL: decisions.${decisionId}.rationale must be a string when provided.`);
      }
      rationale = rawDecision.rationale;
    }

    if (decisionType === "permutation") {
      if (rawDecision.options !== undefined) {
        throw new Error(
          `CRITICAL: decisions.${decisionId} with type 'permutation' cannot define 'options'; use 'items'.`
        );
      }
      if (
        rawDecision.min !== undefined ||
        rawDecision.max !== undefined ||
        rawDecision.step !== undefined ||
        rawDecision.values !== undefined
      ) {
        throw new Error(
          `CRITICAL: decisions.${decisionId} with type 'permutation' cannot define numeric domain fields ('min', 'max', 'step', or 'values').`
        );
      }
      if (rawDecision.cyclic !== undefined && typeof rawDecision.cyclic !== "boolean") {
        throw new TypeError(
          `CRITICAL: decisions.${decisionId}.cyclic must be a boolean when provided.`
        );
      }
      /** @type {Record<string, MdoOptionConfig>} */
      const items = {};
      if (Array.isArray(rawDecision.items)) {
        if (
          rawDecision.items.length < MIN_PERMUTATION_ITEMS ||
          rawDecision.items.length > MAX_PERMUTATION_ITEMS
        ) {
          throw new Error(
            `CRITICAL: decisions.${decisionId}.items must define between ${MIN_PERMUTATION_ITEMS} and ${MAX_PERMUTATION_ITEMS} items (found ${rawDecision.items.length}).`
          );
        }
        /** @type {Set<string>} */
        const seenItemIds = new Set();
        for (let idx = 0; idx < rawDecision.items.length; idx += 1) {
          const itemId = rawDecision.items[idx];
          if (typeof itemId !== "string" || !ID_PATTERN.test(itemId)) {
            throw new Error(
              `CRITICAL: Invalid item ID at decisions.${decisionId}.items[${idx}] ('${String(itemId)}'); must match ${ID_PATTERN}.`
            );
          }
          if (seenItemIds.has(itemId)) {
            throw new Error(
              `CRITICAL: Duplicate item ID '${itemId}' in decisions.${decisionId}.items.`
            );
          }
          seenItemIds.add(itemId);
          items[itemId] = {
            label: itemId,
            summary: "",
            details: [],
            pros: [],
            cons: [],
          };
        }
      } else if (isPlainObject(rawDecision.items)) {
        const itemEntries = Object.entries(rawDecision.items);
        if (itemEntries.length < MIN_PERMUTATION_ITEMS || itemEntries.length > MAX_PERMUTATION_ITEMS) {
          throw new Error(
            `CRITICAL: decisions.${decisionId}.items must define between ${MIN_PERMUTATION_ITEMS} and ${MAX_PERMUTATION_ITEMS} items (found ${itemEntries.length}).`
          );
        }
        for (const [itemId, rawItem] of itemEntries) {
          if (!ID_PATTERN.test(itemId)) {
            throw new Error(
              `CRITICAL: Invalid item ID '${decisionId}.${itemId}'; must match ${ID_PATTERN}.`
            );
          }
          items[itemId] = parseOptionConfig(rawItem, decisionId, itemId, undefined, "items");
        }
      } else {
        throw new TypeError(
          `CRITICAL: decisions.${decisionId}.items must be a plain object mapping item IDs to definitions or an array of item IDs.`
        );
      }
      const itemIds = Object.keys(items);
      const itemCount = itemIds.length;
      /** @type {Map<number, string>} */
      const pinnedSlots = new Map();
      for (const [itemId, itemCfg] of Object.entries(items)) {
        if (itemCfg.pinned !== undefined) {
          if (itemCfg.pinned < 1 || itemCfg.pinned > itemCount) {
            throw new RangeError(
              `CRITICAL: decisions.${decisionId}.items.${itemId}.pinned must be an integer between 1 and ${itemCount} (got ${itemCfg.pinned}).`
            );
          }
          if (pinnedSlots.has(itemCfg.pinned)) {
            throw new Error(
              `CRITICAL: decisions.${decisionId}.items.${itemId}.pinned duplicates position ${itemCfg.pinned} already pinned by '${pinnedSlots.get(itemCfg.pinned)}'.`
            );
          }
          pinnedSlots.set(itemCfg.pinned, itemId);
        }
      }
      const unpinnedCount = itemCount - pinnedSlots.size;
      if (unpinnedCount < MIN_PERMUTATION_ITEMS) {
        throw new Error(
          `CRITICAL: decisions.${decisionId}.items must leave at least ${MIN_PERMUTATION_ITEMS} unpinned items (found ${unpinnedCount} unpinned out of ${itemCount}).`
        );
      }

      const confidence = validatePermutationConfidence(rawDecision.confidence, itemIds, decisionId, items);

      /** @type {string[] | null} */
      let selectedOrder = null;
      if (rawDecision.selected !== undefined && rawDecision.selected !== null) {
        selectedOrder = validatePermutationOrderArray(
          rawDecision.selected,
          itemIds,
          `decisions.${decisionId}.selected`
        );
        validatePermutationPinnedOrder(
          selectedOrder,
          items,
          `decisions.${decisionId}.selected`
        );
      }
      if (rawDecision.status === "locked" && selectedOrder === null) {
        throw new Error(
          `CRITICAL: decisions.${decisionId} has status 'locked' but selected is null.`
        );
      }

      decisions[decisionId] = {
        label: rawDecision.label.trim(),
        type: "permutation",
        status: rawDecision.status,
        selected: selectedOrder,
        rationale,
        ...(confidence !== undefined ? { confidence } : {}),
        ...(rawDecision.cyclic !== undefined ? { cyclic: rawDecision.cyclic } : {}),
        items,
      };
      continue;
    }

    if (rawDecision.cyclic !== undefined) {
      throw new Error(
        `CRITICAL: decisions.${decisionId} defines 'cyclic' with type '${decisionType}'; 'cyclic' is only supported on 'permutation' decisions.`
      );
    }

    if (rawDecision.items !== undefined) {
      throw new Error(
        `CRITICAL: decisions.${decisionId} defines 'items' with type '${decisionType}'; use type 'permutation' or 'options'.`
      );
    }

    if (decisionType === "integer" || decisionType === "number") {
      if (rawDecision.options !== undefined) {
        throw new Error(
          `CRITICAL: decisions.${decisionId} with type '${decisionType}' cannot define 'options'; use 'min'/'max' or 'values'.`
        );
      }
      const requireInt = decisionType === "integer";
      const attributes = parseOptionalOptionAttributes(
        rawDecision.attributes,
        `decisions.${decisionId}.attributes`
      );

      /** @type {number} */
      let minVal;
      /** @type {number} */
      let maxVal;
      /** @type {number | undefined} */
      let stepVal = undefined;
      /** @type {number[] | undefined} */
      let valuesList = undefined;

      if (rawDecision.values !== undefined) {
        if (
          rawDecision.min !== undefined ||
          rawDecision.max !== undefined ||
          rawDecision.step !== undefined
        ) {
          throw new Error(
            `CRITICAL: decisions.${decisionId} cannot combine 'values' with 'min', 'max', or 'step'.`
          );
        }
        if (!Array.isArray(rawDecision.values)) {
          throw new TypeError(
            `CRITICAL: decisions.${decisionId}.values must be an array of numbers.`
          );
        }
        if (rawDecision.values.length < 2) {
          throw new Error(
            `CRITICAL: decisions.${decisionId}.values must contain at least 2 distinct numbers (found ${rawDecision.values.length}).`
          );
        }
        /** @type {number[]} */
        const normalizedVals = [];
        /** @type {Set<number>} */
        const seenVals = new Set();
        for (let idx = 0; idx < rawDecision.values.length; idx += 1) {
          const v = rawDecision.values[idx];
          if (typeof v !== "number" || !Number.isFinite(v)) {
            throw new TypeError(
              `CRITICAL: decisions.${decisionId}.values[${idx}] must be a finite number.`
            );
          }
          if (requireInt && !Number.isSafeInteger(v)) {
            throw new TypeError(
              `CRITICAL: decisions.${decisionId}.values[${idx}] must be a safe integer when type is 'integer' (got ${v}).`
            );
          }
          const cleanV = Object.is(v, -0) ? 0 : v;
          if (seenVals.has(cleanV)) {
            throw new Error(
              `CRITICAL: decisions.${decisionId}.values contains duplicate value ${cleanV}.`
            );
          }
          seenVals.add(cleanV);
          normalizedVals.push(cleanV);
        }
        normalizedVals.sort((a, b) => a - b);
        valuesList = normalizedVals;
        minVal = normalizedVals[0];
        maxVal = normalizedVals[normalizedVals.length - 1];
      } else {
        if (typeof rawDecision.min !== "number" || !Number.isFinite(rawDecision.min)) {
          throw new TypeError(
            `CRITICAL: decisions.${decisionId}.min must be a finite number.`
          );
        }
        if (typeof rawDecision.max !== "number" || !Number.isFinite(rawDecision.max)) {
          throw new TypeError(
            `CRITICAL: decisions.${decisionId}.max must be a finite number.`
          );
        }
        if (requireInt && !Number.isSafeInteger(rawDecision.min)) {
          throw new TypeError(
            `CRITICAL: decisions.${decisionId}.min must be a safe integer when type is 'integer' (got ${rawDecision.min}).`
          );
        }
        if (requireInt && !Number.isSafeInteger(rawDecision.max)) {
          throw new TypeError(
            `CRITICAL: decisions.${decisionId}.max must be a safe integer when type is 'integer' (got ${rawDecision.max}).`
          );
        }
        minVal = Object.is(rawDecision.min, -0) ? 0 : rawDecision.min;
        maxVal = Object.is(rawDecision.max, -0) ? 0 : rawDecision.max;
        if (maxVal <= minVal) {
          throw new Error(
            `CRITICAL: decisions.${decisionId}.max (${maxVal}) must be strictly greater than min (${minVal}).`
          );
        }
        if (rawDecision.step !== undefined) {
          if (
            typeof rawDecision.step !== "number" ||
            !Number.isFinite(rawDecision.step) ||
            rawDecision.step <= 0
          ) {
            throw new TypeError(
              `CRITICAL: decisions.${decisionId}.step must be a positive finite number.`
            );
          }
          if (requireInt && !Number.isSafeInteger(rawDecision.step)) {
            throw new TypeError(
              `CRITICAL: decisions.${decisionId}.step must be a positive safe integer when type is 'integer' (got ${rawDecision.step}).`
            );
          }
          stepVal = rawDecision.step;
        } else {
          stepVal = 1;
        }
      }

      /** @type {MdoDecisionConfig} */
      const numericConfig = {
        label: rawDecision.label.trim(),
        type: decisionType,
        status: rawDecision.status,
        selected: null,
        rationale,
        ...(valuesList === undefined ? { min: minVal, max: maxVal } : {}),
        ...(stepVal !== undefined ? { step: stepVal } : {}),
        ...(valuesList !== undefined ? { values: valuesList } : {}),
        ...(attributes !== undefined ? { attributes } : {}),
      };

      const domInfo = getNumericDomainInfo(numericConfig);
      if (valuesList === undefined && domInfo.max !== maxVal) {
        throw new Error(
          `CRITICAL: decisions.${decisionId} range (${maxVal} - ${minVal}) must be an exact multiple of step (${stepVal}).`
        );
      }

      const confidence = validateNumericConfidence(rawDecision.confidence, numericConfig, decisionId);
      if (confidence !== undefined) {
        numericConfig.confidence = confidence;
      }

      /** @type {number | null} */
      let selectedNum = null;
      if (rawDecision.selected !== undefined && rawDecision.selected !== null) {
        if (typeof rawDecision.selected !== "number" || !Number.isFinite(rawDecision.selected)) {
          throw new TypeError(
            `CRITICAL: decisions.${decisionId}.selected must be null or a finite number.`
          );
        }
        if (requireInt && !Number.isSafeInteger(rawDecision.selected)) {
          throw new TypeError(
            `CRITICAL: decisions.${decisionId}.selected must be null or an integer when type is 'integer' (got ${rawDecision.selected}).`
          );
        }
        if (!isNumericDecisionValueValid(numericConfig, rawDecision.selected)) {
          throw new Error(
            `CRITICAL: decisions.${decisionId}.selected (${rawDecision.selected}) is outside allowed domain for '${decisionId}'.`
          );
        }
        selectedNum = Object.is(rawDecision.selected, -0) ? 0 : rawDecision.selected;
      }

      if (rawDecision.status === "locked" && selectedNum === null) {
        throw new Error(
          `CRITICAL: decisions.${decisionId} has status 'locked' but selected is null.`
        );
      }

      numericConfig.selected = selectedNum;
      decisions[decisionId] = numericConfig;
      continue;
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
      type: decisionType,
      status: rawDecision.status,
      selected,
      rationale,
      ...(confidence !== undefined ? { confidence } : {}),
      options,
    };
  }

  /** @type {Record<string, string> | undefined} */
  let namedValues = undefined;
  if (rawMetadata.values !== undefined) {
    if (!isPlainObject(rawMetadata.values)) {
      throw new TypeError(
        "CRITICAL: metadata.values must be a plain object mapping value IDs to expression strings or finite numbers."
      );
    }
    /** @type {Record<string, string>} */
    const collectedValues = {};
    for (const [valueId, rawExpr] of Object.entries(rawMetadata.values)) {
      if (!ID_PATTERN.test(valueId)) {
        throw new Error(
          `CRITICAL: Invalid value ID '${valueId}' in metadata.values; must match ${ID_PATTERN}.`
        );
      }
      if (RESERVED_VALUE_IDS.has(valueId)) {
        throw new Error(
          `CRITICAL: metadata.values.${valueId} uses reserved identifier '${valueId}'.`
        );
      }
      if (Object.prototype.hasOwnProperty.call(decisions, valueId)) {
        throw new Error(
          `CRITICAL: metadata.values.${valueId} collides with existing decision ID '${valueId}'.`
        );
      }
      if (typeof rawExpr === "number") {
        if (!Number.isFinite(rawExpr)) {
          throw new TypeError(
            `CRITICAL: metadata.values.${valueId} must be a non-empty expression string or finite number.`
          );
        }
        collectedValues[valueId] = String(Object.is(rawExpr, -0) ? 0 : rawExpr);
      } else if (typeof rawExpr === "string" && rawExpr.trim()) {
        collectedValues[valueId] = rawExpr.trim();
      } else {
        throw new TypeError(
          `CRITICAL: metadata.values.${valueId} must be a non-empty expression string or finite number.`
        );
      }
    }
    for (const [valueId, expr] of Object.entries(collectedValues)) {
      parseNamedValueExpr(expr, decisions, collectedValues, valueId);
    }
    if (Object.keys(collectedValues).length > 0) {
      namedValues = collectedValues;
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
      parseConstraintExpr(expr.trim(), decisions, namedValues);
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
      /** @type {{ id: string, target: string, text: string, quote?: string, author?: string, resolved: boolean, created_at?: string }} */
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
    ...(namedValues !== undefined ? { values: namedValues } : {}),
    constraints,
    ...(comments.length > 0 ? { comments } : {}),
  };
}

/**
 * Resolves effective selections, SAT implications, symmetric lock-aware conflicts, and completions.
 * @param {ValidatedMdoMetadata} metadata
 * @param {Record<string, import("./ast-types.d.ts").MdoSelectionInput>} [overrides={}]
 * @returns {ResolvedDecisionState}
 */
export function resolveDecisionState(metadata, overrides = {}) {
  const validated = validateMdoMetadata(metadata);
  if (!isPlainObject(overrides)) {
    throw new TypeError("CRITICAL: overrides must be a plain object mapping decision IDs to option IDs or null.");
  }

  /** @type {Record<string, string | number | string[] | null>} */
  const normalizedOverrides = {};
  for (const [decisionId, overrideOption] of Object.entries(overrides)) {
    const decision = Object.prototype.hasOwnProperty.call(validated.decisions, decisionId)
      ? validated.decisions[decisionId]
      : undefined;
    if (!decision) {
      throw new Error(`CRITICAL: Override references unknown decision '${decisionId}'.`);
    }
    if (isPermutationDecision(decision)) {
      if (overrideOption === null) {
        normalizedOverrides[decisionId] = null;
        continue;
      }
      if (!isValidPermutationSelection(decision, overrideOption)) {
        const itemIds = Object.keys(decision.items || {});
        const checkedOrder = validatePermutationOrderArray(overrideOption, itemIds, `Override for '${decisionId}'`);
        validatePermutationPinnedOrder(checkedOrder, decision.items || {}, `Override for '${decisionId}'`);
      }
      normalizedOverrides[decisionId] = /** @type {string[]} */ (overrideOption).map((s) => s.trim());
      continue;
    }
    if (isNumericDecision(decision)) {
      if (overrideOption === null) {
        normalizedOverrides[decisionId] = null;
        continue;
      }
      if (typeof overrideOption !== "number" || !Number.isFinite(overrideOption)) {
        throw new TypeError(
          `CRITICAL: Override for '${decisionId}' must be a valid domain number or null.`
        );
      }
      if (!isNumericDecisionValueValid(decision, overrideOption)) {
        throw new Error(
          `CRITICAL: Override for '${decisionId}' (${overrideOption}) is outside allowed numeric domain.`
        );
      }
      normalizedOverrides[decisionId] = Object.is(overrideOption, -0) ? 0 : overrideOption;
      continue;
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
      (!decision.options || !Object.prototype.hasOwnProperty.call(decision.options, overrideOption))
    ) {
      throw new Error(
        `CRITICAL: Override for '${decisionId}' references unknown option '${overrideOption}'.`
      );
    }
    normalizedOverrides[decisionId] = overrideOption;
  }

  return resolveMdoSatState(validated, normalizedOverrides);
}
