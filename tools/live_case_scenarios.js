"use strict";

// Live Product Case — synthetic practice cases.
//
// Every number here is invented training data. No company name, real fee,
// merchant or interview transcript belongs in this file: it ships with the
// code, and the cases must stay usable by anyone.
//
// A case is data, not code:
//   opening   the prompt the learner sees first (spoken by the "interviewer")
//   facts     structured facts the opening establishes
//   cards     extra information. `on_question` cards are revealed only when the
//             learner asks something that matches `ask`; `after_answer` cards
//             are pushed in order after each learner answer (twists, corrections,
//             challenges). A card never reveals the reference answer.
//   reference the model answer, shown only on request AFTER the learner has
//             answered at least once.
//   rubric    deterministic checks used for feedback (see live_product_case.js).

const SCENARIOS = Object.freeze([
  {
    id: "payment_cost",
    title: "Reduce payment processing costs",
    domain: "finance_payments",
    opening: "We spend $2M a year on payment processing fees. Leadership wants a 15% reduction without harming checkout completion. How would you approach it?",
    facts: [
      { key: "annual_processing_fees", value: 2_000_000 },
      { key: "reduction_target", value: 0.15 },
    ],
    constraints: ["protect_completion"],
    cards: [
      { id: "volume", kind: "on_question", ask: /volume|gmv|tpv|process(ed|ing)? (volume|amount)|how much .*(process|pay)/i,
        text: "Annual processed payment volume is $100M.",
        facts: [{ key: "annual_volume", value: 100_000_000 }] },
      { id: "mix", kind: "on_question", ask: /mix|method|card|bank|ach|breakdown|segment|which (payments|customers)/i,
        text: "About $20M of card volume could move to bank payments. Cards cost 2%, bank payments 0.5%, and we would pay a 0.5% cashback incentive.",
        facts: [
          { key: "shift_volume", value: 20_000_000 },
          { key: "card_fee_rate", value: 0.02 },
          { key: "bank_fee_rate", value: 0.005 },
          { key: "incentive_rate", value: 0.005 },
        ] },
      { id: "completion", kind: "on_question", ask: /conversion|completion|success rate|approval/i,
        text: "Checkout completion is 92%, similar across payment methods." },
      { id: "reluctance", kind: "after_answer",
        text: "Pilot research says customers are reluctant to switch. Only about $5M would realistically move to bank payments.",
        facts: [{ key: "shift_volume", value: 5_000_000, op: "correct" }] },
      { id: "no_migration", kind: "after_answer",
        text: "One more constraint: no payment-provider migration is allowed this year.",
        constraints: ["no_psp_migration"] },
      { id: "volume_correction", kind: "after_answer",
        text: "Correction: annual volume is actually $80M. Fees are still $2M.",
        facts: [{ key: "annual_volume", value: 80_000_000, op: "correct" }] },
      { id: "causality", kind: "after_answer", challenge: true,
        text: "Say completion went up during your pilot. How do you know the pilot caused it?" },
      { id: "summary", kind: "after_answer", challenge: true,
        text: "Summarize your recommendation in 30 seconds." },
    ],
    reference: "Target is $300k a year (15% of $2M). With $80M volume that moves the effective rate from 2.5% to 2.125%. Bank payments at $5M realistic shift save about $50k net of fees and incentive, so they cannot close the gap alone. Recommendation: negotiate pricing on the card volume where we have leverage, and run a bank-payment pilot in one eligible segment in parallel; no migration this year. Validate with a randomized or matched holdout, measure net cost per captured dollar, and guard checkout completion, returns and settlement time. If negotiation fails and the pilot shows low uptake, revisit routing next year.",
    rubric: {
      asks: [/volume|gmv|mix|method|breakdown|segment|baseline/i],
      decision: /\b(i would|i'd|recommend|my recommendation|i choose|prioriti[sz]e|go with|start with)\b/i,
      guardrail: /completion|conversion|return|chargeback|settlement|guardrail|churn|fraud/i,
      validation: /pilot|test|experiment|holdout|cohort|a\/b|random|validate/i,
      causal: /control|holdout|random|cohort|comparison group|a\/b|counterfactual|baseline period|matched/i,
      forbiddenAfter: { constraint: "no_psp_migration", pattern: /\b(migrate|switch provider|change psp|move to (a )?(new|cheaper) (psp|provider))\b/i },
    },
  },
  {
    id: "psp_comparison",
    title: "Cheaper provider vs better completion",
    domain: "finance_payments",
    opening: "Provider A charges 1.5% and completes 92% of payments. Provider B charges 1.8% and completes 96%. Take 1,000 attempts of $100 each. Which provider would you choose?",
    facts: [
      { key: "psp_attempts", value: 1000 },
      { key: "order_value", value: 100 },
      { key: "psp_a_completion", value: 0.92 },
      { key: "psp_a_fee_rate", value: 0.015 },
      { key: "psp_b_completion", value: 0.96 },
      { key: "psp_b_fee_rate", value: 0.018 },
    ],
    cards: [
      { id: "contribution", kind: "on_question", ask: /contribution|margin|profit|earn|revenue per order/i,
        text: "Contribution before processing fees is $12 per completed order.",
        facts: [{ key: "contribution_per_order", value: 12 }] },
      { id: "comparable", kind: "on_question", ask: /same (traffic|customers|segment)|comparable|mix|market|region/i,
        text: "The completion figures come from different markets, so traffic is not directly comparable." },
      { id: "contribution_correction", kind: "after_answer",
        text: "Correction from Finance: contribution is only $5 per completed order.",
        facts: [{ key: "contribution_per_order", value: 5, op: "correct" }] },
      { id: "settlement", kind: "after_answer",
        text: "Provider B also settles funds two days later than A. Does that change anything?" },
      { id: "causality", kind: "after_answer", challenge: true,
        text: "If you moved 10% of traffic to B and completion rose, how would you know B caused it?" },
      { id: "summary", kind: "after_answer", challenge: true, text: "Summarize your decision." },
    ],
    reference: "B completes 40 more orders per 1,000 attempts but costs $348 more in fees, so break-even is $8.70 contribution per extra order. At $12 contribution B nets $132 more per 1,000 attempts; at $5 A nets $148 more. With $5 contribution, keep A and do not migrate on fees alone. The completion gap also comes from different markets, so run a randomized routing pilot on comparable traffic before deciding, and price the working-capital cost of B's slower settlement.",
    rubric: {
      asks: [/contribution|margin|profit|comparable|same traffic|mix/i],
      decision: /\b(i would|i'd|recommend|choose|go with|stay with|keep)\b/i,
      guardrail: /fraud|chargeback|settlement|cash|latency|reliab|guardrail/i,
      validation: /pilot|test|routing|random|split|experiment|validate/i,
      causal: /random|control|holdout|comparable|split traffic|a\/b|matched/i,
    },
  },
  {
    id: "courier_adjustments",
    title: "Recover courier adjustments without losing trust",
    domain: "finance_payments",
    opening: "We have $2M a year of validated, recoverable courier adjustments and recover 70% of it. The goal is 85%. Merchants complain about surprise charges. What would you build?",
    facts: [
      { key: "recoverable_amount", value: 2_000_000 },
      { key: "recovery_rate_current", value: 0.7 },
      { key: "recovery_rate_target", value: 0.85 },
    ],
    cards: [
      { id: "opex", kind: "on_question", ask: /cost|opex|operat|team|effort|invest/i,
        text: "Running the improved process costs about $50k a year extra; the build is about $100k one-time.",
        facts: [{ key: "incremental_opex", value: 50_000 }, { key: "one_time_cost", value: 100_000 }] },
      { id: "where_lost", kind: "on_question", ask: /where|why|root|cause|break ?down|stage|match|notif/i,
        text: "Most of the unrecovered value comes from invoices we could not match to a shipment." },
      { id: "disputes", kind: "after_answer",
        text: "After launch, recovery rises but disputes go up 30%. What do you do?" },
      { id: "no_auto_charge", kind: "after_answer",
        text: "Finance adds a rule: ambiguous charges must never be collected automatically.",
        constraints: ["no_auto_charge_ambiguous"] },
      { id: "summary", kind: "after_answer", challenge: true, text: "Summarize your recommendation." },
    ],
    reference: "Going from 70% to 85% on $2M recovers $300k more a year; net of $50k opex that is $250k, and the $100k build pays back in about 4.8 months. Since unmatched invoices dominate, fix matching first, then show merchants the reason, evidence and dispute path. Pause or narrow the rollout if disputes reflect wrong charges; never auto-collect ambiguous records. Measure mature-cohort recovery rate with incorrect-charge rate, upheld disputes and complaints as guardrails.",
    rubric: {
      asks: [/where|why|root|stage|match|cost|opex/i],
      decision: /\b(i would|i'd|recommend|start with|prioriti[sz]e|first)\b/i,
      guardrail: /dispute|complaint|trust|incorrect|duplicate|churn|guardrail/i,
      validation: /pilot|test|one carrier|narrow|validate|cohort/i,
      causal: /control|holdout|random|cohort|comparison|matched/i,
    },
  },
]);

function getScenario(id) {
  return SCENARIOS.find((scenario) => scenario.id === id) || null;
}

function listScenarios() {
  return SCENARIOS.map(({ id, title, domain, opening }) => ({ id, title, domain, opening }));
}

module.exports = { SCENARIOS, getScenario, listScenarios };
