# Alerts and the dark store action plan

This guide is for the people who run and support QCP.

## Dark store action plan (Locations › Action plan)

QCP builds the plan from the latest Blinkit Location analytics snapshot. It is rebuilt:
- after every successful location sync, and
- when someone presses **Refresh plan**.

Blinkit keeps a product live at a dark store only while it meets its level's target by the end of the assessment period. The target is average daily **units or value** per store.

| Group | When | Ordered by |
|---|---|---|
| May be delisted | live, below both targets, assessment ends within `EXPANSION_RISK_DAYS` (14) | gap to target × urgency |
| Blinkit recall | Blinkit remark says recall / redistribution | gap to target |
| Launch opportunity | `LAUNCH_AWAITED` at an eligible store | the product's average ₹/day in that city |
| Beating target | meets units or value, availability fine | how far above target |

**Causes, shown as tags on each line:**
- stock: availability below target, or less than 7 days of stock cover
- search rank: not found, or below #10 in the store's area search
- no ads: no active campaign covers that city
- complaints: complaints above target
- low demand: none of the above

**Sales at stake** = daily value gap to target × days left.

**AI review:** three specialists (Operations, Growth, Risk) review the top `EXPANSION_AI_LIMIT` (30) risky lines. They give a verdict (Act / Review / Let go) with one sentence each.
- They never change numbers.
- Without `MODEL_ACCESS_KEY` the plan is rule-based, and the page says so.

**Decisions:** Will act / Done / Dismiss. A decision survives a rebuild of the same snapshot.

**Track record:** the next snapshot records, for each accepted line, whether the product met its target, is still live, or was delisted.

**Weekly email:** the first plan creates a weekly schedule (Monday 9 AM, PDF) of the "Dark Store Action Plan" report. It goes to the default report recipients. Edit or delete it in Reports › Schedules.

Nothing is ever changed on Blinkit. Everything here is a suggestion.

## Alerts (Alerts page, header bell)

Every organization gets eight rules, all on by default. Change them in **Alerts › Rules**.

| Rule | Default |
|---|---|
| Sales drop | yesterday ≥ 30% below the median of the same weekday over the last 4 weeks (min ₹500/day) |
| Out of stock | sellable 0 for an item that sold in the last 30 days |
| Low stock | under 7 days of cover |
| Availability drop | +10 product × store lines below the availability target vs. the previous snapshot |
| Search rank drop | organic rank worse by ≥ 5 positions, or gone, for a keyword + area |
| Ad spend spike / low ROAS | spend ≥ 2× the 7-day average, or ROAS < 1 (min ₹200 spend) |
| Price change | own or competitor price moved ≥ 10% between searches |
| Delist risk | action-plan lines with ≤ 7 days left |

**When rules are checked:**
- After each sync, only the types that the new data can change.
- Every hour (minute 23).
- On demand, with **Check now**.

**No repeats:** the same item never alerts again within the rule's cooldown (default 24 h). The key is rule + item + cooldown window.

**Email:**
- One **daily digest at 9 AM IST** (`ALERT_DIGEST_CRON`) per organization, with every new alert.
- It goes to the rule's extra recipients plus the default report recipients (Reports › Settings).
- It is sent through the report email pipeline, so it has retries and appears in the email history.
- An AI summary at the top is used only if every number in it appears in the alerts.

**Permissions:**
- Everyone can see alerts and acknowledge them.
- Analysts and above can change rules (`alert:update`).
- The action plan needs `inventory:read` to view and `inventory:update` to decide.

## AI calls

Every model call goes through `lib/ai/client.ts`. It uses the same `MODEL_ACCESS_KEY`, `AI_INFERENCE_BASE_URL` and `AI_NORMALIZER_MODEL` as the Ads agents.

Each call is logged in `AiCall`: purpose, model, prompt version, tokens, time and ok/error. The prompt content is never stored.

## Migration

`0031_alerts_expansion_ai` only adds tables, columns and enum values; it deletes nothing. To roll it back, run `prisma/migrations/0031_alerts_expansion_ai/down.sql` by hand.
