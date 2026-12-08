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
- **It checks what it reads.** A member's records are handed on only when they add up to the
  commit that member's repo vouches for. See Checked reads.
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
| Room-scoped session | It signs in with a session whose scope names its one room: one community, one channel key, and of the room's collections only messages and reactions. A session with a wider scope, with no scope, or without a key binding is not used, and `connect()` fails. It may also hold read access to the community's members space, for roles, and nothing else. A session that carries a right to manage any room is not used. |
| Confirmed posts | After a write it checks that the room lists this account as a writer and that the record is there with the content hash the server returned. A write that is not confirmed is taken back and the post fails. The error says what is in the room: see Posting. |
| Listed writers only | It asks only for the repos the room lists as writers. A record in any other repo is never fetched. The room's list says who writes now and not since when, so the connector keeps the time of each look at the list. An account that turns up on the list is new to it, and two bounds apply to what it wrote before. A count is the real bound: of a new writer's records only the newest `newWriterBacklog` (20 unless set) are handed on, whatever any clock says. A time is an advisory bound on top: records older than the last look that did not show the account, less `listingSlackMs` (five minutes unless set), are left out, by the member server's own word for when they were written. Guaranteed: everything a member writes after the first look that shows it is delivered. Of what it wrote before that look, at most `newWriterBacklog` records are delivered, the newest ones. Every record left out by either bound is logged as a count and added to `status().dropped` (`byFloor`, `byCap`). |
| One writer at a time | Each writer is read on its own, a few at once. A read of the room waits `readWaitMs` (two seconds, or `requestTimeoutMs` if that is less) for them and then hands on what has come; a read still under way carries on and is handed on by a later read of the room. A writer whose server took longer than that is read in a lane of its own, two at a time, until it answers in time again. A member's server that fails or never answers costs that writer a wait and nobody else anything. A writer's place moves only after a listener has been handed what was read. A reaction waits until the writer of its message has been read. |
| Checked reads | A read of a repo's ops is asked for under a key share made for that one request, against the `#atproto_kem` key in the repo account's DID document. The answer carries the repo's commit and a code over it that only the holder of that key can make. The connector folds every op it reads into a hash over the repo's records, and checks that each record body encodes to the content hash it is listed under. When the end of the log is reached, the hash must be the one in the commit and the last revision read must be the commit's. Until then nothing of that repo is handed on. An answer with no code, a code that does not fit, a commit for another repo or space, a missing or changed record, or a commit of another revision is not used: nothing is delivered from it and the writer's place does not move. A repo is read from its start the first time; the checked hash is then kept, in the cursor too, and later reads carry on from it. The community's member records are read the same way. |
| Sender from the repo | Who sent a record is the account whose repo it was read from. No field inside a record is read for it. |
| Bots by roster | `botRoster` is the door's own list of agent accounts. An account on it is a bot. What an account says of itself (`selfDeclaredBot`) can mark one more account as a bot and never clears one. The agent's own account is always a bot. |
| Approvals bind to content | Every message the connector hands on or posts is remembered with its content hash. A reaction is passed to the door only while its message has never been edited. After any edit, a reaction on that message is not passed on, whichever came first. A reaction read before its message waits for the message for three polls in which that message's writer was not held back, in memory only, and is not passed on if the message has not come by then. A deleted message keeps its key, marked: a record written at that key later counts as edited. Up to `knownMax` messages are remembered, 5000 unless set. Past that the oldest message of someone else is forgotten first, and a forgotten message cannot be approved. |
| Credential renewal | It asks for a fresh room credential every `renewMs`, one minute unless set, on a timer of its own that no slow read delays. A refusal stops it for good: it forgets what it holds, reads no more and calls `onFatal`. A server that does not answer, fails, or says it is busy (status 408, 425, 429, 5xx) is not a refusal: reading waits and starts again when the credential is renewed. A grant is good for one sign-in: every sign-in with the same grant waits for the one request, across a close and a new connect too. A sign-in that fails before anything is sent leaves the grant as it was, and it is sent again freely. A sign-in that may have reached the server and brought no answer leaves the grant possibly spent: it is not sent again for `grantRetryMs` (30 seconds unless set), then once more. If that is refused the connector stops for good and says `the sign-in grant was used and the answer was lost; a new grant is needed`. If that answer is lost too, the grant is not sent a third time and the connector stops, saying so. A caller waits one time limit and the request stays out for four. An answer is used only while its grant is still the one in hand; otherwise the new grant it brings goes to `onGrantRotated` unused. A request that has not settled after five time limits stops the connector for good, with the reason that its grant may be spent. A session refused for its scope has the grant it brought ended at the account's server, or handed to `onGrantRotated` where that cannot be done, and the log says which. |
| Fresh roles | A member record gives its roles to the account it names now: when it is deleted or names someone else, the account it named before loses them. Roles count only while the member records were read to their end within `rolesMaxStaleMs`, twice `renewMs` unless set. Past that nobody holds a role, in events and in `facts()`, until they are read again. |
| Fast cut-off | `close()` drops the session, the credentials and the transport's keys, and stops reading in the same step. A read, a renewal or a sign-in already under way hands nothing on and keeps nothing. A sign-in that was under way can still bring a new grant: after `close()` it goes to `onGrantRotated` unused, so the stored grant still works at the next start. `revoke()` cuts off the same way, leaves the connector unable to connect again, and tells the account's server the grant is over. A connector that is closed or stopped holds no grant, so the caller passes the stored one: `revoke({ grant })`. With no grant in hand and none given, `status().why` says that nothing was ended; it says the same when a sign-in was under way and brought no grant to end. The request that ends a grant is given up at the end of the wait, and its socket closed. It returns after `revokeWaitMs`, three seconds unless set. The transport keeps its keys until a sign-in that was under way has settled, six request time limits at most, so that a grant arriving late is ended too; then they are forgotten. If a grant could not be ended, `status().why` says so and `onFatal` is called with the same words. |
| Limits | Every request has a time limit (`requestTimeoutMs`, 15 seconds) and every answer a size limit (`maxResponseBytes`, 2 MB), both passed to the transport. Lists are read in pages of `pageSize`. A writer's repo is read up to `maxPagesPerWriter` pages and for `writerBudgetMs` (one request time limit unless set) in one read of the room, and the writer list up to `maxWriterPages`; what is left waits for the next read. One read of the room reads at most `maxOpsPerTick` ops, and every page counts against that, one that holds nothing too. While a repo's log is being read to its end, what is waiting to be handed on is held in memory, the newest `maxHeldOps` (1000 unless set); older ones are left out, logged as a count and added to `status().dropped`. A restart in the middle of such a read loses nothing: the writer's place has not moved, and the log is read again. |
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
  cursor holds revisions, message addresses, content hashes, the checked hash over each writer's
  records, the list of writers and the time of the last look at it. It holds no text and no secret.
- Each refresh of the session yields a new grant. `onGrantRotated` receives it, to be stored
  where secrets are kept.

## For whoever runs it

- `onFatal(why)` is called once when the connector stops for good. After that `connect()` is
  refused: a new connector is made for a new start.
- A `connect()` that fails leaves the state `closed`, or `idle` if it never connected.
- `status()` answers at any time: `state` is `idle`, `live`, `closed`, `stopped` or `revoked`,
  `why` gives the reason for `stopped`, or says that a grant could not be ended after `revoke()`,
  `holding` says whether any token or credential is in memory (false in every state but `live`
  and while connecting), and `dropped` counts records that were left out (`byFloor`, `byCap`).
- Whoever runs it stores the newest grant from `onGrantRotated` and gives it to
  `revoke({ grant })` when the connector no longer holds one.
- `log` receives state changes as plain lines, with no token and no message text.

## The HTTP transport

`createColibriHttpTransport` (`lib/door/connectors/colibri-http.ts`) talks to real servers with
Node's own `http`, `https`, `dns` and `crypto`. The checks on a read are in
`lib/door/connectors/colibri-verify.ts`, which uses `@noble/hashes` for BLAKE3.

- **Sign-in.** It trades the grant for a session at the account's own server, with a proof of the
  key the grant is bound to (DPoP, ES256). `loadDpopKey` supplies that key each time it is not
  in memory; `forget()` drops it. A server that does not say how long a session lasts is taken
  to mean five minutes.
- **Where to sign in.** The account's server names who signs its accounts in, by origin. That
  server's own document must carry that origin as its `issuer`, and its token and revocation
  endpoints must be at the same origin. Otherwise the grant is not sent.
- **Sent or not.** A request that fails before a connection stands throws `ColibriNotSent`. Any
  later failure may have reached the server.
- **Session requests** carry the same kind of proof, bound to the request and the token.
- **Credential requests** are signed with a key made in memory for this run, over the credential
  and the account it is shown to.
- **Reads of a repo's ops** also carry a key share, new for each request, made against the repo
  account's `#atproto_kem` key. The answer is handed on only when the code on it fits its commit
  under the secret that share and that key agree on, the commit names the repo and space asked
  for, and the commit in the body is the same one. An account with no such key is not asked.
- **Finding servers.** An account's server and key come from its DID document: `did:plc` from
  the directory at `plcUrl`, `did:web` from the host, which must be a plain host with at most a
  port. The document must carry the DID asked for as its `id`. What is found is kept for
  `resolveTtlMs` (five minutes), a failed look-up is remembered for `resolveFailTtlMs` (30
  seconds), and look-ups of one account at the same moment share one request.
- **Where a request may go.** A server address from a DID document is an origin and nothing
  more: `https`, a host, maybe a port. One with a user, a path, a query or a fragment is refused.
  The transport looks the host's name up itself. Every address the name has must be a public
  one: loopback, private, link-local, shared, unique-local, multicast, unspecified and reserved
  ranges are refused, in IPv4 and IPv6, and so is an IPv6 address that carries such an IPv4
  address. The request is sent to the addresses that were checked, under the host's own name.
  The directory at `plcUrl` is set by whoever runs the connector and is exempt.
- **Ending a grant** goes to the revocation endpoint, with the caller's signal.
- **Limits.** Every request ends at its signal or after `timeoutMs` (30 seconds), whichever comes
  first, and its socket is closed. An answer is counted as it arrives and the socket is closed
  the moment it passes the caller's limit. Redirects are not followed.
- **Answers.** A yes is a JSON object. Anything else under a success status is a failed request.
  A server's word for an error is passed on only as a short code.
- **In the clear.** Only `https` is used. With `allowLoopbackHttp`, servers on this machine are
  allowed, over `https` or plain `http`; that is for a local test stack.
- **Secrets.** No token, key or credential appears in an error or a log line.

## Trust

The connector reads each member's server directly, with a credential from the community's
server. No index or app view sits between.

- **The DID directory** is trusted for each account's document: its server and its
  `#atproto_kem` key. For a `did:web` account that is the account's own host.
- **A member's server** holds that member's `#atproto_kem` key, so it speaks for that member's
  repo. It can say anything in the name of its own members, and can hold back what a member
  wrote. It cannot speak for a member on another server.
- **Anything between** the connector and a member's server cannot change, add or leave out a
  record without the read being refused.
- **The community's server** is trusted for who the writers are, and, through its own repo in
  the members space, for who holds which role.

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

`lib/door/__tests__/colibri-verify.test.ts` holds the checks on a read to vectors made with the
reference packages. `lib/door/__tests__/colibri-http.test.ts` covers the HTTP transport: which
addresses it sends to, sign-in and its discovery, ending a grant, account look-up, checked
reads, socket limits, and that no secret reaches an error. Its servers are ones it starts on
127.0.0.1.

`lib/door/__tests__/colibri-http.stack.test.ts` runs the connector and the HTTP transport
against a real AT Protocol stack on this machine: a room-pinned sign-in, a person's message
with its facts, a message with a file attached, a confirmed post, edits, deletes, reactions,
paging, a refused write outside the room, removal from the room, an ended grant, refused wide
and managing sessions, and reads of one member through a stand-in that changes answers. It is
outside the default suite and runs only when `COLIBRI_STACK_NET` names the file the local stack
wrote. With `COLIBRI_STACK_LEXICONS` naming the `lexicons` folder of Colibri's lexicon package,
the space types and records it publishes are Colibri's own. `lib/door/testing/colibri-stack.ts`
holds its set-up, which obtains a grant with no browser for throwaway accounts.

```sh
COLIBRI_STACK_NET=/path/to/net.json COLIBRI_STACK_LEXICON_PASSWORD=... npm run colibri:stack
```
