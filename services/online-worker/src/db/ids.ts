const PLAYER_ID_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function generatePlayerId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let value = "";
  for (const byte of bytes) {
    value += PLAYER_ID_ALPHABET[byte % PLAYER_ID_ALPHABET.length];
  }
  return value;
}

export function generateRecordId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
}
