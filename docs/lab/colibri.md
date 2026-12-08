# The Colibri connector

Colibri is a chat app shaped like Discord: communities, channels, roles. Each channel is an
AT Protocol space, a room whose messages live in each member's own repo on each member's own
server. This page says what the connector for that surface does and where each fact the rules
read comes from. Read the [Pi slice](pi-slice.md) first if "door", "cell" or `decide()` are new
to you.

The code is `lib/door/connectors/colibri.ts`. The surface id is `colibri`.

## In short

- **One connector, one channel.** It is started for one channel and reads and posts nowhere else.
  The room id is the channel's space reference, `at:space/<community>/<type>/<key>`.
- **It decides nothing.** Every message it reads becomes an event for the door, which asks
  `decide()`. Every post is one the door already allowed.
- **It reads by polling.** One call asks the room which writers have something new, one reads
  the community's member records for roles, and one more per writer with something new fetches
  it, a page at a time. The interval is `pollMs`, one second unless set.
- **It reads only when someone listens.** Until the door has registered with `onEvent`, no
  member's repo is read and no writer's place moves.
- **It holds no network code.** Every request goes through the transport it is given. Request
  signing and the keys live there. There are two transports: the HTTP one for real servers
  (`lib/door/connectors/colibri-http.ts`, see The HTTP transport) and the in-memory fake the
  tests use.
- **The door runs it only where the surface is named live.** The test rig
  (`lib/door/testing/colibri-rig.ts`) is the one place that does, after it has proved the grant
  is the fake's.

```
  member's server  <--\
  member's server  <---+--  transport  <-->  connector  <-->  door  <-->  cell
  community server <--/     keys, signing    one room         rules
```

## The rules it keeps

| Rule | What the connector does |
|---|---|
| Room-scoped session | It signs in with a session whose scope names its one room: one community, one channel key. A session with a wider scope, with no scope, or without a key binding is not used, and `connect()` fails. It may also hold read access to the community's members space, for roles, and nothing else. A session that carries a right to manage any room is not used. |
| Confirmed posts | After a write it checks that the room lists this account as a writer and that the record is there with the content hash the server returned. A write that is not confirmed is taken back and the post fails. The error says what is in the room: see Posting. |
| Listed writers only | It asks only for the repos the room lists as writers. A record in any other repo is never fetched. The room's list says who writes now and not since when, so the connector keeps the time of each look at the list. An account that turns up on the list is new to it, and two bounds apply to what it wrote before. A count is the real bound: of a new writer's records only the newest `newWriterBacklog` (20 unless set) are handed on, whatever any clock says. A time is an advisory bound on top: records older than the last look that did not show the account, less `listingSlackMs` (five minutes unless set), are left out, by the member server's own word for when they were written. Guaranteed: everything a member writes after the first look that shows it is delivered. Of what it wrote before that look, at most `newWriterBacklog` records are delivered, the newest ones. Every record left out by either bound is logged as a count and added to `status().dropped` (`byFloor`, `byCap`). |
| One writer at a time | Each writer is read on its own. A member's server that fails or never answers costs that writer a wait and nobody else anything. A writer's place moves only after a listener has been handed what was read. A reaction waits until the writer of its message has been read. |
| Sender from the repo | Who sent a record is the account whose repo it was read from. No field inside a record is read for it. |
| Bots by roster | `botRoster` is the door's own list of agent accounts. An account on it is a bot. What an account says of itself (`selfDeclaredBot`) can mark one more account as a bot and never clears one. The agent's own account is always a bot. |
| Approvals bind to content | Every message the connector hands on or posts is remembered with its content hash. A reaction is passed to the door only while its message has never been edited. After any edit, a reaction on that message is not passed on, whichever came first. A reaction read before its message waits for the message for three polls in which that message's writer was not held back, in memory only, and is not passed on if the message has not come by then. A deleted message keeps its key, marked: a record written at that key later counts as edited. Up to `knownMax` messages are remembered, 5000 unless set. Past that the oldest message of someone else is forgotten first, and a forgotten message cannot be approved. |
| Credential renewal | It asks for a fresh room credential every `renewMs`, one minute unless set, on a timer of its own that no slow read delays. A refusal stops it for good: it forgets what it holds, reads no more and calls `onFatal`. A server that does not answer, fails, or says it is busy (status 408, 425, 429, 5xx) is not a refusal: reading waits and starts again when the credential is renewed. A grant is good for one sign-in, so it is sent once: every sign-in with the same grant waits for the one request, across a close and a new connect too. A caller waits one time limit and the request stays out for four. An answer is used only while its grant is still the one in hand; otherwise the new grant it brings goes to `onGrantRotated` unused. A request that has not settled after five time limits stops the connector for good, with the reason that its grant may be spent. A session refused for its scope has the grant it brought ended at the account's server, or handed to `onGrantRotated` where that cannot be done, and the log says which. |
| Fresh roles | A member record gives its roles to the account it names now: when it is deleted or names someone else, the account it named before loses them. Roles count only while the member records were read to their end within `rolesMaxStaleMs`, twice `renewMs` unless set. Past that nobody holds a role, in events and in `facts()`, until they are read again. |
| Fast cut-off | `close()` drops the session, the credentials and the transport's keys, and stops reading in the same step. A read, a renewal or a sign-in already under way hands nothing on and keeps nothing. A sign-in that was under way can still bring a new grant: after `close()` it goes to `onGrantRotated` unused, so the stored grant still works at the next start. `revoke()` cuts off the same way, leaves the connector unable to connect again, and tells the account's server the grant is over. A connector that is closed or stopped holds no grant, so the caller passes the stored one: `revoke({ grant })`. With no grant in hand and none given, `status().why` says that nothing was ended. It returns after `revokeWaitMs`, three seconds unless set. The transport keeps its keys until a sign-in that was under way has settled, six request time limits at most, so that a grant arriving late is ended too; then they are forgotten. If a grant could not be ended, `status().why` says so and `onFatal` is called with the same words. |
| Limits | Every request has a time limit (`requestTimeoutMs`, 15 seconds) and every answer a size limit (`maxResponseBytes`, 2 MB), both passed to the transport. Lists are read in pages of `pageSize` up to `maxPagesPerWriter` and `maxWriterPages`; what is left waits for the next read. One read of the room hands on at most `maxOpsPerTick` ops, and paging stops once that many are in hand. A writer's place moves only to what its server handed over. Stopping at that cap never skips a record: a commit is always read whole. Only a commit with more ops than `maxPagesPerWriter` pages hold is passed over, and that is logged. |
| No direct messages | Every event is a channel message: `isDm` is false and the room kind is `channel`. A post to any other kind of room is refused. |

## How facts map

A message is a `social.colibri.beta.message` record. A reaction is a
`social.colibri.beta.reaction` record in the repo of whoever reacted.

| Fact | Where it comes from |
|---|---|
| `sender.id` | The DID of the repo the record was read from |
| `sender.display` | The same DID |
| `sender.isSelf` | The repo is the agent's own |
| `sender.isBot` | The door's roster, plus the self-description hint |
| `sender.roles` | The community's member record for that DID: role keys, as written by the community account in its members space. Only that account's repo is read. With no access to the members space, or with a reading that is too old, nobody holds a role |
| `room.id` | The channel's space reference |
| `room.kind`, `isDm` | Always `channel` and `false` |
| `messageId` | The record's address: `<space>/<did>/social.colibri.beta.message/<rkey>` |
| `mention` | A facet with a `social.colibri.beta.richtext.facet#mention` feature naming the agent's DID |
| `inlineMention` | The text under that facet is `@` and the agent's DID, or `@` and one of `mentionNames`, and nothing else |
| `replyToAgent` | The record's `parent` names a message of the agent's own that the connector posted or read and that is still there |
| `replyTo` | The address of the record `parent` names |
| `text` | The record's `text`, cut at `maxInboundChars` (16 000). Empty for a message that is only attachments |
| `attachments` | One per entry in `attachments`, up to `maxAttachments` (10): the blob's hash, its name, its size |
| Edit notice | A later version of a record already handed on. A message whose first version was replaced before it could be read is handed on once, as a message, when its body is read |
| Delete notice | A record already handed on is removed |
| Reaction event | A new reaction record, with the reactor's DID as sender, on a message that still has the hash the door knows |

The text of a message is never searched for names. Only a facet makes a mention.

## Posting

- `send()` writes one message record per piece of text, at most `maxMessageChars` each.
- A reply sits under the message it answers: the first piece carries `parent`.
- A post mentions nobody unless `maxOutboundMentions` is set above zero. Then `@<did>` in the
  text becomes a mention facet when that DID is a listed writer of the room, up to that many per
  post. Nobody else can be mentioned.
- A failed post throws a `ColibriSendError`. Its `left` lists the records of the post that are
  still stored in the room: empty when everything was taken back. `uncertain` is true when the
  server never answered the write, so the record may or may not be there.
- A long reply that fails part-way has its earlier pieces taken back.
- While a post is being checked, the agent's own repo is not read.
- `react()` writes or removes the agent's own reaction record.
- The agent's own posts are not handed back to the door as messages heard. The connector chooses
  each record's key before it writes, so this holds for a post whose outcome it never learned and
  for one it could not take back.

## Delivered once

- What is in the room before the first connect is history and is not delivered.
- What listed writers say while the agent is down is delivered after the next connect, once the
  door listens. With a cursor store this holds across a restart of the process; without one, a
  new process starts from what is in the room then.
- A message is delivered once across a close and a new connect of the same connector.
- With a cursor store (`cursor`), it is delivered once across a restart of the process. The
  cursor holds revisions, message addresses, content hashes, the list of writers and the time
  of the last look at it. It holds
  no text and no secret.
- Each refresh of the session yields a new grant. `onGrantRotated` receives it, to be stored
  where secrets are kept.

## For whoever runs it

- `onFatal(why)` is called once when the connector stops for good. After that `connect()` is
  refused: a new connector is made for a new start.
- A `connect()` that fails leaves the state `closed`, or `idle` if it never connected.
- `status()` answers at any time: `state` is `idle`, `live`, `closed`, `stopped` or `revoked`,
  `why` gives the reason for `stopped`, or says that a grant could not be ended after `revoke()`,
  `holding` says whether any token or credential is in memory (false in every state but `live`
  and while connecting), and `dropped` counts a new writer's records that were left out.
- Whoever runs it stores the newest grant from `onGrantRotated` and gives it to
  `revoke({ grant })` when the connector no longer holds one.
- `log` receives state changes as plain lines, with no token and no message text.

## The HTTP transport

`createColibriHttpTransport` (`lib/door/connectors/colibri-http.ts`) talks to real servers with
Node's own `http`, `https` and `crypto`. It adds no dependency.

- **Sign-in.** It trades the grant for a session at the account's own server, with a proof of the
  key the grant is bound to (DPoP, ES256). `loadDpopKey` supplies that key each time it is not
  in memory; `forget()` drops it.
- **Session requests** carry the same kind of proof, bound to the request and the token.
- **Credential requests** are signed with a key made in memory for this run, over the credential
  and the account it is shown to. A read of a repo's ops also carries a key share, new for each
  request. The transport does not check the commit code a server sends back under that share.
- **Finding servers.** An account's server comes from its DID document: `did:plc` from the
  directory at `plcUrl`, `did:web` from the host. An address is kept for five minutes.
- **Ending a grant** goes to the revocation endpoint the account's server names.
- **Limits.** Every request takes an abort signal. An answer is counted as it arrives and the
  socket is closed the moment it passes the caller's limit. Redirects are not followed.
- **In the clear.** Only `https` is used, except to this machine when `allowLoopbackHttp` is set.
- **Secrets.** No token, key or credential appears in an error or a log line.

## Trust

The connector reads each member's server directly, with a credential from the community's
server. It trusts each member's server for what is in that member's repo, and the community's
server for who the writers are and who holds which role. No index or app view sits between.

## Tests

`lib/door/__tests__/colibri-connector.test.ts` runs the connector against an in-memory fake
(`lib/door/testing/fake-colibri.ts`) that opens no socket. Each rule above has its own tests,
named by the rule. `lib/door/__tests__/colibri-connector-faults.test.ts` covers servers that
fail or never answer, restarts, a post and a read at once, a close or revoke part-way through
something, and long lists. The tests connect first and listen after, as the door does. `lib/door/__tests__/colibri-conformance.test.ts` acts out the conformance
scenarios that are about a message in a room, and asks `decide()` about the events the
connector made.

```sh
npx vitest run lib/door/__tests__/colibri-connector.test.ts lib/door/__tests__/colibri-connector-faults.test.ts lib/door/__tests__/colibri-conformance.test.ts
```

`lib/door/__tests__/colibri-http.test.ts` covers the HTTP transport's keys, proofs, signed
headers, server lookup and socket limits, against a server it starts on 127.0.0.1.

`lib/door/__tests__/colibri-http.stack.test.ts` runs the connector and the HTTP transport
against a real AT Protocol stack on this machine: a room-pinned sign-in, a person's message
with its facts, a confirmed post, edits, deletes, reactions, paging, a refused write outside
the room, removal from the room, an ended grant, and a refused wide or managing session. It is
outside the default suite and runs only when `COLIBRI_STACK_NET` names the file the local stack
wrote. `lib/door/testing/colibri-stack.ts` holds its set-up, which obtains a grant with no
browser for throwaway accounts.

```sh
COLIBRI_STACK_NET=/path/to/net.json COLIBRI_STACK_LEXICON_PASSWORD=... npm run colibri:stack
```
