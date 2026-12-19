"use strict";

// Live Product Case — deterministic calculator.
//
// Every number the Live Product Case mode shows comes from here, never from a
// model. A formula is an id in a fixed catalog: there is no expression parser,
// so nothing a model or a transcript says can be evaluated as code.
//
// Rules the catalog keeps:
//   - Missing, non-finite or impossible inputs return { ok:false, error }, never
//     a guessed value.
//   - Zero denominators are refused.
//   - Percentages are stored as fractions (0.15), shown as percent (15%).
//   - Rounding happens only at display (formatValue), never inside a formula.
//
// JavaScript has no decimal type; values here are dollars and fractions well
// inside double precision, and results are rounded to cents at display, so the
// fixtures below reproduce exactly. Use minor units if a formula ever adds
// thousands of small amounts.

const FORMULAS = Object.freeze({
  target_savings: {
    label: "Required savings",
    text: "baseline fees × reduction target",
    inputs: ["fees", "target"],
    unit: "money",
    run: ({ fees, target }) => fees * target,
    validate: ({ fees, target }) => nonNegative({ fees }) || fraction({ target }),
  },
  subtract: {
    label: "Difference",
    text: "a − b",
    inputs: ["a", "b"],
    unit: "money",
    run: ({ a, b }) => a - b,
  },
  ratio: {
    label: "Rate",
    text: "numerator / denominator",
    inputs: ["numerator", "denominator"],
    unit: "fraction",
    run: ({ numerator, denominator }) => numerator / denominator,
    validate: ({ denominator }) => (denominator === 0 ? "zero denominator" : null),
  },
  shift_net_saving: {
    label: "Net saving from shifted volume",
    text: "shifted volume × (card rate − bank rate − incentive rate)",
    inputs: ["volume", "cardRate", "bankRate", "incentiveRate"],
    unit: "money",
    run: ({ volume, cardRate, bankRate, incentiveRate }) => volume * (cardRate - bankRate - incentiveRate),
    validate: ({ volume, cardRate, bankRate, incentiveRate }) =>
      nonNegative({ volume }) || fraction({ cardRate, bankRate, incentiveRate }),
  },
  pp_change: {
    label: "Percentage-point change",
    text: "new rate − old rate",
    inputs: ["oldRate", "newRate"],
    unit: "pp",
    run: ({ oldRate, newRate }) => newRate - oldRate,
    validate: ({ oldRate, newRate }) => fraction({ oldRate, newRate }),
  },
  relative_change: {
    label: "Relative change",
    text: "(new − old) / old",
    inputs: ["oldValue", "newValue"],
    unit: "fraction",
    run: ({ oldValue, newValue }) => (newValue - oldValue) / oldValue,
    validate: ({ oldValue }) => (oldValue === 0 ? "zero denominator" : null),
  },
  psp_fees: {
    label: "Processing fees",
    text: "attempts × completion × order value × fee rate",
    inputs: ["attempts", "completion", "orderValue", "feeRate"],
    unit: "money",
    run: ({ attempts, completion, orderValue, feeRate }) => attempts * completion * orderValue * feeRate,
    validate: ({ attempts, orderValue, completion, feeRate }) =>
      nonNegative({ attempts, orderValue }) || fraction({ completion, feeRate }),
  },
  completed_orders: {
    label: "Completed orders",
    text: "attempts × completion",
    inputs: ["attempts", "completion"],
    unit: "count",
    run: ({ attempts, completion }) => attempts * completion,
    validate: ({ attempts, completion }) => nonNegative({ attempts }) || fraction({ completion }),
  },
  break_even_contribution: {
    label: "Break-even contribution per extra order",
    text: "extra fees / extra completed orders",
    inputs: ["extraFees", "extraOrders"],
    unit: "money",
    run: ({ extraFees, extraOrders }) => extraFees / extraOrders,
    validate: ({ extraOrders }) => (extraOrders === 0 ? "no extra orders, so no break-even" : null),
  },
  net_contribution: {
    label: "Net contribution",
    text: "completed orders × contribution per order − fees",
    inputs: ["orders", "contribution", "fees"],
    unit: "money",
    run: ({ orders, contribution, fees }) => orders * contribution - fees,
  },
  recovery_net: {
    label: "Net recurring recovery",
    text: "recoverable × (target rate − current rate) − incremental opex",
    inputs: ["recoverable", "currentRate", "targetRate", "opex"],
    unit: "money",
    run: ({ recoverable, currentRate, targetRate, opex }) => recoverable * (targetRate - currentRate) - opex,
    validate: ({ recoverable, currentRate, targetRate, opex }) =>
      nonNegative({ recoverable, opex }) || fraction({ currentRate, targetRate }),
  },
  capacity_hours: {
    label: "Capacity recovered (hours)",
    text: "tasks × minutes saved / 60",
    inputs: ["tasks", "minutesSaved"],
    unit: "hours",
    run: ({ tasks, minutesSaved }) => (tasks * minutesSaved) / 60,
    validate: ({ tasks, minutesSaved }) => nonNegative({ tasks, minutesSaved }),
  },
  payback_months: {
    label: "Simple payback (months)",
    text: "one-time investment / annual net benefit × 12",
    inputs: ["investment", "annualNet"],
    unit: "months",
    run: ({ investment, annualNet }) => (investment / annualNet) * 12,
    validate: ({ annualNet }) => (annualNet <= 0 ? "no positive recurring benefit, so no payback" : null),
  },
  fx_settlement: {
    label: "Expected settlement",
    text: "source amount × rate − fee (fee in target currency)",
    inputs: ["amount", "rate", "fee"],
    unit: "money",
    run: ({ amount, rate, fee }) => amount * rate - fee,
    validate: ({ amount, rate, fee }) => nonNegative({ amount, rate, fee }),
  },
});

function nonNegative(values) {
  for (const [name, value] of Object.entries(values)) {
    if (value < 0) return `${name} cannot be negative`;
  }
  return null;
}

function fraction(values) {
  for (const [name, value] of Object.entries(values)) {
    if (value < 0 || value > 1) return `${name} must be between 0% and 100%`;
  }
  return null;
}

/**
 * Runs one catalog formula. Never throws.
 * @returns {{ok:true, value:number, formulaId, text, unit} | {ok:false, error, formulaId}}
 */
function calculate(formulaId, inputs = {}) {
  const formula = FORMULAS[formulaId];
  if (!formula) return { ok: false, formulaId, error: "unknown formula" };
  const clean = {};
  for (const name of formula.inputs) {
    const value = inputs?.[name];
    if (value === undefined || value === null || value === "") return { ok: false, formulaId, error: `missing ${name}` };
    const number = Number(value);
    if (!Number.isFinite(number)) return { ok: false, formulaId, error: `${name} is not a number` };
    clean[name] = number;
  }
  const problem = formula.validate ? formula.validate(clean) : null;
  if (problem) return { ok: false, formulaId, error: problem };
  const value = formula.run(clean);
  if (!Number.isFinite(value)) return { ok: false, formulaId, error: "result is not finite" };
  return { ok: true, formulaId, value, text: formula.text, unit: formula.unit, label: formula.label };
}

function trimNumber(value, decimals) {
  return Number(value.toFixed(decimals)).toLocaleString("en-US", { maximumFractionDigits: decimals });
}

/**
 * Display formatting. Money: $300k, $1.7M, $8.70. Fractions: 2.125%.
 * Percentage points: +15 pp.
 */
function formatValue(value, unit) {
  if (!Number.isFinite(value)) return "?";
  if (unit === "money") {
    const sign = value < 0 ? "−" : "";
    const abs = Math.abs(value);
    if (abs >= 1e9) return `${sign}$${trimNumber(abs / 1e9, 3)}B`;
    if (abs >= 1e6) return `${sign}$${trimNumber(abs / 1e6, 3)}M`;
    if (abs >= 1e4) return `${sign}$${trimNumber(abs / 1e3, 1)}k`;
    if (abs >= 100) return `${sign}$${trimNumber(abs, 0)}`;
    return `${sign}$${abs.toFixed(2)}`;
  }
  if (unit === "fraction") return `${trimNumber(value * 100, 4)}%`;
  if (unit === "pp") return `${value >= 0 ? "+" : "−"}${trimNumber(Math.abs(value) * 100, 4)} pp`;
  if (unit === "hours") return `${trimNumber(value, 1)} h`;
  if (unit === "months") return `${trimNumber(value, 1)} months`;
  if (unit === "count") return trimNumber(value, 2);
  return trimNumber(value, 4);
}

module.exports = { FORMULAS, calculate, formatValue };
