export type ShamirChangeSignature = {
  holderVaultId: number;
  signedAt: string;
  approved: boolean;
  signature: string;
};

export type ShamirShareholderFootprint = {
  vaultId: number;
  vaultBankPublicId: string;
  vaultSigningPubKey: string;
  nbShares: number;
};

export type ShamirConfigFootprint = {
  configId: number;
  configName: string;
  bankPublicId: string;
  createdAt: string;
  minShares: number;
  supportEmail: string;
  creatorEmail: string;
  shareholders: ShamirShareholderFootprint[];
};
export type ShamirChange = {
  previousShamirConfig: null | ShamirConfigFootprint;
  thisShamirConfig: ShamirConfigFootprint;
};

///////////////////////////////////////////////////
export type ShamirHolder = {
  vaultId: number;
  nbShares: number;
  publicSigningKey: string | null;
  email: string;
};

export type ShamirConfigWithHoldersFromDb = {
  id: number;
  name: string;
  minShares: number;
  isActive: boolean;
  supportEmail: string;
  creatorEmail: string;
  createdAt: string;
  change: string;
  changeSignatures: ShamirChangeSignature[];
  activeHolders: ShamirHolder[];
  shareholderEmails: string;
};

export type ShamirConfigWithHolders = {
  id: number;
  name: string;
  minShares: number;
  isActive: boolean;
  supportEmail: string;
  creatorEmail: string;
  createdAt: string;
  change: string;
  changeSignatures: ShamirChangeSignature[];
  activeHolders: ShamirHolder[];
  // Keyed by the vault ids declared in the change. Ambiguous after a bank migration (the same id may designate two
  // shareholders in previousShamirConfig and thisShamirConfig), kept for apps that do not read the map below.
  shareholderEmails: { [vaultId: number]: string };
  shareholderEmailsBySigningKey: { [signingKey: string]: string };
};

export type ShamirConfigHistoryForBankFromDb = {
  bank_id: number;
  public_id: string;
  bank_name: string;
  all_configs: ShamirConfigWithHoldersFromDb[];
};
