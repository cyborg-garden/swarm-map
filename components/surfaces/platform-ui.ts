// components/surfaces/platform-ui.ts
//
// UI-layer derivations of the surface registry (lib/surfaces/registry.ts).
//
// The registry is pure and server-safe, so anything React- or copy-flavored
// lives here instead: Lucide icons, form-field labels, credential-field
// descriptors with placeholders. Every per-platform UI map that used to be
// hand-maintained in a page or dialog is either derived from the registry or
// declared here ONCE as Record<SurfaceSlug, ...> — so a new platform fails to
// compile (and fails platform-ui.test.ts) until its UI metadata exists, instead
// of silently falling through to a generic label.
//
// Wording rule carried over from the registry: the admission allowlist is who
// the bot ANSWERS, not who administers it. NEVER label these fields "Admins" —
// that conflation caused the silent-bot incident (see registry.ts header).

import { Hash, MessageSquare } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { SURFACES, SURFACE_SLUGS, type SurfaceSlug } from '@/lib/surfaces/registry'
import { CONNECT_CONFIG_KEYS } from '@/lib/surfaces/derive'

// ── Icons ─────────────────────────────────────────────────────────────────────
//
// Icons are UI vocabulary, not registry facts.

/** Row icons for the harness surfaces tab (rendered at h-4 w-4). */
export const SURFACE_LIST_ICONS: Record<SurfaceSlug, LucideIcon> = {
  signal: MessageSquare,
  telegram: MessageSquare,
  mattermost: Hash,
  discord: MessageSquare,
  slack: Hash,
}

// ── Admission field labels (settings UI) ──────────────────────────────────────

/**
 * Labels for the admission allowlist inputs ({P}_ALLOWED_USERS and the
 * group/channel allowlist). UI copy, keyed per platform because the native id
 * each platform stores differs (E.164 phones vs numeric chat ids vs channel
 * ids). These label ADMISSION — never "Admins" (admin privilege is the separate
 * surfaceAdmins overlay).
 */
export const ADMISSION_FIELD_LABELS: Record<SurfaceSlug, { users: string; groups: string }> = {
  signal: { users: 'Phone numbers (E.164)', groups: 'Group IDs' },
  telegram: { users: 'User IDs', groups: 'Chat IDs' },
  mattermost: { users: 'User IDs', groups: 'Channel IDs' },
  discord: { users: 'User IDs', groups: 'Channel IDs' },
  slack: { users: 'User IDs', groups: 'Channel IDs' },
}

// ── Credential form fields (edit-surface dialog) ──────────────────────────────

export type CredentialField = {
  /** Stable React key — historically identical to configKey. */
  key: string
  label: string
  /**
   * Key in the connect-route config payload; buildConnectEnvVars
   * (lib/env-helpers.ts) maps it to the env var this metadata is keyed by.
   */
  configKey: string
  placeholder?: string
}

/**
 * Per-credential-var UI metadata, keyed by the registry env var name. The
 * per-platform field lists below are derived by walking spec.credentials, so a
 * credential var added to the registry without an entry here fails the
 * invariant test (and throws at module load) instead of silently rendering no
 * input for it. configKey is NOT here — it is wire protocol, sourced from
 * CONNECT_CONFIG_KEYS (lib/surfaces/derive) so the form payload and
 * buildConnectEnvVars cannot disagree.
 */
export const CREDENTIAL_FIELD_META: Record<string, Omit<CredentialField, 'key' | 'configKey'>> = {
  SIGNAL_ACCOUNT: { label: 'Phone Number (SIGNAL_ACCOUNT)', placeholder: '+1234567890' },
  SIGNAL_HTTP_URL: { label: 'Signal HTTP URL', placeholder: 'http://host.docker.internal:8080' },
  TELEGRAM_BOT_TOKEN: { label: 'Bot Token (TELEGRAM_BOT_TOKEN)', placeholder: '123456789:ABCdefGHIjklMNOpqrsTUVwxyz' },
  MATTERMOST_URL: { label: 'Mattermost URL', placeholder: 'https://mattermost.example.com' },
  MATTERMOST_TOKEN: { label: 'Bot Token (MATTERMOST_TOKEN)', placeholder: 'your-bot-token' },
  DISCORD_BOT_TOKEN: { label: 'Bot Token (DISCORD_BOT_TOKEN)', placeholder: 'MTAx...xxxx.xxxxxx.xxxx' },
  SLACK_BOT_TOKEN: { label: 'Bot Token (SLACK_BOT_TOKEN)', placeholder: 'xoxb-...' },
  SLACK_APP_TOKEN: { label: 'App Token (SLACK_APP_TOKEN)', placeholder: 'xapp-...' },
}

/**
 * { platform: credential form fields } — derived from spec.credentials in
 * registry order (which is also the stored/strip order). Replaces the
 * hand-maintained PLATFORM_FIELDS in edit-surface-dialog.
 */
export const PLATFORM_CREDENTIAL_FIELDS: Record<SurfaceSlug, CredentialField[]> =
  Object.fromEntries(
    SURFACE_SLUGS.map((p) => [
      p,
      SURFACES[p].credentials.map((envVar): CredentialField => {
        const meta = CREDENTIAL_FIELD_META[envVar]
        const wire = CONNECT_CONFIG_KEYS[envVar]
        if (!meta) throw new Error(`No credential field metadata for ${envVar} (${p})`)
        if (!wire) throw new Error(`No connect config key for ${envVar} (${p})`)
        return { key: wire.configKey, configKey: wire.configKey, ...meta }
      }),
    ]),
  ) as Record<SurfaceSlug, CredentialField[]>
