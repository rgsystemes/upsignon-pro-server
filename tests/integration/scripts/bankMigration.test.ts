import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PoolClient } from 'pg';
import { getDbPool } from '../../setup/testHelpers';

/* eslint-disable @typescript-eslint/no-var-requires */
const {
  exportDbAndSetRedirection,
  getBanksLinkedByShamir,
} = require('../../../scripts/bankDataExportAndSetRedirection');
const { importBank } = require('../../../scripts/bankDataImport');
const { importAllBanks } = require('../../../scripts/importAllBanks');
/* eslint-enable @typescript-eslint/no-var-requires */

/*
 * Exports banks, empties the database (which stands for the target server) and imports them back with new ids.
 *
 * Bank A (id 1): alice (1) and bob (2). Bank B (id 2): carol (3). Bank C (id 3): dave (4).
 * carol is a shareholder of bank A's Shamir config, and bob of bank B's one: whatever the order in which
 * the banks are imported, one of them references a user of a bank that comes later.
 */
describe('migration of banks sharing Shamir configs', () => {
  let client: PoolClient;
  let directory: string;

  beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bank-migration-'));
    client = await getDbPool().connect();
    await client.query(`
      INSERT INTO banks (id, name) VALUES (1, 'Bank A'), (2, 'Bank B'), (3, 'Bank C');
      INSERT INTO users (id, email, bank_id, signing_public_key) VALUES
        (1, 'alice@a.com', 1, 'keyAlice'), (2, 'bob@a.com', 1, 'keyBob'),
        (3, 'carol@b.com', 2, 'keyCarol'), (4, 'dave@c.com', 3, 'keyDave');
      INSERT INTO user_devices (id, user_id, bank_id, device_unique_id) VALUES (1, 1, 1, '11111111-1111-4111-8111-111111111111');
      INSERT INTO shamir_configs (id, name, min_shares, is_active, bank_id, change) VALUES
        (1, 'Shamir A', 2, true, 1, '{}'), (2, 'Shamir B', 1, true, 2, '{}');
      INSERT INTO shamir_holders (vault_id, shamir_config_id, nb_shares) VALUES
        (1, 1, 1), (3, 1, 2), (2, 2, 1);
      INSERT INTO shamir_shares (vault_id, holder_vault_id, shamir_config_id, closed_shares) VALUES
        (1, 1, 1, '{shareAlice}'), (1, 3, 1, '{shareCarol1,shareCarol2}'), (3, 2, 2, '{shareBob}');
      INSERT INTO shamir_recovery_requests (vault_id, shamir_config_id, creator_device_id, status, approved_by, denied_by)
        VALUES (1, 1, 1, 'PENDING', '{3}', '{1}');
      SELECT setval(pg_get_serial_sequence('users', 'id'), 1000);
      SELECT setval(pg_get_serial_sequence('user_devices', 'id'), 2000);
      SELECT setval(pg_get_serial_sequence('shamir_configs', 'id'), 3000);
    `);
  });

  afterEach(() => {
    client.release();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const exportBanks = async (bankIds: number[]) => {
    for (const bankId of bankIds) {
      const data = await exportDbAndSetRedirection(bankId, client);
      fs.writeFileSync(path.join(directory, `bank_${bankId}.json`), JSON.stringify(data));
    }
    await client.query('TRUNCATE banks, users, shamir_configs CASCADE');
  };

  const getRows = async (query: string) => (await client.query(query)).rows;
  const countBanks = async () => (await getRows('SELECT id FROM banks')).length;

  it('should link the shareholders of other banks to their new vault', async () => {
    await exportBanks([1, 2, 3]);
    await importAllBanks(client, directory, null);

    expect(
      await getRows(`
        SELECT sc.name, u.email, sh.nb_shares
        FROM shamir_holders sh
        INNER JOIN shamir_configs sc ON sc.id = sh.shamir_config_id
        LEFT JOIN users u ON u.id = sh.vault_id
        ORDER BY sc.name, u.email`),
    ).toEqual([
      { name: 'Shamir A', email: 'alice@a.com', nb_shares: 1 },
      { name: 'Shamir A', email: 'carol@b.com', nb_shares: 2 },
      { name: 'Shamir B', email: 'bob@a.com', nb_shares: 1 },
    ]);
    expect(
      await getRows(`
        SELECT sc.name, u.email, hu.email AS holder, ss.closed_shares
        FROM shamir_shares ss
        INNER JOIN shamir_configs sc ON sc.id = ss.shamir_config_id
        INNER JOIN users u ON u.id = ss.vault_id
        INNER JOIN users hu ON hu.id = ss.holder_vault_id
        ORDER BY sc.name, hu.email`),
    ).toEqual([
      {
        name: 'Shamir A',
        email: 'alice@a.com',
        holder: 'alice@a.com',
        closed_shares: ['shareAlice'],
      },
      {
        name: 'Shamir A',
        email: 'alice@a.com',
        holder: 'carol@b.com',
        closed_shares: ['shareCarol1', 'shareCarol2'],
      },
      { name: 'Shamir B', email: 'carol@b.com', holder: 'bob@a.com', closed_shares: ['shareBob'] },
    ]);
    // the approvals and refusals, including those of another bank's user, are kept with the new ids
    expect(
      await getRows(`
        SELECT u.email, sc.name, ud.device_unique_id,
          (SELECT email FROM users WHERE id = srr.approved_by[1]) AS approved_by,
          (SELECT email FROM users WHERE id = srr.denied_by[1]) AS denied_by
        FROM shamir_recovery_requests srr
        INNER JOIN users u ON u.id = srr.vault_id
        INNER JOIN shamir_configs sc ON sc.id = srr.shamir_config_id
        INNER JOIN user_devices ud ON ud.id = srr.creator_device_id`),
    ).toEqual([
      {
        email: 'alice@a.com',
        name: 'Shamir A',
        device_unique_id: '11111111-1111-4111-8111-111111111111',
        approved_by: 'carol@b.com',
        denied_by: 'alice@a.com',
      },
    ]);
    // the ids have really changed
    expect(await getRows('SELECT id FROM users WHERE id <= 1000')).toEqual([]);
  });

  it('should refuse a bank whose shareholders are missing, without importing anything', async () => {
    await exportBanks([1]);
    const data = JSON.parse(fs.readFileSync(path.join(directory, 'bank_1.json'), 'utf8'));

    await expect(importBank(data, client)).rejects.toThrow(/"Bank A": missing vault ids 3/);
    expect(await countBanks()).toBe(0);
  });

  it('should not import any bank if one of them fails', async () => {
    await exportBanks([1, 2, 3]);
    const file = path.join(directory, 'bank_3.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.bank.public_id = 'not-a-uuid'; // rejected by the database, after banks A and B have been inserted
    fs.writeFileSync(file, JSON.stringify(data));

    await expect(importAllBanks(client, directory, null)).rejects.toThrow();
    expect(await countBanks()).toBe(0);
  });

  it('should refuse banks whose user ids are ambiguous', async () => {
    await exportBanks([3]);
    fs.copyFileSync(path.join(directory, 'bank_3.json'), path.join(directory, 'copy.json'));

    await expect(importAllBanks(client, directory, null)).rejects.toThrow(/present several times/);
    expect(await countBanks()).toBe(0);
  });

  it('should still import a bank without external shareholder alone', async () => {
    await exportBanks([3]);
    const data = JSON.parse(fs.readFileSync(path.join(directory, 'bank_3.json'), 'utf8'));

    await importBank(data, client);
    expect(await getRows('SELECT email FROM users')).toEqual([{ email: 'dave@c.com' }]);
  });

  it('should detect the banks linked by a Shamir config, in both directions', async () => {
    await client.query('DELETE FROM shamir_shares WHERE shamir_config_id = 2');
    await client.query('DELETE FROM shamir_configs WHERE id = 2');

    expect(await getBanksLinkedByShamir(1, client)).toEqual(['Bank B (id 2)']); // carol is a shareholder of bank A
    expect(await getBanksLinkedByShamir(2, client)).toEqual(['Bank A (id 1)']);
    expect(await getBanksLinkedByShamir(3, client)).toEqual([]);
  });
});
