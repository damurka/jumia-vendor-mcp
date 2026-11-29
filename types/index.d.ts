// State contract for the accounts panel (hooks/register.tsx).
// Never holds a refresh token: those live only in a module variable while
// being typed, and in the account's credentials file once saved.

/** One account as the panel lists it (from `accounts-cli.ts list`). */
export type AccountRow = {
  name: string;
  label: string | null;
  source: 'file' | 'legacy' | 'env';
  clientIdTail: string | null;
  hasToken: boolean;
  setInPluginConfig: boolean;
};

/** Which screen the panel shows: the list, or one account's form. */
export type View =
  | { mode: 'list' }
  | { mode: 'edit'; originalName: string | null; confirmDelete: boolean };

/** The non-secret fields of the account form. */
export type Form = { name: string; label: string; clientId: string };

export type Message = { text: string; isError: boolean } | null;

declare module 'claude-code' {
  interface PluginState {
    'jumia-vendor-mcp-experimental': {
      view: Shaped<View>;
      accounts: Shaped<AccountRow[]>;
      form: Shaped<Form>;
      message: Shaped<Message>;
    };
  }
}
