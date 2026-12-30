import { db } from '../../../helpers/db';
import { logInfo } from '../../../helpers/logger';
import { serializeShamirConfigFootprint } from './_shamirChangeSignatures';
import { ShamirChange, ShamirConfigFootprint } from './types';

/**
 * Returns the database row of the config declared as previousShamirConfig in a config's change.
 *
 * SECURITY: never use previousShamirConfig.configId to target a database row. That id is the id the config
 * had when the change was created: after a bank migration (on-premise -> SaaS) it may designate a config of
 * another bank. The previous config is therefore the config of the same bank whose own footprint
 * (change.thisShamirConfig) is exactly previousShamirConfig.
 *
 * Returns null if there is none (should not happen). Never guess another config in that case:
 * the caller deactivates the returned config.
 */
export const findPreviousShamirConfigInBank = async (p: {
  bankId: number;
  configId: number;
  previousFootprint: ShamirConfigFootprint;
}): Promise<{ id: number; name: string; change: string } | null> => {
  const candidatesRes = await db.query(
    `SELECT id, name, change
    FROM shamir_configs
    WHERE bank_id=$1 AND id != $2`,
    [p.bankId, p.configId],
  );
  const candidates: { id: number; name: string; change: string }[] = candidatesRes.rows;

  const expectedFootprint = serializeShamirConfigFootprint(p.previousFootprint);
  const exactMatch = candidates.find((c) => {
    try {
      const candidateChange: ShamirChange = JSON.parse(c.change);
      return serializeShamirConfigFootprint(candidateChange.thisShamirConfig) === expectedFootprint;
    } catch {
      return false;
    }
  });
  if (!exactMatch) {
    logInfo(`findPreviousShamirConfigInBank: no footprint match for config ${p.configId}`);
    return null;
  }
  return exactMatch;
};
