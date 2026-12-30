import { Request, Response } from 'express';
import { db } from '../../../helpers/db';
import { logError, logInfo } from '../../../helpers/logger';
import { checkBasicAuth2 } from '../../helpers/authorizationChecks';
import {
  ShamirChange,
  ShamirConfigHistoryForBankFromDb,
  ShamirConfigWithHolders,
  ShamirConfigWithHoldersFromDb,
  ShamirShareholderFootprint,
} from './types';
import { hasSignedShamirChange } from './_shamirChangeSignatures';

export const retrieveShamirConfigChangeToApprove = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    // 0 - Check authentication
    const basicAuth = await checkBasicAuth2(req, { returningDeviceId: true });
    if (!basicAuth.granted) {
      logInfo(req.body?.userEmail, 'retrieveShamirConfigChangeToApprove fail: auth not granted');
      res.status(401).end();
      return;
    }

    // 1 - Get all configs (with shareholders) for banks where the user is a shareholder of at least one shamir config
    const allShamirConfigsForHolder = await db.query(
      `SELECT
        b.id as bank_id,
        b.public_id,
        b.name as bank_name,
        (SELECT COALESCE(json_agg(
            json_build_object(
              'id', sc1.id,
              'name', sc1.name,
              'minShares', sc1.min_shares,
              'supportEmail', sc1.support_email,
              'creatorEmail', sc1.creator_email,
              'createdAt', sc1.created_at,
              'change', sc1.change,
              'changeSignatures', COALESCE(sc1.change_signatures, '[]'),
              'activeHolders', (
                SELECT COALESCE(json_agg(json_build_object(
                  'vaultId', sh1.vault_id,
                  'nbShares', sh1.nb_shares,
                  'publicSigningKey', u.signing_public_key,
                  'email', u.email
                )), '[]')
                FROM shamir_holders sh1
                INNER JOIN users u ON u.id = sh1.vault_id
                WHERE sh1.shamir_config_id = sc1.id
              ),
              'shareholderEmails', sc1.shareholder_emails
            ) ORDER BY sc1.created_at ASC
          ), '[]')
          FROM shamir_configs sc1
          WHERE sc1.bank_id = b.id
        ) as all_configs
      FROM shamir_configs sc
      INNER JOIN banks b ON sc.bank_id = b.id
      INNER JOIN shamir_holders sh ON sc.id = sh.shamir_config_id
      WHERE
        sh.vault_id=$1
      GROUP BY b.id
      ORDER BY b.id
      `,
      [basicAuth.userId],
    );

    const userKeyRes = await db.query('SELECT signing_public_key FROM users WHERE id=$1', [
      basicAuth.userId,
    ]);
    const userSigningPublicKey: string | null = userKeyRes.rows[0]?.signing_public_key || null;

    // 2 - Filter config changes that the user needs to approve
    // - 2a - first shamir config for the bank: the shareholders of that config need to approve
    // - 2b - shamir config change for the bank: the shareholders of the previous config need to approve
    //   To avoid confusion, we do not ask the user to sign changes that are already overriden
    let changesToBeSigned: {
      bankPublicId: string;
      bankName: string;
      shamirConfigHistory: ShamirConfigWithHoldersFromDb[];
    }[] = [];

    allShamirConfigsForHolder.rows.forEach((scfh: ShamirConfigHistoryForBankFromDb) => {
      if (scfh.all_configs.length <= 1) {
        // 0 should not happen
        // 1 means it's the first config, no need to approve it
        return;
      }

      // 2b - case of shamir config change for the bank
      const penultimateConfig = scfh.all_configs[scfh.all_configs.length - 2];
      // Check the user is a shareholder of this penultimate config.
      if (!penultimateConfig.activeHolders.find((h) => h.vaultId === basicAuth.userId)) {
        // The user is not a shareholder of this config. He has no entitlement to sign the change.
        return;
      }

      // Check the user has signed the change
      // (never compare holderVaultId with the user's id: signatures made before a bank migration carry the
      // vault ids of the original server, which may designate another shareholder on this server)
      const ultimateConfig = scfh.all_configs[scfh.all_configs.length - 1];
      const changeSignatures = ultimateConfig.changeSignatures;
      const hasSigned = hasSignedShamirChange({
        changeSignatures,
        rawChange: ultimateConfig.change,
        dbConfigId: ultimateConfig.id,
        signingPublicKey: userSigningPublicKey,
      });
      if (!hasSigned) {
        changesToBeSigned.push({
          bankPublicId: scfh.public_id,
          bankName: scfh.bank_name,
          shamirConfigHistory: scfh.all_configs,
        });
      }
    });

    // 3 - Get the bank names for all shareholder's banks
    const allBankIds: string[] = [];
    const extractBankId = (s: ShamirShareholderFootprint) => {
      if (!allBankIds.includes(s.vaultBankPublicId)) {
        allBankIds.push(s.vaultBankPublicId);
      }
    };
    changesToBeSigned.forEach((c) => {
      c.shamirConfigHistory.forEach((h) => {
        const change = JSON.parse(h.change) as ShamirChange;
        change.previousShamirConfig?.shareholders.forEach(extractBankId);
        change.thisShamirConfig.shareholders.forEach(extractBankId);
      });
    });

    // Get the map of bankId/bankName
    const bankNamesRes = await db.query(
      'SELECT name, public_id FROM banks WHERE public_id = ANY($1)',
      [allBankIds],
    );
    const allBanksMap: { [publicId: string]: string } = {};
    for (let i = 0; i < bankNamesRes.rows.length; i++) {
      const b = bankNamesRes.rows[i];
      allBanksMap[b.public_id] = b.name;
    }

    const enhancedChangesToBeSigned = changesToBeSigned.map((ctbs) => {
      // To account for potential email address changes and vault deletions,
      // do use current vault emails with a fallback to emails stored immutably in the config.
      const currentEmailsBySigningKey = getCurrentEmailsBySigningKey(ctbs.shamirConfigHistory);
      let previousConfigPastShareholderEmails: {
        [vaultId: number]: string;
      } = {};
      return {
        bankPublicId: ctbs.bankPublicId,
        bankName: ctbs.bankName,
        shamirConfigHistory: ctbs.shamirConfigHistory.map((sc: ShamirConfigWithHoldersFromDb) => {
          const pastShareholderEmails: {
            [vaultId: number]: string;
          } = sc.shareholderEmails ? JSON.parse(sc.shareholderEmails) : {};
          // Emails are returned in two maps:
          //   - keyed by signing key: reliable, used by recent apps,
          //   - keyed by the vault ids declared in the change footprints: for older apps only. After a bank migration,
          //     the same id may designate two different shareholders in the previous and in the new config.
          const change = JSON.parse(sc.change) as ShamirChange;
          const mergedShareholderEmails: { [vaultId: number]: string } = {};
          const shareholderEmailsBySigningKey: { [signingKey: string]: string } = {};
          for (const sh of change.previousShamirConfig?.shareholders || []) {
            const email =
              currentEmailsBySigningKey.get(sh.vaultSigningPubKey) ||
              previousConfigPastShareholderEmails[sh.vaultId] ||
              '--';
            mergedShareholderEmails[sh.vaultId] = email;
            shareholderEmailsBySigningKey[sh.vaultSigningPubKey] = email;
          }
          for (const sh of change.thisShamirConfig.shareholders) {
            const email =
              currentEmailsBySigningKey.get(sh.vaultSigningPubKey) ||
              pastShareholderEmails[sh.vaultId] ||
              '--';
            mergedShareholderEmails[sh.vaultId] = email;
            shareholderEmailsBySigningKey[sh.vaultSigningPubKey] = email;
          }
          previousConfigPastShareholderEmails = pastShareholderEmails;

          return {
            id: sc.id,
            name: sc.name,
            minShares: sc.minShares,
            supportEmail: sc.supportEmail,
            creatorEmail: sc.creatorEmail,
            createdAt: sc.createdAt,
            change: sc.change,
            changeSignatures: sc.changeSignatures,
            shareholderEmails: mergedShareholderEmails,
            shareholderEmailsBySigningKey,
          } as ShamirConfigWithHolders;
        }),
      };
    });

    res.status(200).json({ changesToBeSigned: enhancedChangesToBeSigned, allBanksMap });
    return;
  } catch (e) {
    logError(req.body?.userEmail, 'retrieveShamirConfigChangeToApprove', e);
    res.status(400).end();
    return;
  }
};

/**
 * Returns the current emails of the shareholders of a bank's configs, by signing public key.
 *
 * SECURITY:
 *   - only the registered holders of these configs are considered. Any user can declare any signing public key for
 *     their own vault, so searching this key among all users would let them pass their email off as a shareholder's.
 *   - the vault ids declared in the changes are not used either: after a bank migration, they may designate users
 *     of another bank.
 *   - a key declared by several holders is omitted, since its real owner cannot be determined.
 */
const getCurrentEmailsBySigningKey = (
  configs: ShamirConfigWithHoldersFromDb[],
): Map<string, string> => {
  const holdersByKey = new Map<string, Map<number, string>>();
  for (const holder of configs.flatMap((c) => c.activeHolders)) {
    if (!holder.publicSigningKey) continue;
    const holders = holdersByKey.get(holder.publicSigningKey) || new Map<number, string>();
    holders.set(holder.vaultId, holder.email);
    holdersByKey.set(holder.publicSigningKey, holders);
  }
  const emails = new Map<string, string>();
  for (const [key, holders] of holdersByKey) {
    if (holders.size === 1) emails.set(key, [...holders.values()][0]);
  }
  return emails;
};
