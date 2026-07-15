#!/usr/bin/env node
/**
 * Seed script: creates demo wallets and funds them for testing.
 * Usage: node scripts/seed.mjs
 */
const API = process.env.API_URL ?? 'http://localhost:3001';
const TENANT = '00000000-0000-0000-0000-000000000001';

async function api(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

async function main() {
  console.log('Seeding demo data...\n');

  const users = ['alice', 'bob', 'merchant-001'];
  const wallets = [];

  for (const owner of users) {
    const type = owner.startsWith('merchant') ? 'merchant_wallet' : 'user_wallet';
    const w = await api('POST', '/api/v1/wallets', {
      owner_id: owner,
      owner_type: owner.startsWith('merchant') ? 'merchant' : 'user',
      account_type: type,
      currency: 'USD',
      tenant_id: TENANT,
    });
    wallets.push(w);
    console.log(`  Created wallet: ${owner} → ${w.id}`);
  }

  const amounts = [100000, 50000, 250000]; // $1000, $500, $2500
  for (let i = 0; i < wallets.length; i++) {
    const result = await api('POST', '/api/v1/deposits', {
      to_account_id: wallets[i].id,
      amount_minor: amounts[i],
      currency: 'USD',
      idempotency_key: `seed-deposit-${wallets[i].id}`,
      tenant_id: TENANT,
      actor: 'seed-script',
    });
    console.log(`  Deposited $${(amounts[i] / 100).toFixed(2)} → ${wallets[i].owner_id} (txn: ${result.transaction_id})`);
  }

  const xfer = await api('POST', '/api/v1/transfers', {
    from_account_id: wallets[0].id,
    to_account_id: wallets[1].id,
    amount_minor: 2500,
    currency: 'USD',
    idempotency_key: 'seed-transfer-001',
    description: 'Seed transfer alice → bob',
    tenant_id: TENANT,
  });
  console.log(`  Transfer alice → bob $25.00 (txn: ${xfer.transaction_id})`);

  console.log('\nSeed complete. Open http://localhost:3000 to view dashboard.');
}

main().catch((err) => {
  console.error('Seed failed:', err.message);
  process.exit(1);
});
