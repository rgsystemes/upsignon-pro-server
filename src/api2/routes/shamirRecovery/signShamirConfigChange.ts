import { Request, Response } from 'express';
import { db } from '../../../helpers/db';
import { logError, logInfo } from '../../../helpers/logger';
import { checkBasicAuth2 } from '../../helpers/authorizationChecks';
import Joi from 'joi';
import { ShamirChange, ShamirChangeSignature } from './types';
import { sendShamirConfigChangeApprovedToAdminsCCTrustedPersons } from '../../../emails/shamir/sendShamirConfigChangeApproved';
import { getShareholdersEmailsForConfig } from './_trustedPersonsEmails';
import { getBankInfoForConfig } from './_bankInfoForConfig';
import { sendShamirConfigChangeRejectedToAdminsCCTrustedPersons } from '../../../emails/shamir/sendShamirConfigChangeRejected';
import {
  hasSignedShamirChange,
  isShamirChangeSignatureValid,
  totalShamirSigningShares,
} from './_shamirChangeSignatures';
import { findPreviousShamirConfigInBank } from './_previousShamirConfig';

export const signShamirConfigChange = async (req: Request, res: Response): Promise<void> => {
  try {
    // 0 - basic auth
    const basicAuth = await checkBasicAuth2(req, { returningDeviceId: true });
    if (!basicAuth.granted) {
      logInfo(req.body?.userEmail, 'signShamirConfigChange fail: auth not granted');
      res.status(401).end();
      return;
    }

    const expectedBody = Joi.object({
      shamirConfigId: Joi.number().required(),
      signedAt: Joi.string().required(),
      approved: Joi.boolean().required(),
      signature: Joi.string().required(),
    }).unknown();

    let safeBody: {
      shamirConfigId: number;
      signedAt: string;
      approved: boolean;
      signature: string;
    };
    try {
      safeBody = Joi.attempt(req.body, expectedBody);
    } catch (err) {
      logInfo(req.body?.userEmail, err);
      res.status(403).end();
      return;
    }

    // 1 - Check the user is entitled to sign
    const shamirConfigRes = await db.query(
      `SELECT
        sc.change,
        sc.name,
        sc.change_signatures,
        sc.bank_id
      FROM shamir_configs sc
      WHERE sc.id = $1
      `,
      [safeBody.shamirConfigId],
    );

    const configToBeSigned = shamirConfigRes.rows[0];

    if (!configToBeSigned) {
      logInfo(req.body?.userEmail, 'Config not found.');
      res.status(403).end();
      return;
    }

    const changeObject: ShamirChange = JSON.parse(configToBeSigned.change);
    if (changeObject.previousShamirConfig == null) {
      logInfo(req.body?.userEmail, 'First configs cannot be signed');
      res.status(403).end();
      return;
    }
    const authorityConfig = changeObject.previousShamirConfig;

    const shareHolderRes = await db.query('SELECT signing_public_key FROM users WHERE id=$1', [
      basicAuth.userId,
    ]);
    const userSigningPublicKey: string | null = shareHolderRes.rows[0]?.signing_public_key || null;

    // Shareholders are identified by their signing key, not by their vault id
    // (vault ids declared in the change may be those of another server if the bank was migrated).
    const isLegitimate =
      !!userSigningPublicKey &&
      !!authorityConfig.shareholders.find(
        (sh) =>
          sh.vaultSigningPubKey === userSigningPublicKey &&
          sh.vaultBankPublicId === basicAuth.bankIds.publicId,
      );

    if (!isLegitimate) {
      logInfo(req.body?.userEmail, 'Not legitimate to sign shamir config change.');
      res.status(403).end();
      return;
    }

    // 2 - Check the user has not already signed
    // (never compare holderVaultId with the user's id: signatures made before a bank migration carry the
    // vault ids of the original server, which may designate another shareholder on this server)
    const signatures: ShamirChangeSignature[] | null = configToBeSigned.change_signatures;
    if (
      hasSignedShamirChange({
        changeSignatures: signatures,
        rawChange: configToBeSigned.change,
        dbConfigId: safeBody.shamirConfigId,
        signingPublicKey: userSigningPublicKey,
      })
    ) {
      logInfo(req.body?.userEmail, 'This holder has already signed this change.');
      res.status(403).json({ error: 'already_signed' });
      return;
    }

    // Check the signature validity
    // (new signatures are always made with the current database id of the config)
    const isSignatureVerified = isShamirChangeSignatureValid({
      rawChange: configToBeSigned.change,
      signableConfigIds: [safeBody.shamirConfigId],
      signature: safeBody,
      signingPublicKey: userSigningPublicKey,
    });

    if (!isSignatureVerified) {
      logInfo(req.body?.userEmail, 'Invalid signature.');
      res.status(403).end();
      return;
    }

    // Find the database row of the authority config (never use authorityConfig.configId for this)
    const authorityDbConfig = await findPreviousShamirConfigInBank({
      bankId: configToBeSigned.bank_id,
      configId: safeBody.shamirConfigId,
      previousFootprint: authorityConfig,
    });
    if (!authorityDbConfig) {
      logInfo(req.body?.userEmail, 'Previous shamir config not found in bank.');
      res.status(403).end();
      return;
    }

    const authorityShareHolders = authorityConfig.shareholders;
    const initialTotalRefusingShares = totalShamirSigningShares({
      shareholders: authorityShareHolders,
      changeSignatures: signatures,
      rawChange: configToBeSigned.change,
      dbConfigId: safeBody.shamirConfigId,
      approvedValue: false,
    });

    // Store the signature
    const changeSignature: ShamirChangeSignature = {
      holderVaultId: basicAuth.userId,
      signedAt: safeBody.signedAt,
      approved: safeBody.approved,
      signature: safeBody.signature,
    };
    const updateRes = await db.query(
      `UPDATE shamir_configs
      SET change_signatures = COALESCE(change_signatures, '[]'::jsonb) || jsonb_build_array($1::jsonb)
      WHERE id=$2
      RETURNING is_active, change_signatures
    `,
      [changeSignature, safeBody.shamirConfigId],
    );

    const updatedConfig = updateRes.rows[0];
    if (!updatedConfig) {
      logInfo(req.body?.userEmail, `Could not update shamir_config's signature`);
      res.status(403).end();
      return;
    }

    if (!updatedConfig.is_active) {
      const changeSignatures: ShamirChangeSignature[] = updatedConfig.change_signatures;
      // Count the number of approving shares.
      // BEWARE not to count the same shareholder twice !
      // (if someone manually edited the signatures array in db to duplicate a signature several times for instance)
      const totalApprovingShares: number = totalShamirSigningShares({
        shareholders: authorityShareHolders,
        changeSignatures,
        rawChange: configToBeSigned.change,
        dbConfigId: safeBody.shamirConfigId,
        approvedValue: true,
      });

      const acceptLanguage = req.headers['accept-language'];
      const trustedPersonEmails = await getShareholdersEmailsForConfig(authorityDbConfig.id);
      const bankInfo = await getBankInfoForConfig(authorityDbConfig.id);
      if (authorityConfig.minShares <= totalApprovingShares) {
        // Deactivate old config.
        await db.query('UPDATE shamir_configs SET is_active=false WHERE id=$1 AND bank_id=$2', [
          authorityDbConfig.id,
          configToBeSigned.bank_id,
        ]);
        // Activate new config.
        await db.query('UPDATE shamir_configs SET is_active=true WHERE id=$1 AND bank_id=$2', [
          safeBody.shamirConfigId,
          configToBeSigned.bank_id,
        ]);

        // send success notification email to admins and shareholders of both configs
        await sendShamirConfigChangeApprovedToAdminsCCTrustedPersons({
          trustedPersonEmails,
          supportEmail: authorityConfig.supportEmail,
          bankId: bankInfo.id,
          bankName: bankInfo.name,
          currentShamirConfigName: authorityConfig.configName,
          nextShamirConfigName: configToBeSigned.name,
          nbApprovers: totalApprovingShares,
          acceptLanguage,
        });
      }

      // in case that signature makes it impossible to ever have the new config approved, notify admins and shareholders
      const totalRefusingShares: number = totalShamirSigningShares({
        shareholders: authorityShareHolders,
        changeSignatures,
        rawChange: configToBeSigned.change,
        dbConfigId: safeBody.shamirConfigId,
        approvedValue: false,
      });
      const totalAvailableShares = authorityShareHolders.reduce((sum: number, nextShareholder) => {
        return sum + nextShareholder.nbShares;
      }, 0);
      if (
        // now irremediably refused
        authorityConfig.minShares > totalAvailableShares - totalRefusingShares &&
        // previously still approvable
        authorityConfig.minShares <= totalAvailableShares - initialTotalRefusingShares
      ) {
        await sendShamirConfigChangeRejectedToAdminsCCTrustedPersons({
          trustedPersonEmails,
          supportEmail: authorityConfig.supportEmail,
          bankId: bankInfo.id,
          bankName: bankInfo.name,
          currentShamirConfigName: authorityConfig.configName,
          acceptLanguage,
        });
      }
    }

    res.status(200).end();
    return;
  } catch (e) {
    logError(req.body?.userEmail, 'signShamirConfigChange', e);
    res.status(400).end();
    return;
  }
};
