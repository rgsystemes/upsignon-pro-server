import { describe, it, expect, beforeEach } from '@jest/globals';
import { getStatsByBank, getStatsByReseller, getNbVaults } from '../../../src/helpers/serverStatus';
import { cleanDatabase } from '../../setup/testHelpers';
import { addTestBanks, testBanks } from '../../fixtures/banks';
import { addTestUsers } from '../../fixtures/users';
import { db } from '../../../src/helpers/db';

describe('getStatsByBank', () => {
  beforeEach(async () => {
    await cleanDatabase();
    await addTestBanks();
    await addTestUsers();
  });

  it('includes the deactivated flag for each bank', async () => {
    await db.query('UPDATE banks SET deactivated=true WHERE id=$1', [testBanks[0].id]);

    const stats = JSON.parse(await getStatsByBank());

    const bank1 = stats.find((s: any) => s.id === testBanks[0].id);
    const bank2 = stats.find((s: any) => s.id === testBanks[1].id);
    expect(bank1.deactivated).toBe(true);
    expect(bank2.deactivated).toBeFalsy();
  });
});

describe('getNbVaults', () => {
  beforeEach(async () => {
    await cleanDatabase();
    await addTestBanks();
    await addTestUsers();
  });

  it('still counts vaults of a deactivated bank (reported to ADV as-is)', async () => {
    expect(await getNbVaults()).toBe('5');

    await db.query('UPDATE banks SET deactivated=true WHERE id=$1', [testBanks[1].id]);

    expect(await getNbVaults()).toBe('5');
  });
});

describe('getStatsByReseller', () => {
  let resellerId: string;

  beforeEach(async () => {
    await cleanDatabase();
    await addTestBanks();
    await addTestUsers();
    const resellerRes = await db.query(
      "INSERT INTO resellers (name) VALUES ('Test reseller') RETURNING id",
    );
    resellerId = resellerRes.rows[0].id;
    await db.query('UPDATE banks SET reseller_id=$1 WHERE id=ANY($2::int[])', [
      resellerId,
      [testBanks[0].id, testBanks[1].id],
    ]);
  });

  it('counts vaults from every bank of the reseller, deactivated or not', async () => {
    await db.query('UPDATE banks SET deactivated=true WHERE id=$1', [testBanks[1].id]);

    const stats = JSON.parse(await getStatsByReseller());
    const resellerStats = stats.find((s: any) => s.id === resellerId);
    expect(parseInt(resellerStats.nb_vaults, 10)).toBe(5);
  });

  it('includes a per-bank nb_users and deactivated breakdown', async () => {
    await db.query('UPDATE banks SET deactivated=true WHERE id=$1', [testBanks[1].id]);

    const stats = JSON.parse(await getStatsByReseller());
    const resellerStats = stats.find((s: any) => s.id === resellerId);
    const bank1 = resellerStats.banks.find((b: any) => b.id === testBanks[0].id);
    const bank2 = resellerStats.banks.find((b: any) => b.id === testBanks[1].id);
    expect(parseInt(bank1.nb_users, 10)).toBe(3);
    expect(bank1.deactivated).toBeFalsy();
    expect(parseInt(bank2.nb_users, 10)).toBe(2);
    expect(bank2.deactivated).toBe(true);
  });
});
