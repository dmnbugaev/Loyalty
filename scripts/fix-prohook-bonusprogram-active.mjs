#!/usr/bin/env node
/**
 * Re-activates the ProHook MoySklad loyalty program («Лояльность ПроХук
 * (балансы ведёт Лоя)»). The program is the switch that makes the MoySklad
 * POS call the LoyaltyAPI endpoints (search/recalc/verify/finalize); with
 * active=false the registers stopped calling on 18-19.12 and ProHook buyers
 * stopped earning points entirely (2 accrual entries on 19.12 vs 339 on
 * 17.12). The owner approved the re-activation on 18.12 (see
 * docs/operations/LOYALTYAPI-INTEGRATION.md); this script restores that
 * state.
 *
 * Full-document PUT (read-modify-write) so no program config field is lost.
 * Dry-run by default; pass --apply to write.
 *
 * Usage: node --env-file=.env scripts/fix-prohook-bonusprogram-active.mjs [--apply]
 */
const MS_BASE = 'https://api.moysklad.ru/api/remap/1.2';
const token = process.env.MOYSKLAD_TOKEN_PROHOOK;
if (!token) throw new Error('MOYSKLAD_TOKEN_PROHOOK is not configured');
const apply = process.argv.includes('--apply');

const headers = {
  Authorization: `Bearer ${token}`,
  'Content-Type': 'application/json',
  Accept: 'application/json;charset=utf-8',
};

const listResponse = await fetch(`${MS_BASE}/entity/bonusprogram`, { headers });
if (!listResponse.ok) {
  throw new Error(`GET bonusprogram -> HTTP ${listResponse.status}: ${(await listResponse.text()).slice(0, 200)}`);
}
const programs = (await listResponse.json()).rows ?? [];
if (programs.length === 0) throw new Error('no bonus programs on the ProHook account');
for (const p of programs) {
  console.log(
    `program ${p.id} | ${p.name} | active=${p.active} | allAgents=${p.allAgents} | archived=${p.archived ?? false}`,
  );
}
const program = programs[0];
// The documented safe config (docs/operations/LOYALTYAPI-INTEGRATION.md):
// earn rate 0 — MoySklad must not accrue its own points on top of Loya's
// ledger (double accrual), and maxPaidRatePercents 0 — no native spending.
if (program.active === true && detailEarnRate(program) === 0) {
  console.log('already active with earn rate 0 — nothing to do');
  process.exit(0);
}

function detailEarnRate(p) {
  return p.earnRateRoublesToPoint ?? 1;
}

// Full read-modify-write: keep every documented config field intact.
const detailResponse = await fetch(`${MS_BASE}/entity/bonusprogram/${program.id}`, { headers });
if (!detailResponse.ok) {
  throw new Error(`GET bonusprogram/${program.id} -> HTTP ${detailResponse.status}`);
}
const detail = await detailResponse.json();
console.log(
  'current config:',
  JSON.stringify(
    Object.fromEntries(
      Object.entries(detail).filter(([key]) =>
        ['name', 'active', 'allAgents', 'earnRateRoublesToPoint', 'earnRatePoints', 'maxPaidRatePercents', 'maxPointsPerSale', 'welcomeBonusesEnabled', 'welcomeBonusAmount', 'redemptionEnabled', 'minRedemptionAmount'].includes(key),
      ),
    ),
  ),
);

if (!apply) {
  console.log(
    `dry-run only — rerun with --apply to set active=true, earnRateRoublesToPoint=0 (now active=${detail.active}, earnRate=${detail.earnRateRoublesToPoint})`,
  );
  process.exit(0);
}

const updateResponse = await fetch(`${MS_BASE}/entity/bonusprogram/${program.id}`, {
  method: 'PUT',
  headers,
  body: JSON.stringify({
    ...detail,
    active: true,
    earnRateRoublesToPoint: 0,
    maxPaidRatePercents: 0,
  }),
});
if (!updateResponse.ok) {
  throw new Error(`PUT bonusprogram/${program.id} -> HTTP ${updateResponse.status}: ${(await updateResponse.text()).slice(0, 300)}`);
}
const updated = await updateResponse.json();
console.log(`updated: ${updated.name} active=${updated.active}`);
