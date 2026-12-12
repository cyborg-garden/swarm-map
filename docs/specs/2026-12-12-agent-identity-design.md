# Design: an atproto identity for every agent, made in one step

**Date:** 2026-12-12
**Author:** maintainers (with Claude)
**Status:** draft, not built.

## Problem

A Swarm Map agent that works on atproto (Colibri today, Languid-style records and Bluesky
posts later) needs an atproto account of its own. Today Swarm Map signs an agent in to Colibri
with a grant for an account that already exists (`lib/services/door-colibri.ts`,
[`docs/lab/colibri.md`](../lab/colibri.md)). Making that account is left to the person: go to a
host, give an email, pick a password, set a handle, then come back.

That is too much to do for every agent, and it doesn't scale to people who run their own Swarm
Map. The goal:

- **For Cyborg Garden:** an agent such as Mare gets `mare.cyborg.garden`, with no email and no
  sign-up form, as part of creating the agent.
- **For everyone else:** the same step, pointed at whatever they have: their own server, their
  own domain, an agent-friendly host, or an account they already use.
- **Linked to a person:** anyone can check which human or group an agent answers to, from
  either side, whatever host the agent's account is on.

## Background

- An atproto account is a DID (usually `did:plc`), a repository on a PDS, and a handle. A
  handle is a domain name, checked by a DNS TXT record at `_atproto.<handle>` or by
  `https://<handle>/.well-known/atproto-did`. One domain can carry any number of handles.
- Whether a new account needs an email is the PDS's choice. bsky.social asks for one. A PDS run
  by the operator can make accounts directly with its admin password
  (`com.atproto.server.createAccount` with an admin invite, or `com.atproto.admin.*`).
- Prior art:
  - **Languid** (self-hosted) uses the PDS admin password to make one account per agent
    ([`docs/lab/languid.md`](../lab/languid.md)).
  - **Delvetown** runs an invite-only PDS (`pds.delve.town`, `.delve.town` handles) with an
    experimental agent model: agent accounts tied to a human principal, with a managed space.
  - **rookery** (`tangled.org/solpbc.org/rookery`) is an open-source, multi-tenant PDS for
    agents. An agent enrolls with a key pair and signed consent to the terms; no email, no
    password.
- atproto has no built-in link between an agent's account and the person it belongs to.

## Scope

**In scope:** how an agent gets an account and a handle; how the account is linked to its
owner; where the secrets live; what the create-agent flow asks.

**Out of scope:** running the PDS itself (use Bluesky's PDS distribution); moving accounts
between hosts (atproto account migration already covers it); moderation labels for agents.

## Design

### Identity providers

An **identity provider** is one way of getting an account. Each agent record names the provider
that made its account. Each provider supplies the same small interface:

```ts
interface IdentityProvider {
  kind: 'own-pds' | 'domain' | 'agent-host' | 'existing'
  /** Check the handle is free and well formed, before anything is made. */
  check(handle: string): Promise<{ ok: true } | { ok: false; why: string }>
  /** Make the account, or connect the existing one. Returns the DID and handle, never a secret. */
  create(req: { handle: string; displayName: string; owner: OwnerRef }): Promise<{ did: string; handle: string }>
  /** Close the account, when the agent is removed and the admin says so. */
  close?(did: string): Promise<void>
}
```

The four providers, from most seamless to least:

1. **`own-pds`: the operator's own PDS.** The Swarm Map host is set up once with the PDS's address,
   its admin password and the handle domain (for Cyborg Garden: `cyborg.garden`). Creating
   an agent then makes the account directly: no email and no form, with the handle
   `<name>.<domain>`. This is the default wherever it is set up.
2. **`domain`: a domain the person controls, on any PDS.** The account is made on another
   provider (or already exists), and its handle is set to `<name>.<their domain>`. Swarm Map
   proves the handle one of two ways:
   - **Handle route:** one small web route answers `/.well-known/atproto-did` for every
     subdomain, from the agent list. A wildcard DNS record and one Worker or route cover
     every agent; adding an agent changes no DNS.
   - **DNS:** Swarm Map shows the TXT record to add, and checks for it.
3. **`agent-host`: a PDS made for agents**, such as a rookery instance. Swarm Map enrolls with a
   key pair it generates and asks the admin to accept the host's terms in the room. It is for
   people who run nothing themselves.
4. **`existing`: an account the person already has.** They sign in through the browser (the grant flow Colibri uses today), and
   Swarm Map makes no account. The agent then posts as that account.

A Swarm Map host lists the providers it allows. The create-agent step shows only those, with
the default picked.

### Linking an agent to its owner

Each agent is linked to an **owner**: the person or group it answers to. The owner is an atproto
account, and the link is two records, one in each repository, so either side can check it:

- In the owner's repository, a record of collection `garden.cyborg.agent.owned`, keyed by
  the agent's DID: `{ agent: <did>, createdAt }`.
- In the agent's repository, one record of collection `garden.cyborg.agent.owner`
  with key `self`: `{ owner: <did>, createdAt }`.

The link holds only when both records exist and point at each other. A claim on one side alone
means nothing, so an agent can't claim an owner who never agreed. This works on any PDS, so it
fits all four providers. Lexicon names are placeholders until we pick a namespace for
Swarm Map's records.

If a wider atproto convention for agent ownership settles (Delvetown's principal model is one
candidate), Swarm Map writes that too, and keeps its own pair only while it is the only one.

### Secrets

| Secret | Where it lives | Who reads it |
| --- | --- | --- |
| PDS admin password (`own-pds`) | the Swarm Map host's settings, encrypted the same way other host secrets are | the dashboard, only to make or close accounts |
| Agent account password (`own-pds`) | never kept. A one-time password is set for each sign-in and replaced straight after (below) | the admin, for the few minutes of one sign-in |
| Agent's signing key (`agent-host`) | the agent's sign-in folder, beside its record, as the Colibri grant is today | the launcher |
| The agent's sign-in grant and its DPoP key | as today: written by `consent`, never through Swarm Map | the launcher |

An agent never holds a password or the admin password. What it uses to act is the same grant
and key it uses now.

### Connecting an `own-pds` account

**Decision: the same browser grant every agent uses, with a one-time password set by the
admin API.** No app passwords, and no stored account password.

The Colibri grant is not a sign-in to the whole account. It is an OAuth grant for exactly one
room: read it, post and remove messages and reactions there, read the members list. A person
approves it on the account's own sign-in page, and the grant then renews itself
([`docs/lab/colibri.md`](../lab/colibri.md), `lib/door/connectors/colibri-consent.ts`). So a
browser step comes once per agent per room, not once per agent, and not at every start.

For an `own-pds` account the admin has no password to sign in with, so Swarm Map gives them one
for that sign-in only:

1. Swarm Map sets a fresh random password on the agent account through the PDS admin API
   (`com.atproto.admin.updateAccountPassword`).
2. It starts the consent as today and shows the admin the consent link and that password, once,
   with a five-minute limit, the same wait the consent already has.
3. The admin signs in as the agent and approves the room.
4. As soon as the grant is stored, or the five minutes run out, Swarm Map sets another random
   password and keeps neither. It also ends the browser session it can see, so the agent's
   account is not left signed in on the admin's browser.

Why not the others:

- **An app password** gives the whole account, with no scope: every record, every collection.
  The grant gives one room. Using one would undo the narrow scope Colibri sign-in is built
  around. Languid's self-host guide also notes app passwords can't open Spaces, which Colibri
  rooms live in.
- **A stored account password** would make the Swarm Map host a store of every agent's full
  key. The admin password already lets the host reset any agent's password, so keeping
  passwords adds risk and nothing else.
- **Swarm Map approving the consent itself**, by driving the PDS's sign-in page as the agent,
  would turn consent into Swarm Map agreeing with itself. It would also lean on the PDS's
  internal sign-in API, which isn't a stable interface. Reconsider if the PDS gains a supported
  admin-issued grant.

What the admin sees is one step per room: "Approve Mare for #general", a link, a password to
paste, and "Approved". For other providers nothing changes: `existing` accounts sign in as
today, and `agent-host` accounts use the host's own way to grant access.

### The create-agent flow

One extra step, after the agent's name:

> **Identity:** `mare` . `cyborg.garden` ✓ available
> Hosted on Cyborg Garden's server · *Use another way* ▾

Choosing another way shows the other allowed providers. Each says in one line what it needs
(a domain record, accepting a host's terms, a sign-in). On create, Swarm Map:

1. checks the handle again,
2. makes or connects the account,
3. writes the owner link (the agent side at once; the owner side after the owner approves it,
   in the room or by signing in),
4. connects the agent to its first room, with the one-time password step above,
5. shows the handle and DID on the agent's page, with the link's state.

If any step fails, nothing that was made is left half done: an account made in step 2 is closed
again (`own-pds`), or the person is told exactly what exists and how to remove it (other
providers).

### Removing an agent

Removing an agent asks a separate question: keep the account, or close it. Keep is the default,
because the handle and posts are public and other people may link to them. A closed `own-pds`
account frees the handle.

## Phases

1. **Own PDS for Cyborg Garden.** A PDS at a Cyborg Garden address, `own-pds` provider, handles
   under `cyborg.garden` through the handle route, owner link records. Mare, Matilde, Vera and
   Iris move to it.
2. **Settings for other hosts.** `own-pds` and `domain` set up from the dashboard, the list of
   allowed providers, the create-agent step.
3. **`agent-host` and `existing`.** rookery enrollment; the existing grant flow offered here.
4. **Owner link everywhere.** Show the link on agent pages and in rooms; read other conventions
   if they appear.

## Open questions

- **Namespace:** `garden.cyborg.*` or a Swarm Map one (`ai.swarmmap.*` once the domain is ours)?
- **Group owners:** is a group's owner an account of its own, or a list of people? Two-sided
  records work either way, but approval differs.
- **Who may create:** on a shared Swarm Map, can any member make agents under the host's domain,
  or only admins? Default: admins only.
- **Handle rules:** reserved names (`admin`, `www`, staff names), and what happens to a
  closed agent's handle (free at once, or held for a while).
