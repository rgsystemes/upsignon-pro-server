import { beforeEach, describe, expect, it } from '@jest/globals';
import { db } from '../../../src/helpers/db';
import { addTestAdminBanks, addTestAdmins, allAdmins, superadmins } from '../../fixtures/admins';
import { addTestBanks } from '../../fixtures/banks';
import { cleanDatabase } from '../../setup/testHelpers';

const mockSendMail = jest.fn();
jest.mock('../../../src/helpers/getMailTransporter', () => ({
  getEmailConfig: async () => ({ EMAIL_SENDING_ADDRESS: 'sender@upsignon.test' }),
  getMailTransporter: () => ({ sendMail: mockSendMail }),
}));
jest.mock('upsignon-mail', () => ({
  buildEmail: async () => ({ html: 'html', text: 'text', subject: 'subject' }),
}));

import { sendShamirSecurityAlertToAdmins } from '../../../src/emails/shamir/sendShamirSecurityAlertToAdmins';

const sendAlert = async () => {
  await sendShamirSecurityAlertToAdmins({
    bankId: 1,
    brokenShamirChain: 'chain',
    bankName: 'Bank',
    bankUrl: 'https://bank.com',
  });
  expect(mockSendMail).toHaveBeenCalledTimes(1);
  return mockSendMail.mock.calls[0][0] as any;
};

describe('sendShamirSecurityAlertToAdmins', () => {
  beforeEach(async () => {
    mockSendMail.mockReset();
    await cleanDatabase();
    await addTestBanks();
    await addTestAdmins(allAdmins);
  });

  it('should only put admins in bcc', async () => {
    await addTestAdminBanks();
    const mail = await sendAlert();
    expect(mail.to).toBe('help@rgsystem.com');
    expect(mail.cc).toBeUndefined();
    expect([...mail.bcc].sort()).toEqual([
      'admin1@bank1.com',
      'admin2@bank1.com',
      'superadmin2@company.com',
      'superadmin@company.com',
    ]);
  });

  it('should not send the alert to superadmins who opted out', async () => {
    await addTestAdminBanks();
    await db.query('UPDATE admins SET receives_shamir_alerts=false WHERE id=$1', [
      superadmins[0].id,
    ]);
    const mail = await sendAlert();
    expect([...mail.bcc].sort()).toEqual([
      'admin1@bank1.com',
      'admin2@bank1.com',
      'superadmin2@company.com',
    ]);
  });

  it('should still alert the support when nobody else receives the alert', async () => {
    await db.query("UPDATE admins SET receives_shamir_alerts=false WHERE admin_role='superadmin'");
    const mail = await sendAlert();
    expect(mail.to).toBe('help@rgsystem.com');
    expect(mail.bcc).toEqual([]);
  });
});
