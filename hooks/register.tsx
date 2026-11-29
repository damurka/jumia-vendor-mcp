// Accounts panel: `/jumia-accounts` opens a pane listing the configured
// Jumia Vendor Center accounts; selecting one shows its name, label and
// Client Id to edit, and a field to replace its refresh token. Add, rename,
// delete and "test login" are here too.
//
// Everything typed here is handled by this module and src/accounts-cli.ts
// (run as a child process, request on stdin) - it never starts a model turn
// and never enters the conversation. The refresh token is kept only in a
// module variable until saved, never in $.state, and is never displayed back.
//
// Uses Claude Code's plugin hooks API (early access). If it fails to load on
// some Claude Code version, the MCP tools are unaffected and
// `node src/setup.ts --account <name>` does the same job in a terminal.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { AccountRow, Form, Message, View } from '../types'

const PANE = 'jumia-x-accounts'

const view = atom({ plugin: 'jumia-vendor-mcp-experimental', key: 'view' } as const, { mode: 'list' } as View, { shape: 'view-1' })
const accounts = atom({ plugin: 'jumia-vendor-mcp-experimental', key: 'accounts' } as const, [] as AccountRow[], { shape: 'accounts-1' })
const form = atom({ plugin: 'jumia-vendor-mcp-experimental', key: 'form' } as const, { name: '', label: '', clientId: '' } as Form, { shape: 'form-1' })
const message = atom({ plugin: 'jumia-vendor-mcp-experimental', key: 'message' } as const, null as Message, { shape: 'message-1' })

// The refresh token being typed. Deliberately not in $.state.
let pendingToken = ''

type CliResponse = { ok: boolean; error?: string; [key: string]: unknown }

async function cli($: EngineInterface, request: Record<string, unknown>): Promise<CliResponse> {
  try {
    const run = await $.process.run(['node', `${$.plugin.root}/src/accounts-cli.ts`], {
      stdin: JSON.stringify(request),
      timeoutMs: 60_000,
    })
    const line = run.stdout.trim().split('\n').pop() ?? ''
    if (!line) return { ok: false, error: run.stderr.trim().slice(0, 300) || `exit code ${run.exitCode}` }
    return JSON.parse(line) as CliResponse
  } catch (e) {
    return { ok: false, error: `Could not run node: ${(e as Error).message}` }
  }
}

async function say($: EngineInterface, text: string, isError = false): Promise<void> {
  await update($, message, () => ({ text, isError }))
}

async function reload($: EngineInterface): Promise<void> {
  const res = await cli($, { op: 'list' })
  if (res.ok) await update($, accounts, () => res.accounts as AccountRow[])
  else await say($, res.error ?? 'Could not list accounts.', true)
}

async function openEditor($: EngineInterface, account: AccountRow | null): Promise<void> {
  pendingToken = ''
  await update($, form, () => ({ name: account?.name ?? '', label: account?.label ?? '', clientId: '' }))
  await update($, view, () => ({ mode: 'edit', originalName: account?.name ?? null, confirmDelete: false }) as View)
  await update($, message, () => null)
}

async function backToList($: EngineInterface, note?: string): Promise<void> {
  pendingToken = ''
  await update($, view, () => ({ mode: 'list' }) as View)
  await update($, message, () => (note ? { text: note, isError: false } : null))
  await reload($)
}

async function save($: EngineInterface, originalName: string | null): Promise<void> {
  const f = await read($, form)
  const res = await cli($, {
    op: 'save',
    originalName: originalName ?? undefined,
    name: f.name,
    label: f.label,
    clientId: f.clientId,
    refreshToken: pendingToken,
  })
  if (!res.ok) return say($, res.error ?? 'Save failed.', true)
  await backToList($, `Saved account "${f.name.trim()}". Use "Test login" to check it.`)
}

async function testLogin($: EngineInterface, name: string): Promise<void> {
  await say($, `Logging in to "${name}"...`)
  const res = await cli($, { op: 'test', name })
  if (!res.ok) return say($, `Login failed for "${name}": ${res.error ?? 'unknown error'}`, true)
  const shops = (res.shops as string[]).join(', ') || 'no shops'
  await say($, `Login OK for "${name}": ${shops}.`)
}

async function remove($: EngineInterface, name: string): Promise<void> {
  const res = await cli($, { op: 'delete', name })
  if (!res.ok) return say($, res.error ?? 'Delete failed.', true)
  const note = res.stillInPluginConfig
    ? `Deleted "${name}". It is still set by the JUMIA_CLIENT_ID / JUMIA_REFRESH_TOKEN environment variables - remove those to remove it fully.`
    : `Deleted account "${name}".`
  await backToList($, note)
}

function describe(a: AccountRow): string {
  const parts = [a.label, a.clientIdTail ? `client ${a.clientIdTail}` : null, a.hasToken ? null : 'no token']
  if (a.source === 'legacy') parts.push('credentials.json')
  if (a.setInPluginConfig) parts.push('set by environment variables')
  return parts.filter(Boolean).join(' - ')
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'jumia-x-accounts',
      description: 'Add, edit or remove Jumia Vendor Center accounts in a panel',
    })
    await $.command.register({
      name: 'jumia-x-desktop',
      description: 'Get the Claude Desktop extension matching this plugin (downloads it and opens the folder)',
    })
    return next(e)
  })

  // Downloads the matching .mcpb and says the one step left in Claude Desktop.
  // No model turn: the result is shown to the person only.
  on('command.run', { command: 'jumia-x-desktop' }, async ($, e) => {
    const args = /\bforce\b/.test(e.args) ? ['--force'] : []
    try {
      const run = await $.process.run(['node', `${$.plugin.root}/src/desktop-extension-cli.ts`, ...args], { timeoutMs: 180_000 })
      const text = run.stdout.trim() || run.stderr.trim().slice(0, 500) || `Exited with code ${run.exitCode}.`
      return { text, isTextDisplayOnly: true }
    } catch (err) {
      return {
        text:
          `Could not run node: ${(err as Error).message}\n` +
          'Download the .mcpb yourself from https://github.com/damurka/jumia-vendor-mcp/releases/latest',
        isTextDisplayOnly: true,
      }
    }
  })

  on('command.run', { command: 'jumia-x-accounts' }, async $ => {
    await update($, view, () => ({ mode: 'list' }) as View)
    await update($, message, () => null)
    await reload($)
    await $.ui.open({ id: PANE, title: 'Jumia accounts (experimental)', focus: true })
    return { text: 'Jumia accounts panel opened.', isTextDisplayOnly: true }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input } = $.ui.resolve(e)
    const current = await read($, view)
    const list = await read($, accounts)
    const note = await read($, message)
    const noteRow = note ? <Text color={note.isError ? 'red' : 'green'}>{note.text}</Text> : null

    if (current.mode === 'list') {
      return (
        <Box flexDirection="column" gap={1}>
          <Text dimColor>Select an account to edit it. Tokens are never shown or sent to Claude.</Text>
          <Box flexDirection="column">
            {list.length === 0 && <Text dimColor>No accounts yet.</Text>}
            {list.map((a, i) => (
              <Button key={`account-${a.name}`} hotkey={i < 9 ? String(i + 1) : undefined} onPress={() => void openEditor($, a)}>
                {`${i + 1}. ${a.name}`} <Text dimColor>{describe(a)}</Text>
              </Button>
            ))}
          </Box>
          <Box flexDirection="row" gap={2}>
            <Button key="add" hotkey="a" label="+ Add account" onPress={() => void openEditor($, null)} />
            <Button key="refresh" hotkey="r" label="Refresh" onPress={() => void reload($)} />
          </Box>
          {noteRow}
        </Box>
      )
    }

    const editing = current.originalName
    const existing = editing ? list.find(a => a.name === editing) : undefined
    const f = await read($, form)
    const setField = (field: keyof Form) => (value: string) => void update($, form, old => ({ ...old, [field]: value }))

    return (
      <Box flexDirection="column" gap={1}>
        <Text bold>{editing ? `Account: ${editing}` : 'New account'}</Text>
        <Input key="name" label="Name          " value={f.name} placeholder="e.g. alpha" onInput={setField('name')} onSubmit={setField('name')} />
        <Input key="label" label="Shop label    " value={f.label} placeholder="optional, e.g. the shop name" onInput={setField('label')} onSubmit={setField('label')} />
        <Input
          key="clientId"
          label="Client Id     "
          value={f.clientId}
          placeholder={existing?.clientIdTail ? `${existing.clientIdTail} (leave blank to keep)` : 'from Vendor Center > Settings > Applications'}
          onInput={setField('clientId')}
          onSubmit={setField('clientId')}
        />
        <Input
          key="token"
          label="Refresh token "
          placeholder={existing?.hasToken ? 'stored (leave blank to keep; type to replace)' : 'from Generate Token in Vendor Center'}
          onInput={value => {
            pendingToken = value
          }}
          onSubmit={value => {
            pendingToken = value
          }}
        />
        <Box flexDirection="row" gap={2}>
          <Button key="save" hotkey="s" label="Save" onPress={() => void save($, editing)} />
          {editing && <Button key="test" hotkey="t" label="Test login" onPress={() => void testLogin($, editing)} />}
          {editing && !current.confirmDelete && (
            <Button key="delete" hotkey="d" label="Delete" onPress={() => void update($, view, () => ({ ...current, confirmDelete: true }))} />
          )}
          {editing && current.confirmDelete && (
            <Button key="confirm-delete" hotkey="y" label={`Yes, delete ${editing}`} onPress={() => void remove($, editing)} />
          )}
          <Button key="back" hotkey="b" label="Back" onPress={() => void backToList($)} />
        </Box>
        <Text dimColor>The token is visible while you type it here, but it is saved only to this account's file and never sent to Claude.</Text>
        {noteRow}
      </Box>
    )
  })
}
