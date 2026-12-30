import libsodium from 'libsodium-wrappers';
import { fromBase64 } from '../../helpers/base64Convert';
import { ShamirChange, ShamirChangeSignature, ShamirShareholderFootprint } from './types';

/*
 * Shamir config changes are signed by shareholders. Shareholders are identified by their signing public key
 * (declared in the immutable, signed `change` footprint), NOT by their vault id: vault ids and config ids are
 * database ids that change when a bank is migrated from one server to another (on-premise -> SaaS), whereas
 * the `change` footprint and the signatures keep the ids of the original server.
 */

/**
 * Returns the exact message a shareholder signs when approving or refusing a Shamir config change.
 * Must stay identical to the message built by the apps.
 */
export const buildShamirChangeSignedMessage = (p: {
  rawChange: string;
  shamirConfigId: number;
  signedAt: string;
  approved: boolean;
}): string => {
  return JSON.stringify({
    configChange: p.rawChange,
    shamirConfigId: p.shamirConfigId,
    signedAt: p.signedAt,
    approved: p.approved,
  });
};

/**
 * Returns the config ids that a valid signature may contain for this config: the current database id
 * (signatures made on the current server) and the id declared in the change footprint (signatures made
 * on the original server, before a migration). Both are equal when the bank has never been migrated.
 *
 * Accepting both is safe: the signed message also contains the raw change, which already identifies the config.
 */
export const getSignableShamirConfigIds = (dbConfigId: number, rawChange: string): number[] => {
  const ids = [dbConfigId];
  try {
    const change: ShamirChange = JSON.parse(rawChange);
    const declaredId = change.thisShamirConfig?.configId;
    if (typeof declaredId === 'number' && declaredId !== dbConfigId) {
      ids.push(declaredId);
    }
  } catch {
    // keep only the database id
  }
  return ids;
};

/**
 * Returns true if the signature was made with the private key matching signingPublicKey,
 * for one of the signableConfigIds.
 * Never throws: malformed keys or signatures are considered invalid.
 */
export const isShamirChangeSignatureValid = (p: {
  rawChange: string;
  signableConfigIds: number[];
  signature: Pick<ShamirChangeSignature, 'signedAt' | 'approved' | 'signature'>;
  signingPublicKey: string | null | undefined;
}): boolean => {
  if (!p.signingPublicKey || !p.signature?.signature) return false;
  try {
    const signatureBytes = fromBase64(p.signature.signature);
    const publicKeyBytes = fromBase64(p.signingPublicKey);
    return p.signableConfigIds.some((shamirConfigId) =>
      libsodium.crypto_sign_verify_detached(
        signatureBytes,
        libsodium.from_string(
          buildShamirChangeSignedMessage({
            rawChange: p.rawChange,
            shamirConfigId,
            signedAt: p.signature.signedAt,
            approved: p.signature.approved,
          }),
        ),
        publicKeyBytes,
      ),
    );
  } catch {
    return false;
  }
};

/**
 * Attributes the change signatures of a config to the shareholders entitled to sign it.
 *
 * SECURITY rules:
 *   - a signature is attributed to a shareholder only if it is cryptographically valid for that shareholder's
 *     signing public key (holderVaultId is ignored since it is not part of the signed message
 *     and since vault ids change on migration),
 *   - each shareholder is counted at most once (their last valid signature is kept),
 *   - shareholders sharing the same signing key (should never happen) are counted only once.
 */
export const getValidShamirSignaturesByShareholder = (p: {
  shareholders: ShamirShareholderFootprint[];
  changeSignatures: ShamirChangeSignature[] | null | undefined;
  rawChange: string;
  dbConfigId: number;
}): { shareholder: ShamirShareholderFootprint; signature: ShamirChangeSignature }[] => {
  const signatures = p.changeSignatures || [];
  if (signatures.length === 0) return [];
  const signableConfigIds = getSignableShamirConfigIds(p.dbConfigId, p.rawChange);
  const seenKeys = new Set<string>();
  const result: { shareholder: ShamirShareholderFootprint; signature: ShamirChangeSignature }[] =
    [];
  for (const shareholder of p.shareholders) {
    if (!shareholder.vaultSigningPubKey || seenKeys.has(shareholder.vaultSigningPubKey)) continue;
    seenKeys.add(shareholder.vaultSigningPubKey);
    let lastValidSignature: ShamirChangeSignature | null = null;
    for (const signature of signatures) {
      if (
        isShamirChangeSignatureValid({
          rawChange: p.rawChange,
          signableConfigIds,
          signature,
          signingPublicKey: shareholder.vaultSigningPubKey,
        })
      ) {
        lastValidSignature = signature;
      }
    }
    if (lastValidSignature) {
      result.push({ shareholder, signature: lastValidSignature });
    }
  }
  return result;
};

/**
 * Sums the shares of the shareholders whose (unique) valid signature has the given approved value.
 */
export const totalShamirSigningShares = (p: {
  shareholders: ShamirShareholderFootprint[];
  changeSignatures: ShamirChangeSignature[] | null | undefined;
  rawChange: string;
  dbConfigId: number;
  approvedValue: boolean;
}): number => {
  return getValidShamirSignaturesByShareholder(p)
    .filter(({ signature }) => signature.approved === p.approvedValue)
    .reduce((sum, { shareholder }) => sum + shareholder.nbShares, 0);
};

/**
 * Returns true if one of the change signatures is a valid signature made with this signing key
 * (i.e. the owner of this key has already signed the change).
 */
export const hasSignedShamirChange = (p: {
  changeSignatures: ShamirChangeSignature[] | null | undefined;
  rawChange: string;
  dbConfigId: number;
  signingPublicKey: string | null | undefined;
}): boolean => {
  const signatures = p.changeSignatures || [];
  if (signatures.length === 0 || !p.signingPublicKey) return false;
  const signableConfigIds = getSignableShamirConfigIds(p.dbConfigId, p.rawChange);
  return signatures.some((signature) =>
    isShamirChangeSignatureValid({
      rawChange: p.rawChange,
      signableConfigIds,
      signature,
      signingPublicKey: p.signingPublicKey,
    }),
  );
};

/**
 * Returns the JSON serialization used to compare config footprints.
 * Footprints are always copied from the parsed `change` of the previous config, so their key order is stable.
 */
export const serializeShamirConfigFootprint = (footprint: unknown): string =>
  JSON.stringify(footprint);
