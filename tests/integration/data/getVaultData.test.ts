import { beforeEach, describe, it, jest, expect } from '@jest/globals';
import { Request, Response } from 'express';
import { getVaultData } from '../../../src/api2/routes/data/getVaultData';
import { cleanDatabase } from '../../setup/testHelpers';
import { addTestBanks, testBanks } from '../../fixtures/banks';
import { addTestUsers, testUsers } from '../../fixtures/users';
import { addTestDevices, deviceForUser } from '../../fixtures/userDevices';
import { db } from '../../../src/helpers/db';
import { SessionStore } from '../../../src/helpers/sessionStore';

jest.mock('../../../src/helpers/logger', () => ({
  logInfo: jest.fn(),
  logError: jest.fn(),
}));
jest.mock('../../../src/helpers/serverStatus', () => ({ IS_ACTIVE: true }));

const user = testUsers[0]; // user1@testbank1.com, bank 1
const bank = testBanks[0];
const device = deviceForUser(user.id);

const mockRes = () =>
  ({
    status: jest.fn().mockReturnThis(),
    end: jest.fn(),
    json: jest.fn(),
  }) as unknown as Response;

const mockReq = (deviceSession: string) =>
  ({
    params: { bankUUID: bank.public_id },
    body: {
      userEmail: user.email,
      deviceId: device.device_unique_id,
      deviceSession,
    },
  }) as unknown as Request;

describe('getVaultData', () => {
  let deviceSession: string;

  beforeEach(async () => {
    jest.clearAllMocks();
    await cleanDatabase();
    await addTestBanks();
    await addTestUsers();
    await addTestDevices();
    deviceSession = await SessionStore.createSession({
      bankId: bank.id,
      deviceUniqueId: device.device_unique_id!,
      userEmail: user.email!,
    });
  });

  it('returns the vault data when the bank is active', async () => {
    const res = mockRes();
    await getVaultData(mockReq(deviceSession), res);

    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('blocks access with user_deactivated when the bank is deactivated', async () => {
    await db.query('UPDATE banks SET deactivated=true WHERE id=$1', [bank.id]);

    const res = mockRes();
    await getVaultData(mockReq(deviceSession), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: 'user_deactivated' });
  });

  it('restores access once the bank is reactivated', async () => {
    await db.query('UPDATE banks SET deactivated=true WHERE id=$1', [bank.id]);
    await getVaultData(mockReq(deviceSession), mockRes());

    await db.query('UPDATE banks SET deactivated=null WHERE id=$1', [bank.id]);
    const res = mockRes();
    await getVaultData(mockReq(deviceSession), res);

    expect(res.status).toHaveBeenCalledWith(200);
  });
});
