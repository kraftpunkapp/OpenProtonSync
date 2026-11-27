/**
 * In-memory stand-in for `keytar`, installed by the test preload so that tests never
 * reach the system keychain. Must not import application code (see setup.ts).
 */

const entries = new Map<string, string>();

function key(service: string, account: string): string {
  return JSON.stringify([service, account]);
}

export const memoryKeytar = {
  /** Marker checked by src/keychain.ts before using keytar under tests. */
  isTestDouble: true,
  entries,
  async getPassword(service: string, account: string): Promise<string | null> {
    return entries.get(key(service, account)) ?? null;
  },
  async setPassword(service: string, account: string, password: string): Promise<void> {
    entries.set(key(service, account), password);
  },
  async deletePassword(service: string, account: string): Promise<boolean> {
    return entries.delete(key(service, account));
  },
};

/** Module shape expected by both default and named imports of `keytar`. */
export function keytarModule<T extends object>(implementation: T): T & { default: T } {
  return { ...implementation, default: implementation };
}
