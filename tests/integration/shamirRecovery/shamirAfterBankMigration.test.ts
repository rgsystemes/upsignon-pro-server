import { beforeEach, describe, it, expect } from '@jest/globals';
import { Request, Response } from 'express';
import libsodium from 'libsodium-wrappers';
import { signShamirConfigChange } from '../../../src/api2/routes/shamirRecovery/signShamirConfigChange';
import { retrieveShamirConfigChangeToApprove } from '../../../src/api2/routes/shamirRecovery/retrieveShamirConfigChangeToApprove';
import { cleanDatabase } from '../../setup/testHelpers';
import { addTestUsers, signingKeys, testUsers } from '../../fixtures/users';
import { addTestBanks, testBanks } from '../../fixtures/banks';
import {
  addTestShamirConfigs,
  approvingSignaturesConfig3,
  config1Approved,
  config2Approved,
  config3Pending,
  rawConfig3Change,
} from '../../fixtures/shamirConfigs';
import {
  addTestShamirHolders,
  holdersConfig1,
  holdersConfig2,
  holdersConfig3,
} from '../../fixtures/shamirHolders';

jest.mock('../../../src/api2/helpers/authorizationChecks', () => ({
  checkBasicAuth2: jest.fn(),
}));
jest.mock('../../../src/emails/shamir/sendShamirConfigChangeApproved', () => ({
  sendShamirConfigChangeApprovedToAdminsCCTrustedPersons: jest.fn(),
}));
jest.mock('../../../src/emails/shamir/sendShamirConfigChangeRejected', () => ({
  sendShamirConfigChangeRejectedToAdminsCCTrustedPersons: jest.fn(),
}));
jest.mock('../../../src/helpers/logger', () => ({
  logInfo: jest.fn(),
  logError: jest.fn(),
}));

import { checkBasicAuth2 } from '../../../src/api2/helpers/authorizationChecks';
import { db } from '../../../src/helpers/db';
import { sendShamirConfigChangeApprovedToAdminsCCTrustedPersons } from '../../../src/emails/shamir/sendShamirConfigChangeApproved';

/*
 * Simulates a bank migrated from another server (on-premise -> SaaS):
 *   - the users and the configs got new database ids,
 *   - the signed `change` footprints and the signatures made before the migration kept the original ids,
 *   - on this server, the original ids designate data of other banks.
 */
const USER_ID_OFFSET = 100;
const CONFIG_ID_OFFSET = 10;
const migratedUserId = (originalId: number) => originalId + USER_ID_OFFSET;
const migratedConfigId = (originalId: number) => originalId + CONFIG_ID_OFFSET;

// A config of another bank whose id is the original id of the migrated "Shamir 2" config.
const otherBankConfigId = config2Approved.id;
// A user of another bank whose id is the original id of a migrated shareholder.
const strangerUser = {
  id: testUsers[0].id,
  email: 'stranger@otherbank.com',
  bankId: 2,
  signingPublicKey: signingKeys.key6.public,
};

const mockRes = () => {
  return {
    status: jest.fn().mockReturnThis(),
    end: jest.fn(),
    json: jest.fn(),
  } as unknown as Response;
};

const mockCheckBasicAuth2Success = (originalUserId: number) => {
  const bankId = testUsers.find((tu) => tu.id === originalUserId)!.bank_id;
  const b = testBanks.find((tb) => tb.id === bankId)!;
  (checkBasicAuth2 as jest.Mock<any>).mockResolvedValue({
    granted: true,
    userId: migratedUserId(originalUserId),
    bankIds: {
      publicId: b.public_id,
      internalId: b.id,
    },
  });
};

const signConfig3Change = (privateKey: string, signedAt: string) => {
  const message = JSON.stringify({
    configChange: rawConfig3Change,
    shamirConfigId: migratedConfigId(config3Pending.id),
    signedAt,
    approved: true,
  });
  return libsodium.to_base64(
    libsodium.crypto_sign_detached(
      libsodium.from_string(message),
      libsodium.from_base64(privateKey, libsodium.base64_variants.ORIGINAL),
    ),
    libsodium.base64_variants.ORIGINAL,
  );
};

const setupMigratedBank = async () => {
  await addTestBanks();
  await addTestUsers(USER_ID_OFFSET);
  await db.query(
    'INSERT INTO users (id, email, bank_id, signing_public_key) VALUES ($1, $2, $3, $4)',
    [strangerUser.id, strangerUser.email, strangerUser.bankId, strangerUser.signingPublicKey],
  );
  await addTestShamirConfigs([
    { ...config1Approved, id: migratedConfigId(config1Approved.id), is_active: false },
    { ...config2Approved, id: migratedConfigId(config2Approved.id), is_active: true },
    {
      ...config3Pending,
      id: migratedConfigId(config3Pending.id),
      is_active: false,
      // signatures of holders 2 and 5 made before the migration (original ids and config id)
      change_signatures: [approvingSignaturesConfig3[1], approvingSignaturesConfig3[3]],
    },
    {
      ...config1Approved,
      id: otherBankConfigId,
      name: 'Other bank config',
      bank_id: 2,
      is_active: true,
      created_at: new Date('2023-01-01T00:00:00Z'),
    },
  ]);
  await addTestShamirHolders(
    [...holdersConfig1, ...holdersConfig2, ...holdersConfig3].map((h) => ({
      ...h,
      id: h.id + 100,
      vault_id: migratedUserId(h.vault_id),
      shamir_config_id: migratedConfigId(h.shamir_config_id),
    })),
  );
};

// Simulates an original vault id that is also the new id of another shareholder:
// the signature made by user 2 before the migration carries the current id of user 1.
const setupCollidingHolderVaultId = async () => {
  await db.query('UPDATE shamir_configs SET change_signatures=$1 WHERE id=$2', [
    JSON.stringify([
      { ...approvingSignaturesConfig3[1], holderVaultId: migratedUserId(testUsers[0].id) },
      approvingSignaturesConfig3[3],
    ]),
    migratedConfigId(config3Pending.id),
  ]);
};

describe('Shamir config changes after a bank migration', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    await cleanDatabase();
    await libsodium.ready;
    await setupMigratedBank();
  });

  describe('signShamirConfigChange', () => {
    it('should accept the signature of a shareholder identified by their signing key and activate the right config', async () => {
      const u = testUsers[0];
      mockCheckBasicAuth2Success(u.id);
      const signedAt = '2024-06-01T10:00:00.000Z';

      const resMock = mockRes();
      await signShamirConfigChange(
        {
          body: {
            userEmail: u.email,
            shamirConfigId: migratedConfigId(config3Pending.id),
            signedAt,
            approved: true,
            signature: signConfig3Change(signingKeys.key1.private, signedAt),
          },
          headers: { 'accept-language': 'fr' },
        } as unknown as Request,
        resMock,
      );

      expect(resMock.status).toHaveBeenCalledWith(200);

      const configsRes = await db.query('SELECT id, is_active FROM shamir_configs ORDER BY id');
      const isActive = Object.fromEntries(configsRes.rows.map((r) => [r.id, r.is_active]));
      // 2 signatures made before the migration + 1 after = minShares (3) of the previous config
      expect(isActive[migratedConfigId(config3Pending.id)]).toBe(true);
      expect(isActive[migratedConfigId(config2Approved.id)]).toBe(false);
      // the config of the other bank whose id is the original id of the previous config is untouched
      expect(isActive[otherBankConfigId]).toBe(true);

      expect(sendShamirConfigChangeApprovedToAdminsCCTrustedPersons).toHaveBeenCalledWith(
        expect.objectContaining({
          bankId: 1,
          currentShamirConfigName: 'Shamir 2',
          nextShamirConfigName: 'Shamir 3',
          nbApprovers: 3,
          trustedPersonEmails: expect.not.arrayContaining([strangerUser.email]),
        }),
      );
    });

    it('should find the previous config by its footprint, not by its creation order', async () => {
      // A config of the same bank created at the same time as the pending one, with a higher id: it would be picked
      // if the previous config were only searched by creation order.
      const decoyConfigId = 999;
      await addTestShamirConfigs([
        {
          ...config1Approved,
          id: decoyConfigId,
          name: 'Decoy config',
          is_active: false,
          created_at: config3Pending.created_at,
        },
      ]);
      const u = testUsers[0];
      mockCheckBasicAuth2Success(u.id);
      const signedAt = '2024-06-01T10:00:00.000Z';

      const resMock = mockRes();
      await signShamirConfigChange(
        {
          body: {
            userEmail: u.email,
            shamirConfigId: migratedConfigId(config3Pending.id),
            signedAt,
            approved: true,
            signature: signConfig3Change(signingKeys.key1.private, signedAt),
          },
          headers: { 'accept-language': 'fr' },
        } as unknown as Request,
        resMock,
      );

      expect(resMock.status).toHaveBeenCalledWith(200);
      const configsRes = await db.query('SELECT id, is_active FROM shamir_configs ORDER BY id');
      const isActive = Object.fromEntries(configsRes.rows.map((r) => [r.id, r.is_active]));
      expect(isActive[migratedConfigId(config3Pending.id)]).toBe(true);
      expect(isActive[migratedConfigId(config2Approved.id)]).toBe(false);
      expect(isActive[decoyConfigId]).toBe(false);
      expect(sendShamirConfigChangeApprovedToAdminsCCTrustedPersons).toHaveBeenCalledWith(
        expect.objectContaining({ currentShamirConfigName: 'Shamir 2' }),
      );
    });

    it('should refuse the signature when no config of the bank matches the previous config', async () => {
      await db.query('UPDATE shamir_configs SET change=$1 WHERE id=$2', [
        config1Approved.change,
        migratedConfigId(config2Approved.id),
      ]);
      const u = testUsers[0];
      mockCheckBasicAuth2Success(u.id);
      const signedAt = '2024-06-01T10:00:00.000Z';

      const resMock = mockRes();
      await signShamirConfigChange(
        {
          body: {
            userEmail: u.email,
            shamirConfigId: migratedConfigId(config3Pending.id),
            signedAt,
            approved: true,
            signature: signConfig3Change(signingKeys.key1.private, signedAt),
          },
          headers: { 'accept-language': 'fr' },
        } as unknown as Request,
        resMock,
      );

      expect(resMock.status).toHaveBeenCalledWith(403);
      // nothing is stored, activated or deactivated
      const configsRes = await db.query(
        'SELECT id, is_active, change_signatures FROM shamir_configs',
      );
      const configs = Object.fromEntries(configsRes.rows.map((r) => [r.id, r]));
      expect(configs[migratedConfigId(config3Pending.id)].is_active).toBe(false);
      expect(configs[migratedConfigId(config3Pending.id)].change_signatures).toHaveLength(2);
      expect(configs[migratedConfigId(config2Approved.id)].is_active).toBe(true);
    });

    it('should detect a signature made before the migration by the same shareholder', async () => {
      const u = testUsers[1]; // signed before the migration with holderVaultId 2
      mockCheckBasicAuth2Success(u.id);
      const signedAt = '2024-06-01T10:00:00.000Z';

      const resMock = mockRes();
      await signShamirConfigChange(
        {
          body: {
            userEmail: u.email,
            shamirConfigId: migratedConfigId(config3Pending.id),
            signedAt,
            approved: true,
            signature: signConfig3Change(signingKeys.key2.private, signedAt),
          },
          headers: { 'accept-language': 'fr' },
        } as unknown as Request,
        resMock,
      );

      expect(resMock.status).toHaveBeenCalledWith(403);
      expect(resMock.json).toHaveBeenCalledWith({ error: 'already_signed' });
    });

    it('should accept a shareholder whose new id is the original id of another shareholder who already signed', async () => {
      await setupCollidingHolderVaultId();
      const u = testUsers[0];
      mockCheckBasicAuth2Success(u.id);
      const signedAt = '2024-06-01T10:00:00.000Z';

      const resMock = mockRes();
      await signShamirConfigChange(
        {
          body: {
            userEmail: u.email,
            shamirConfigId: migratedConfigId(config3Pending.id),
            signedAt,
            approved: true,
            signature: signConfig3Change(signingKeys.key1.private, signedAt),
          },
          headers: { 'accept-language': 'fr' },
        } as unknown as Request,
        resMock,
      );

      expect(resMock.status).toHaveBeenCalledWith(200);
      // the 3 signatures are counted, although two of them carry the same holderVaultId
      const configsRes = await db.query('SELECT is_active FROM shamir_configs WHERE id=$1', [
        migratedConfigId(config3Pending.id),
      ]);
      expect(configsRes.rows[0].is_active).toBe(true);
    });

    it('should reject a user whose id is the original id of a shareholder', async () => {
      (checkBasicAuth2 as jest.Mock<any>).mockResolvedValue({
        granted: true,
        userId: strangerUser.id,
        bankIds: { publicId: testBanks[0].public_id, internalId: testBanks[0].id },
      });
      const signedAt = '2024-06-01T10:00:00.000Z';

      const resMock = mockRes();
      await signShamirConfigChange(
        {
          body: {
            userEmail: strangerUser.email,
            shamirConfigId: migratedConfigId(config3Pending.id),
            signedAt,
            approved: true,
            signature: signConfig3Change(signingKeys.key6.private, signedAt),
          },
          headers: { 'accept-language': 'fr' },
        } as unknown as Request,
        resMock,
      );

      expect(resMock.status).toHaveBeenCalledWith(403);
      const configsRes = await db.query(
        'SELECT change_signatures FROM shamir_configs WHERE id=$1',
        [migratedConfigId(config3Pending.id)],
      );
      expect(configsRes.rows[0].change_signatures).toHaveLength(2);
    });
  });

  describe('retrieveShamirConfigChangeToApprove', () => {
    const retrieveFor = async (originalUserId: number) => {
      mockCheckBasicAuth2Success(originalUserId);
      const resMock = mockRes();
      await retrieveShamirConfigChangeToApprove(
        {
          body: { userEmail: testUsers.find((u) => u.id === originalUserId)!.email },
          headers: { 'accept-language': 'fr' },
        } as unknown as Request,
        resMock,
      );
      expect(resMock.status).toHaveBeenCalledWith(200);
      return (resMock.json as jest.Mock).mock.calls[0][0] as any;
    };

    it('should return the change with the emails of the shareholders, never those of other banks', async () => {
      const res = await retrieveFor(testUsers[0].id);

      expect(res.changesToBeSigned).toHaveLength(1);
      const history = res.changesToBeSigned[0].shamirConfigHistory;
      expect(history.map((c: any) => c.id)).toEqual([11, 12, 13]);
      // emails stay keyed by the vault ids declared in the changes
      expect(history[2].shareholderEmails).toEqual({
        1: 'user1@testbank1.com',
        2: 'user2@testbank1.com',
        4: 'user1@testbank2.com',
        5: 'user2@testbank2.com',
      });
      expect(JSON.stringify(res)).not.toContain(strangerUser.email);
    });

    it('should ask a shareholder whose new id is the original id of another shareholder who already signed', async () => {
      await setupCollidingHolderVaultId();

      const res = await retrieveFor(testUsers[0].id);

      expect(res.changesToBeSigned).toHaveLength(1);
    });

    it('should return unambiguous emails when an original vault id is also the new id of another shareholder', async () => {
      // Config created after the migration: the new ids of users 1 and 2 are the original ids of users 2 and 1.
      const previousConfig = JSON.parse(rawConfig3Change).thisShamirConfig;
      const newIds: { [originalId: number]: number } = { 1: 2, 2: 1 };
      const newConfig = {
        ...previousConfig,
        configId: 50,
        configName: 'Shamir 4',
        shareholders: previousConfig.shareholders.map((s: any) => ({
          ...s,
          vaultId: newIds[s.vaultId] ?? s.vaultId,
        })),
      };
      await addTestShamirConfigs([
        {
          ...config3Pending,
          id: 50,
          name: 'Shamir 4',
          change: JSON.stringify({
            previousShamirConfig: previousConfig,
            thisShamirConfig: newConfig,
          }),
          change_signatures: null,
          created_at: new Date('2024-01-01T00:00:00Z'),
        },
      ]);

      const res = await retrieveFor(testUsers[0].id);

      const lastConfig = res.changesToBeSigned[0].shamirConfigHistory.at(-1);
      expect(lastConfig.id).toBe(50);
      expect(lastConfig.shareholderEmailsBySigningKey).toEqual({
        [signingKeys.key1.public]: 'user1@testbank1.com',
        [signingKeys.key2.public]: 'user2@testbank1.com',
        [previousConfig.shareholders[2].vaultSigningPubKey]: 'user1@testbank2.com',
        [previousConfig.shareholders[3].vaultSigningPubKey]: 'user2@testbank2.com',
      });
    });

    it('should not return the email of a user who declared the signing key of a shareholder', async () => {
      // not a shareholder, in another bank and in the same bank
      for (const [id, bankId] of [
        [5000, 2],
        [5001, 1],
      ]) {
        await db.query(
          'INSERT INTO users (id, email, bank_id, signing_public_key) VALUES ($1, $2, $3, $4)',
          [id, `attacker${id}@bank.com`, bankId, signingKeys.key2.public],
        );
      }

      const res = await retrieveFor(testUsers[0].id);

      const lastConfig = res.changesToBeSigned[0].shamirConfigHistory.at(-1);
      expect(lastConfig.shareholderEmailsBySigningKey[signingKeys.key2.public]).toBe(
        'user2@testbank1.com',
      );
      expect(JSON.stringify(res)).not.toContain('attacker');
    });

    it('should return the recorded email when a shareholder declared the signing key of another one', async () => {
      await db.query('UPDATE users SET email=$1 WHERE id=$2', [
        'renamed@testbank1.com',
        migratedUserId(testUsers[1].id),
      ]);
      await db.query('UPDATE users SET signing_public_key=$1 WHERE id=$2', [
        signingKeys.key2.public,
        migratedUserId(testUsers[3].id),
      ]);

      const res = await retrieveFor(testUsers[0].id);

      const lastConfig = res.changesToBeSigned[0].shamirConfigHistory.at(-1);
      expect(lastConfig.shareholderEmailsBySigningKey[signingKeys.key2.public]).toBe(
        'user2@testbank1.com',
      );
    });

    it('should not ask again a shareholder who signed before the migration', async () => {
      const res = await retrieveFor(testUsers[1].id);

      expect(res.changesToBeSigned).toEqual([]);
    });
  });
});
