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
- **The door runs it only where the surface is named live.** The lab launcher names it for a
  config with a `colibri` block (see Starting an agent). The test rig
  (`lib/door/testing/colibri-rig.ts`) names it after it has proved the grant is the fake's.

```
  member's server  <--\
  member's server  <---+--  transport  <-->  connector  <-->  door  <-->  cell
  community server <--/     keys, signing    one room         rules
```

## The rules it keeps

| Rule | What the connector does |
|---|---|
| Room-scoped session | It signs in with a session whose scope names its one room: one community, one channel key, of the room's collections only messages and reactions, and of the actions only `read`, `create` and `delete`, all named in the scope. The connector reads, makes records of its own and removes them; it never changes a record, so `update` is not among them, and a session that leaves out any of the three is refused, since the agent would start and then fail at every post. A scope that names no collection or no action for the room (no action named is every action), or carries a part or an action the connector does not know, is not read as harmless: it is refused. A session with a wider scope, with no scope, or without a key binding is not used, and `connect()` fails. It may also hold read access to the community's members space, for roles, and nothing else. Its scope there names member records alone, since a part that names no collection carries every collection of its space type. The connector uses only member records; it still fetches every record in that space, roles and labels among them, to check the whole against the space's commit. A session that carries a right to manage any room is not used. |
| Confirmed posts | After a write it checks that the room lists this account as a writer and that the record is there with the content hash the server returned. A write that is not confirmed is taken back and the post fails. The error says what is in the room: see Posting. |
| Listed writers only | It asks only for the repos the room lists as writers. A record in any other repo is never fetched. The room's list says who writes now and not since when, so the connector keeps the time of each look at the list. An account that turns up on the list is new to it, and two bounds apply to what it wrote before. A count is the real bound: of a new writer's records only the newest `newWriterBacklog` (20 unless set) are handed on, whatever any clock says. A time is an advisory bound on top: records older than the last look that did not show the account, less `listingSlackMs` (five minutes unless set), are left out, by the member server's own word for when they were written. Guaranteed: everything a member writes after the first look that shows it is delivered. Of what it wrote before that look, at most `newWriterBacklog` records are delivered, the newest ones. Every record left out by either bound is logged as a count and added to `status().dropped` (`byFloor`, `byCap`). Neither bound applies to a change to a message that was handed on: its edit or its removal is always passed. |
| One writer at a time | Each writer is read on its own, eight at once at most. A read of the room waits `readWaitMs` (two seconds, or `requestTimeoutMs` if that is less) for them and then hands on what has come; a read still under way carries on and is handed on by a later read of the room. A writer whose server took longer than that is read in a lane of its own, two at a time, until it answers in time again. A member's server that fails or never answers delays its own writers. It holds one read slot until its time limit, and never more than half the slots of a lane once it has failed three times in a row. A writer's place moves only after a listener has been handed what was read. A reaction holds up nothing: the records read with it are handed on at once. |
| Checked reads | A read of a repo's ops is asked for under a key share made for that one request, against the `#atproto_kem` key in the repo account's DID document. The answer carries the repo's commit and a code over it that only the holder of that key can make. The connector folds every op it reads into a hash over the repo's records, and checks that each record body encodes to the content hash it is listed under. When the end of the log is reached, the hash must be the one in the commit and the last revision read must be the commit's. Until then nothing of that repo is handed on. An answer with no code, a code that does not fit, a commit for another repo or space, a missing or changed record, or a commit of another revision is not used: nothing is delivered from it and the writer's place does not move. A repo is read from its start the first time; the checked hash is then kept, in the cursor too, and later reads carry on from it. The community's member records are read the same way. The room's writer list gives the revision the community's server has seen each writer at. A checked answer that stops short of that revision is out of date and is not used: nothing is delivered from it, the writer's place stays, and it is asked again. |
| A log that starts over | A member's server starts a repo's log over when the account moves hosts or clears its records, and says so in no other way than a log that no longer adds up. A repo whose log does not add up is therefore read whole: its commit, under the same code, then every record it holds. Each record body must encode to its hash, and all of them together must add up to the commit. From a whole read the connector hands on only the difference from what it handed on before: an edit notice for a known message that changed, a delete notice for a known one that is gone, and of the rest only records whose key, which is a time, is later than the writer's place. Nothing older is handed on again. A whole read takes its writer's share of pages in one read of the room and goes on from there in the next, for as long as the repo's commit stays the same, so a large repo takes more reads of the room and is read all the same; a repo that changes meanwhile is read from its start, and `status().resync` counts those fresh starts as `restarts` and gives the reason. At the fifth fresh start of one whole read the connector says so in its log and calls `onFatal` with a sentence naming the writer, once per writer in `resyncMaxMs`; further times are counted in `status().resyncNotices`; it goes on running, and that writer is heard once its repo stands still for the length of one whole read. A whole read that fails starts over after `resyncMs` (five seconds), then twice as long each time, up to `resyncMaxMs` (ten minutes). `status().resync` names each writer being read this way, with the pages read so far, the number of failures and the reason for the last. |
| Fair turns | One read of the room starts at most S = `maxOpsPerTick` / `pageSize` writers, each with an equal share of `maxOpsPerTick`, and whoever was started longest ago goes first. Nothing else decides the order. A writer whose read fails, because its server failed or answered falsely, has a strike; after three in a row it waits out one read of the room, then two, then four at most, and keeps its place in the order while it waits. A read to the end of its log clears the strikes; a read that got part of the way, or a whole read, leaves them. So with W listed writers that have something to read, every one of them is started at least once in every W / S (rounded up) + 4 reads of the room, whatever the others do, as long as reads settle within the read of the room that started them. A server that does not answer breaks that premise once: it holds one of the eight ordinary read slots for a whole read of the room, and is read in the slow lane from then on. With H such servers turning up at the same time, a writer waits up to H / 8 (rounded up) reads more, once. A read still under way is not started again, and writers that keep failing hold half the read slots of a lane at most. The connector keeps nothing about a writer the room no longer lists. A page with more ops than were asked for is not read at all. |
| Sender from the repo | Who sent a record is the account whose repo it was read from. No field inside a record is read for it. |
| Bots by roster | `botRoster` is the door's own list of agent accounts. An account on it is a bot. What an account says of itself (`selfDeclaredBot`) can mark one more account as a bot and never clears one. The agent's own account is always a bot. |
| Approvals bind to content | The door takes two things as an answer to a request it posted: a reaction on the request, and a reply under it. The connector presents either as one only when it is on a post the connector itself made and confirmed since it connected, and only when a checked read of the agent's own repo shows that the post still is what went out. One function, `approvable`, decides, from this: the post went out whole; the checked log of the agent's own repo has shown every piece at the content hash it went out with; that log has shown none of those keys at any other hash, or deleted, in any op since before the post; a read of the agent's repo that began after the answer was read has been checked and used; and the answer's revision, set by its writer's server, is later than the post's key, which is a time. What is not shown counts against the answer. An answer therefore costs one more read of the agent's repo, made in the same read of the room and waited for `readWaitMs` at most, like any writer's; one that takes longer is used by the next read of the room. A reaction that passes is handed on under the request's id, whichever piece of a long request it is on. A reply that passes carries `replyTo`, the request's id; one that does not pass is still delivered, as an ordinary message to the agent with `replyToAgent` and without `replyTo`, so the door matches no request by it. `status().dropped.replies` counts those under a post that is, or was until it changed, a request. A reply under anyone else's message keeps its `replyTo`. What one member wrote is handed on in the order it was written. So when a member's new records hold an answer that cannot be shown yet, all of that member's new records wait together with the member's place unmoved, and are read again by each following read of the room. The wait ends at the fourth read of the room in which that member's records are held back, counted per member from the first such read and started over once the records have gone on; a read in which they are put off for want of room counts as one, and from the fourth on they come first. Each read of the room hands on at least one member whose wait is over, so when several are past their wait and do not fit in one read together, the last of them waits as many more reads as there are such members before it: a close or a crash in that time loses none of them, and they are read again and delivered once. Then they go on in order, and an answer that still cannot be judged is no answer: a reaction is let go of and a reply goes on without its reference. When the request stands unchanged and only the read of the agent's repo is missing, that is logged as such and counted in `status().dropped.unjudged`; an answer on a request that changed is counted in `status().dropped.reactions` or `replies`. A member read whole does not wait. While they wait, a member's records count last against `maxOpsPerTick`, so they take no room from the others. When one person's standing answers to a request say both yes and no, as the door reads them, the no is presented first, so the door settles on it; nothing else changes place. Nothing is held per answer, so there is no shared limit for one member to use up: what waits of a member is that member's own unread log, within the bounds under Limits, and another member's answers are judged all the same. An answer that waited carries the roles its sender holds when it is passed on. An answer is judged and presented as its record stands in what is handed on, never in a state that a later op in it replaced: a reaction taken back before it is handed on is no answer, one changed to another sign is presented once, as that sign, a reply deleted before it is handed on is not delivered, and one changed goes on once, as it then reads, and is judged as that. A member who adds to or changes what waits is judged against a read of the agent's repo begun after that. An answer that its writer's server dates before the post is not counted, is logged with that reason and counted in `status().dropped.early`: a reactor's server whose clock runs behind the door's by more than the time a person takes to react makes that person's answers not count. No post can be answered that was made before the agent's repo was read whole, before more than 5000 of its message keys changed in one read, before the connector was closed, connected again or restarted, or before a look at the room that did not list the agent as a writer; `status().listed` says whether the last look did. The 200 newest posts are kept; an older one cannot be answered. What these checks are worth, and against whom, is under Trust. Apart from this, every message handed on is remembered with its content hash, up to `knownMax` (5000 unless set), so that an edit or a delete of it is told as a notice. |
| Credential renewal | It asks for a fresh room credential every `renewMs`, one minute unless set, on a timer of its own that no slow read delays. A refusal stops it for good: it forgets what it holds, reads no more and calls `onFatal`. A server that does not answer, fails, or says it is busy (status 408, 425, 429, 5xx) is not a refusal: reading waits and starts again when the credential is renewed. A grant is good for one sign-in: every sign-in with the same grant waits for the one request, across a close and a new connect too. A sign-in that fails before anything is sent leaves the grant as it was, and it is sent again freely. A sign-in that may have reached the server and brought no answer leaves the grant possibly spent: it is not sent again for `grantRetryMs` (30 seconds unless set), then once more. If that is refused the connector stops for good and says `the sign-in grant was used and the answer was lost; a new grant is needed`. If that answer is lost too, the grant is not sent a third time and the connector stops, saying so. A caller waits one time limit and the request stays out for four. An answer is used only while its grant is still the one in hand; otherwise the new grant it brings goes to `onGrantRotated` unused. A request that has not settled after five time limits stops the connector for good, with the reason that its grant may be spent. A session refused for its scope has the grant it brought ended at the account's server, or handed to `onGrantRotated` where that cannot be done, and the log says which. |
| Fresh roles | A member record gives its roles to the account it names now: when it is deleted or names someone else, the account it named before loses them. Roles count only while the member records were read to their end within `rolesMaxStaleMs`, twice `renewMs` unless set. Past that nobody holds a role, in events and in `facts()`, until they are read again. |
| Fast cut-off | `close()` drops the session and the credentials and stops reading in the same step. A read, a renewal or a sign-in already under way hands nothing on and keeps nothing. A sign-in that was under way may already have been acted on by the account's server, so it is left to settle, for one request time limit at most: the grant it brings goes to `onGrantRotated` unused, and the stored grant still works at the next start. The transport's keys are forgotten when it has settled, or at once when no sign-in is under way, and nothing else uses them in between. A connector that stops for good lets go the same way. `revoke()` cuts off the same way, leaves the connector unable to connect again, and tells the account's server the grant is over. A connector that is closed or stopped holds no grant, so the caller passes the stored one: `revoke({ grant })`. With no grant in hand and none given, `status().why` says that nothing was ended; it says the same when a sign-in was under way and brought no grant to end. After a sign-in whose answer was lost, a newer grant may be live that the connector never held: `status().why` says the grant could not be confirmed ended. The request that ends the grant in hand is given up at the end of the wait, or at its own time limit if that is shorter, and its socket closed. If the account's server has not confirmed by the end of the wait, `status().why` says so and `onFatal` is called; a confirmation that comes later withdraws that and is logged. It returns after `revokeWaitMs`, three seconds unless set. The transport keeps its keys until a sign-in that was under way has settled, six request time limits at most, so that a grant arriving late is ended too; then they are forgotten. If a grant could not be ended, `status().why` says so and `onFatal` is called with the same words. |
| Limits | Every request has a time limit (`requestTimeoutMs`, 15 seconds) and every answer a size limit (`maxResponseBytes`, 2 MB), both passed to the transport. Lists are read in pages of `pageSize`. A writer's repo is read up to `maxPagesPerWriter` pages and for `writerBudgetMs` (one request time limit unless set) in one read of the room, and the writer list up to `maxWriterPages`; what is left waits for the next read. One read of the room takes in at most `maxOpsPerTick` ops from writers' logs, or one page where that is less than `pageSize`: a page holds `pageSize` ops at most, each writer has a share, and every page counts against the share, one that holds nothing too. A whole read of a repo whose log started over counts against the same share. While a repo's log is being read to its end, what is waiting to be handed on is held in memory, the newest `maxHeldOps` (1000 unless set), within `maxHeldBytes` for one writer (4 MB unless set) and `maxHeldBytesTotal` for all writers together (32 MB unless set), counted roughly as the length of each record; older ones are left out, logged as a count and added to `status().dropped`. One go at a writer's log stops paging once it has brought in `maxHeldBytes`. When all writers together hold too much, the oldest of whoever holds most gives way, so a writer holding less than an even share loses nothing. The same bounds hold what waits while a repo is read whole. Approvals do not depend on what is held: see Approvals bind to content. A restart in the middle of such a read loses nothing: the writer's place has not moved, and the log is read again. Who is heard has a limit too: only an account the room lists as a writer, with a key to vouch for its repo, is read. A member whose records are held by the community's server rather than their own is not heard: the room never lists that member, and the connector reads no copy of a member's records that the member's own repo does not vouch for. A member who has written nothing in the room is not listed either, until their first record. A listed writer whose account has no `#atproto_kem` key is not asked. Nothing any of these writes reaches the door, so none of them can answer a request: an approver among them cannot approve. `status().unheard` counts them and names fifty at most, each with `not-listed` or `no-key`, from the member records the connector already reads for roles and the writer list; no further request is made for it, and the agent's own account is left out. Those the door lets answer a request come first in that list and are counted apart as `mayAnswer`: `answerers` names them, as accounts and role keys, and without it any member holding a role is taken to be one. While the member records are read to their end, the newest `maxHeldOps` of them are held, within `maxHeldBytes` and `maxHeldBytesTotal`. Where more were waiting, the oldest are left out, and one of those may be the record that took a member out or a role away. So from then on nobody is given a role, `status().unheard.partial` is true, `status().unheard` shows the set as it was last read to its end, which is neither a floor nor a ceiling, and the log says so in one line. The member records are then read whole, which leaves none out; after that roles are given again, the count is exact and `partial` is gone. The first such whole read is due at once, and each later one no sooner than `resyncMaxMs` (ten minutes unless set) after the one before was due, so member records that keep outrunning what is held cost one whole read in that time, and no approval that rests on a role passes in between. A whole read of the member records that takes several reads of the room starts over when those records change meanwhile, so in a very large community whose member records keep changing, roles stay withheld until the changes pause. `status().unheard.stale` is true when the member records could not be read for longer than `rolesMaxStaleMs`: what is shown is the set as it was then. The log says who cannot be read in one line, with counts and no account, when that set changes, and at most once in `unheardLogMs` (five minutes unless set). Without read access to the members space `status().unheard` is absent, and who is unheard is not known. |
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
| `replyTo` | The address of the record `parent` names. Under a post of the agent's own it is present only when that post is shown unchanged, and is then the request's id: see Approvals bind to content |
| `text` | The record's `text`, cut at `maxInboundChars` (16 000). Empty for a message that is only attachments |
| `attachments` | One per entry in `attachments`, up to `maxAttachments` (10): the blob's hash, its name, its size |
| Edit notice | A later version of a record already handed on. A message whose first version was replaced before it could be read is handed on once, as a message, when its body is read |
| Delete notice | A record already handed on is removed |
| Reaction event | A new reaction record, with the reactor's DID as sender, on a post the connector made that a checked read of the agent's repo shows to still have the hash it went out with |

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
- The launcher lets the door listen only once the agent's cell has joined it
  (`agentJoined` in `lib/lab/pi-discord/surfaces.ts`). Until then nothing is read from the room
  and no place moves, so a message sent while the agent was down waits in the room and reaches
  the agent, where a door with no cell would have dropped it with a `turn.no-harness` receipt.
  The order of a start is: the lock, the sign-in, the look-ups of members and admins, the one
  line where the room does not list the agent, the room guards (which refuse or warn), then
  `waiting-for-agent`, the cell, and only then the first read. The guards read through the
  connector's own look-ups and need no listener, so they judge the room before anyone may act.
- A message is delivered once across a close and a new connect of the same connector.
- With a cursor store (`cursor`), it is delivered once across a restart of the process. The
  cursor holds revisions, message addresses, content hashes, the checked hash over each writer's
  records, the list of writers and the time of the last look at it. It holds no text and no secret.
  It carries the number of its shape (`v`); a stored cursor of any other shape is left unread,
  and the connector starts as on a first connect.
- Each refresh of the session yields a new grant. `onGrantRotated` receives it, to be stored
  where secrets are kept.

## For whoever runs it

- `onFatal(why)` is called once when the connector stops for good. After that `connect()` is
  refused: a new connector is made for a new start. It is also called, with the connector still
  running, when a grant could not be ended and when a whole read keeps starting again:
  `status().state` tells the cases apart.
- A `connect()` that fails leaves the state `closed`, or `idle` if it never connected.
- `status()` answers at any time: `state` is `idle`, `live`, `closed`, `stopped` or `revoked`,
  `why` gives the reason for `stopped`, or says that a grant could not be ended after `revoke()`,
  `holding` says whether any token or credential is in memory (false in every state but `live`
  and while connecting), `dropped` counts records that were left out (`byFloor`, `byCap`) and answers that were not
  counted as such (`reactions`, `replies`, `early`, `unjudged`), `listed` says whether the room lists the agent
  as a writer, `resync` lists the
  writers whose repo is being read whole, with how far each is and why it last failed, and
  `unheard` counts and names the accounts in the room that cannot be read, those who may
  answer a request first, and says when roles are withheld until the member records are read whole (`partial`) or the set is old (`stale`): see
  Limits. An approver who appears there cannot approve.
- Whoever runs it stores the newest grant from `onGrantRotated` and gives it to
  `revoke({ grant })` when the connector no longer holds one.
- `log` receives state changes as plain lines, with no token and no message text.

## The HTTP transport

`createColibriHttpTransport` (`lib/door/connectors/colibri-http.ts`) talks to real servers with
Node's own `http`, `https`, `dns` and `crypto`. The checks on a read are in
`lib/door/connectors/colibri-verify.ts`, which uses `@noble/hashes` for BLAKE3.

- **Sign-in.** It trades the grant for a session at the account's own server, with a proof of the
  key the grant is bound to (DPoP, ES256). `loadDpopKey` supplies that key each time it is not
  in memory. `forget()` drops every key and gives up every request under way: such a request
  loads no key, signs nothing and sends nothing after that. A request made later starts anew. A server that does not say how long a session lasts is taken
  to mean five minutes.
- **Where to sign in.** The account's server names who signs its accounts in, by origin. That
  server's own document must carry that origin as its `issuer`, and every endpoint it names
  that is read here (token, revocation, pushed request, authorization) must be at the same
  origin. Otherwise the grant is not sent.
- **Sent or not.** A request that fails before a connection stands throws `ColibriNotSent`. Any
  later failure may have reached the server.
- **Session requests** carry the same kind of proof, bound to the request and the token.
- **Credential requests** are signed with a key made in memory for this run, over the credential
  and the account it is shown to.
- **Reads of a repo's ops and of its latest commit** also carry a key share, new for each request, made against the repo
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
  The transport looks the host's name up itself, at the system's name servers, with a time limit
  and tries of the look-up's own, `LOOKUPS_AT_ONCE` (8) names at a time; a look-up stops when
  its request is given up. `localhost` is this machine and is not asked for. The machine's hosts file is not read: a name that exists only there does not resolve, and an entry there that points a member's host somewhere else has no effect on these look-ups. The address checks are what keeps a request away from addresses it must not reach. Every address the
  name has must be a public one. An IPv4 address is public unless it is in a block of `SPECIAL_V4`, the transport's copy of
  the IANA special-purpose registry: this network, private, shared, loopback, link-local,
  protocol assignments, documentation, AS112, AMT, 6to4 relay, benchmarking, multicast and
  reserved. An IPv6 address is public only if it is global unicast (`2000::/3`) and outside the
  blocks of `SPECIAL_V6`: protocol assignments, documentation and 6to4. A mapped or translated
  IPv4 address is judged as that IPv4 address. The request is sent to the addresses that were
  checked, under the host's own name. The directory at `plcUrl` is set by whoever runs the
  connector and is exempt.
- **No proxy.** The transport is not made in a process where `NODE_USE_ENV_PROXY` is set
  together with `HTTP_PROXY` or `HTTPS_PROXY`: requests would go to the proxy and not to the
  checked address. The error says so.
- **Ending a grant** goes to the revocation endpoint, with the caller's signal.
- **Limits.** Every request ends at its signal or after `timeoutMs` (30 seconds), whichever comes
  first, and its socket is closed. Looking up the host's name and the account's DID document
  count against the same signal and the same time. An answer is counted as it arrives and the socket is closed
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
  repo. It can say anything in the name of its own members. It can hold back what a member
  wrote, and it can show this connector a different history of its own members than it shows
  other readers. It cannot speak for a member on another server.
- **Freshness.** A member's server cannot answer with a state older than the revision the
  community's server lists for that writer: such an answer is not used. The bound is the
  community server's knowledge. A write the member's server never reported to the community's
  server can be held back without the connector noticing.
- **Anything between** the connector and a member's server cannot change, add or leave out a
  record without the read being refused.
- **The community's server** is trusted for who the writers are, and, through its own repo in
  the members space, for who holds which role. The operator runs it.
- **The agent account's own server** is trusted. The operator runs it, and whoever controls the
  agent's account can speak as the agent in any case.
- **Members' servers are not trusted** beyond speaking for their own members, as above.
- **Who is not heard.** A member's words count only when read from that member's own repo, under
  that repo's key. Members whose records are held by the community's server rather than their own
  are not heard, and neither are their approvals. The community's member records, which the
  community's server is already trusted for, say who the members are; the writer list says who
  can be read. `status().unheard` is the difference, and the operator reads it there and in the
  log. It is as true as those two lists: a member the community's server leaves out of its member
  records is not counted. While `partial` is true it is the set as last read to its end, and
  nobody is given a role.
- **What an approval shows.** A reaction carries no content hash, and neither does a reply. That
  the approver saw exactly this text is therefore shown only relative to the agent's own server
  being honest about the agent's repo. The checks under Approvals bind to content are defence in
  depth against accidents and against a second client of the agent's account. They are no
  guarantee against an agent server that answers falsely. That an answer was made after the
  request rests on the word of the answering member's server, which speaks for that member. A change to a request made after the
  last read of the agent's repo began is seen at the next answer, which is judged against a
  newer read.

## Starting an agent

The lab launcher (`lib/lab/pi-discord/`, see the [runbook](pi-discord.md)) starts one agent in
one Colibri channel from a config with a `colibri` block in place of the `discord` block. The
cell, the seal checks, the model route, the budget and the receipts are the ones a Discord agent
gets. The dashboard's services keep a Colibri record only where `SWARM_MAP_COLIBRI=1`; without
it they refuse a `colibri` block (see [A door agent on Colibri](dashboard-slice.md#a-door-agent-on-colibri)).

### From the dashboard

With `SWARM_MAP_COLIBRI=1` where Swarm Map runs, the whole of this is done from the Harnesses
page, with no command line:

1. **Add door agent**, choose **Colibri**, and name it. Its page opens.
2. Fill in three things and **Save**: the bot account, the channel, and who can approve (the
   admins). What is saved is the bot's account id (a DID), the channel's space reference
   (`at:space/…`) and the admins' account ids. A handle and a link to the channel can be typed
   in their place: see [Handles](#handles) and [Channel links](#channel-links).
3. Under **More**, **Model and budget**: the model, and the path of the model key file.
4. **Sign in as the bot**, then **Open the sign-in tab**: the tab is on the bot account's own
   server. Approve there signed in as the bot account, not as yourself. The page waits, then
   says it is signed in, or says in one card why not.
5. **Start**. While it runs the page says who it hears and how many of them it cannot hear yet.
   A refused start is one card with what to do next.
6. **Stop**, then under **More**, **Sign the bot out** and **Remove**. An agent whose bot is
   still signed in is not removed.

The page and what it sends are in
[The page of an agent on Colibri](dashboard-slice.md#the-page-of-an-agent-on-colibri).

#### Handles

The bot account and each person who can approve can be typed as a handle, such as
`name.example.com`, with or without an `@` in front. The page then offers **Look up**. The
look-up is made by the Swarm Map server, never by the browser, and puts the account id in the
field with the handle beside it as a label. The record holds the account id only.

A look-up (`lib/door/connectors/colibri-handle.ts`) contacts these, and nothing else:

| What | Where | Why |
|---|---|---|
| The handle's own host | `https://<handle>/.well-known/atproto-did` | Which account the handle names |
| The system's name servers | the text records of `_atproto.<handle>` | The same, the other way AT Protocol allows |
| The DID directory, for a `did:plc` account | `<plcUrl>/<account id>`, with the `plcUrl` of the agent's record, `https://plc.directory` where none is set | The account's own document |
| The account's own host, for a `did:web` account with no port | `https://<host>/.well-known/did.json` | The account's own document |

It is checked both ways. The handle's host and the name system are both asked; one answer is
enough, and two that name different accounts are refused. Then the account's document must be
that account's and must list `at://<handle>` under `alsoKnownAs`. A handle that points at an
account which does not name it back is refused. No app's index of accounts is asked.

What is typed is held to the AT Protocol handle grammar before anything is asked
(`colibriHandle`, `lib/lab/pi-discord/colibri-typed.ts`): plain letters, digits and hyphens, two
or more labels, a last label that begins with a letter and is not one of the names kept for
private use (`.local`, `.internal`, `.localhost`, `.test`, `.example`, `.invalid`, `.onion`,
`.arpa`, `.alt`). So a look-up is aimed at a host name on port 443 at one fixed path, and never
at an address written as numbers, a port, a path or a user. Every request goes through the
transport's guarded sender (see The HTTP transport): https only, every address of the host a
public one, no redirect followed, and an answer cut at 1000 bytes from the handle's host and
8000 for a document. Each place is asked once, on port 443 only: a `did:web` account that names
a port is not read. Each request, and the question to the name servers, has four seconds. The
handle's host and the name servers are asked at the same time and the document after, so a whole
look-up ends within about eight seconds. Only the directory, which is set by whoever runs Swarm
Map, is not held to the public-address rule. No look-up is made, and nothing is sent, in a
process where `NODE_USE_ENV_PROXY` is set together with `HTTP_PROXY`, `HTTPS_PROXY`,
`http_proxy` or `https_proxy`: requests would then go to the proxy and not to the addresses that
were checked. The page is told so in one sentence.

`POST /api/harnesses/:id/door/lookup` with `{ "handle": "…" }` answers `{ "account", "handle" }`,
or one sentence under `error`: nothing else that a host, a name server or the directory sent is
in an answer. It is behind the switch, the session, the page's header and its own-origin check,
as signing in is. One signed-in person, counted by the account's id and not by its name (the
shared operator token counts as one), may look up six handles in a row, and one more every ten
seconds after that; past it the route answers 429. An account id typed directly is saved as it
is and makes no request.

#### Channel links

The channel can be pasted as a link to it on Colibri's web app, at either host the app is served
from: `colibri.social` or `spaces.colibri.social`. Colibri's address for a channel is
`https://<host>/app/c/<community account>/<space type>/<key>`, and for one message in
it the same with `/m/<message key>` after. Those three parts are the three parts of the space
reference, so the page reads `at:space/<community account>/<space type>/<key>` out of the link
as it is pasted (`channelFromLink`, `lib/lab/pi-discord/colibri-typed.ts`), shows the reference
in the field, and saves the reference. Nothing is looked up.

Only this is read as a link: `https`, the host `colibri.social` or `spaces.colibri.social`, no
port, user, query or fragment, a community that is an account id, a space type that is a kind of
channel, and the path of a channel or of one message in it. Any other link is refused in one
sentence, and the reference can always be typed as it is.

```sh
node lib/lab/pi-discord/cli.ts consent --config <file>     once: the sign-in grant (see The sign-in grant)
node lib/lab/pi-discord/cli.ts dry-run --config <file>
node lib/lab/pi-discord/cli.ts start   --config <file>
node lib/lab/pi-discord/cli.ts status  --config <file>
node lib/lab/pi-discord/cli.ts stop    --config <file>
```

Three files are named by variables, each a full path outside the repo, readable by this user
only: `SMLAB_COLIBRI_GRANT_FILE` and `SMLAB_COLIBRI_DPOP_FILE` (written by `consent`), and
`SMLAB_MODEL_KEY_FILE` as for Discord. There is no bot token.

**`dry-run`** checks the config, those files and the cell, as for Discord. It signs in nowhere
and does not read the room.

**`start`** does this, in order:

1. **Before anything is made.** The grant file and the key file are in place, and the grant was
   issued to the client this config makes. The client's name follows from the room and from what
   is asked for in it, so a grant given for another room, or for more in the room than `read`,
   `create` and `delete`, is under another name and a server refuses it. Such a grant is not
   used: the line says to run `consent --replace`. A sign-in the server refuses, and a session
   that leaves out any of the three actions, fail the start with the same pointer.
2. **The cell** is started and looked at from outside, as for Discord.
3. **The grant's lock is taken** (see The grant store). A second process on the same grant is
   refused with a line that names the first one's pid.
4. **The connector signs in** and reads the room's writer list and the community's member
   records. Nobody listens yet, so nothing said in the room has reached the agent.
5. **Where the room does not list the agent as a writer, one line is posted as the agent**, as
   under The first start, and the room is read again.
6. **The room is judged**, as under What a start refuses.
7. **The door listens**, the cell joins, and the agent is live.

The connector is given the HTTP transport, the cursor store, `botRoster`, `mentionNames`,
`plcUrl`, and as `answerers` the admins of the policy: `colibriAnswerersOf(policy)`, always.
Each new grant is told to the door's sanitizer first and then written to the grant file in one
step. No line the launcher writes carries a grant.

### The first start

A room lists an account as a writer once the account has posted there, and no request an unlisted
agent posts can be answered (see Approvals bind to content). Nothing posts as the agent but its
own door, so a start does it: where the first read of the room shows the agent is not listed, the
start posts one line as the agent and reads the room again, up to five times, half a second
apart.

- **The line** is the agent's name and two fixed words: `<persona.name> is here.` A name with an
  `@` in it is passed over for `agentId`, so the line mentions nobody. Nothing in it comes from
  the model or from the cell, which has not joined yet. Because the name is posted, the config of
  an agent on Colibri takes a plain one: letters of any script with their marks, digits, spaces,
  `-`, an apostrophe, and a full stop that no letter or digit follows (`Dr. Bot`, and not
  `pi.example`). A mark sits on a letter, three in a row at most, and none that encloses it. It is kept and posted in its composed form (NFC),
  and that form is 40 characters at most.
- **It is sent as any message is**, through the connector's own send: the one room, the scope,
  the limits on sending, and the look for the post in the room afterwards all hold for it. It
  does not pass the door, so the start writes its receipt: rule `start.announce`, with the room
  and the length and none of the text.
- **Once in a start, and only where the room does not list the agent.** A room that lists the
  agent gets nothing, so a second start posts nothing. `status` says when a start posted it.
- **`colibri.announce: false` turns it off.** Then a first start posts nothing. Where a tool
  class asks, that start is refused, and since nothing else can post as the agent, the way on is
  one start with `announce` on.

### What a start refuses

A tool class in `ask` mode waits for an admin's yes, given as a reaction or a reply in the room.
A yes that cannot be heard never comes, and the agent would ask and wait for nothing. So where
any class asks, a start is refused, with one line, when:

| What the connector found | Why it is refused | What to do |
|---|---|---|
| The room still does not list the agent's account as a writer (`status().listed` is false) | No request the agent posts there can be answered. The line says what the start did: the post failed, the room did not come to list the agent, or `announce` is off | Check that the agent's account may write in the room. With `announce` off, set it on for one start |
| No admin can be heard (`status().unheard.mayAnswer` covers every admin) | Nobody could say yes. An admin named in the config counts as unheard while the room does not list the account, whether or not the community has a member record for it, and while the account has no key to vouch for its repo. Before the room is judged the connector looks up the key of each admin the room lists, eight at a time and for 30 seconds in all, once in a start and again only when the admins the room lists have changed; no record of theirs is read for it. An admin whose look-up fails or brings no answer in that time (a server that does not answer, an account that does not resolve) counts as unheard too, as `unreachable`: the line says how many, and that it may pass | An admin posts once in the channel, which lists the account. If one has, that admin's account is on a server the agent cannot read. Where the line says an account could not be looked up, start again |
| The member records were not read to their end in 30 seconds | It cannot be told whether any admin would be heard | Start again. If it says the same, the grant cannot read the members space |

A refused start stops cleanly: the connector is closed, the cell is removed, the lock is let go
of and the grant is kept. The command ends with a non-zero status.

Where no class asks, the same findings are warnings and the agent is started. Some admins
unheard, roles withheld (`partial`) and member records out of date (`stale`) are warnings in
either case. A warning gives counts and names no account.

The room is judged once, at the start. What changes later is in the log and in `status`.

### A word for each refusal

Every refusal of a Colibri start, and every warning, has one word beside its sentence. The
sentence is for a person and may be reworded; the word stays. A program reads the word and
never the sentence.

- **Where it is.** The line the command prints ends with `code=<word>`: the `start:` line of a
  refusal, each `WARNING` line, and the `FAIL` line of a dry run that finds the stored grant
  unfit. It is also in `surface-status.json`: `refused` holds the one word of a refusal, `warned`
  the words of the warnings. A start forgets the file the start before left before anything that
  can refuse, and a refused start writes its own, so the words are this start's. The file
  is left untouched, neither removed nor written, in these cases:
  - the config does not parse, so no surface is known;
  - the state folder fails the checks a state folder must pass (a relative path, inside the
    repo), or is a link to a folder;
  - the state folder does not exist yet: a start refused before it is made makes none for the
    file;
  - a door is already running in that state folder: the file is that door's.
- **Refusals** (`START_REFUSALS` in `lib/lab/pi-discord/colibri.ts`):

| Word | What it says |
|---|---|
| `no-grant` | The grant file or the key file is not there: nobody has signed in as the agent |
| `secret-files` | One of the two files, or their folder, is not a fit place for a secret |
| `key-unreadable` | The key file does not read as a key |
| `old-client` | The stored grant was issued under another name than this config makes: another room, or another scope than is asked for now |
| `locked` | Another process holds the grant, or the lock beside it cannot be read |
| `sign-in-refused` | The account's server refused the sign-in |
| `scope` | The session is not one the agent can run on: more, less, or unbound |
| `sign-in-failed` | The sign-in or the first read failed some other way, as a server that does not answer |
| `stopped-early` | The connector stopped, or the start was stopped, before the room was judged |
| `no-first-line` | A tool waits for an admin, the room does not list the agent, and the start posted nothing for that: `colibri.announce` is false |
| `not-listed` | A tool waits for an admin, and the room does not list the agent though the start tried: its one line was refused, or was posted and the room still does not list it |
| `no-approver-heard` | A tool waits for an admin, and no admin can be heard |
| `members-unread` | A tool waits for an admin, and the member records were not read to their end |
| `failed` | Anything else that ended the start once the surface was being made |

- **Warnings** (`START_WARNINGS`): `warn-no-first-line`, `warn-not-listed`,
  `warn-no-approver-heard` and `warn-members-unread` are the last four refusals where no tool
  waits for an admin;
  `warn-approvers-unheard` (some admins), `warn-roles-withheld` (`partial`) and
  `warn-members-stale` (`stale`) never refuse.
- **A word the reader does not know** is not handed on: `readSurfaceStatus` gives `failed` for
  such a refusal and leaves such a warning out.

### What `status` shows

While it runs, the door process writes what the connector knows to `surface-status.json` in the
run's state folder, beside the file and moved into place. A change of state or of its reason is
written at once, and so is a change in whether the room lists the agent; any other change no
sooner than 30 seconds after the write before. `status`
prints it under the door and cell lines:

- the connector's state and, where it stopped, why, with the time it was written;
- whether the room lists the agent as a writer, and whether this start posted its one line;
- how many members cannot be heard, by reason (not listed, no key, could not be looked up), and
  how many of them may answer a request; whether
  roles are withheld or the member records are out of date;
- how many records were left out and how many answers were not counted (`status().dropped`);
- how many writers' repos are being read whole;
- how many of the agent's posts and reactions the room did not take, when any; the log has a
  line for each, with the reason;
- that the newest grant could not be written to its file, when that is so;
- `waiting-for-agent`, from the moment the room has been judged until the agent's cell has
  joined the door: nothing the room says is read meanwhile. The log says so at both ends. A cell
  that does not join within the launcher's own limit fails the start, the surface is closed and
  the lock released;
- that the start was refused or what it warned of, as words (see A word for each refusal).

It holds counts and reasons and no account, as the rest of what `status` prints holds none.

### `stop`

`stop`, Ctrl-C, and a stop for good by the connector all close the connector, remove the cell and
let go of the grant's lock. The grant stays in its file, and the next start signs in with it.
`revoke` ends it.

Ctrl-C or a termination signal while the start is still under way does the same, and the command
ends with a non-zero status. A sign-in spends the stored grant, so a stop that comes in the
middle of one waits for its answer, up to 15 seconds, and the grant it brings is in the file
before the lock is let go of. A stop that is asked for again while that wait goes on waits for
the same stop, so the command does not end before it. A signal that comes before the start has
anything to take down ends the command with a non-zero status as well.

### What is not shown

- **A hosted Colibri server.** The connector, `consent` and the launcher's start are run against
  the in-memory fake and against the reference AT Protocol servers on one machine. Neither has
  been run against a Colibri community on servers someone else hosts.
- **A start with the cell.** The tests of a Colibri start put an echo in the cell's place. The
  cell itself is the one the Discord suites start; no suite starts it for a Colibri config.

## The launcher config

`lib/lab/pi-discord/config.colibri.example.json` is a config that reads as it stands. Every
account and host in it is made up. A config names one surface: `discord` or `colibri`, never
both. Everything outside the block (`agentId`, `harness`, `persona`, `memory`, `budget`,
`tools`, `model`) means what it means for Discord.

| Setting | What it is |
|---|---|
| `space` | The one channel, as its space reference: `at:space/<community account>/<type>/<key>`, where the type is a kind of channel (`social.colibri.beta.channel.text`). The members space is refused. An agent has one room. There is no list of channels. |
| `did` | The agent's own account. |
| `adminDids` | The accounts that are admins of this agent. At least one. They are heard, and only they answer a request to run a tool. The agent's own account cannot be one. |
| `allowedDids` | Accounts that are heard, besides the admins. Default none. |
| `allowedRoleKeys` | Holders of these roles are heard, by role key. A role never makes anyone an admin. Default none. |
| `approverRoleKeys` | Holders of these roles may answer a request to run a tool, as an admin may, by role key. Read from the member records as last read to their end; while those are not known, nobody answers by role. Default none. |
| `botRoster` | The accounts known to be agents. With `bots: mentions` these are the only bots heard. An admin cannot be on it. Default none. |
| `mentionNames` | The names a client writes when it mentions the agent, with no `@` in front. Up to 10. Default none. |
| `plcUrl` | Where `did:plc` documents are read: an https URL. Left out, the HTTP transport's default, `https://plc.directory`. |
| `anyoneInChannel` | Hear anyone who can post in the channel. Default false. Such an agent gets no shell or file tools. |
| `mentionRequired` | Only answer when the agent is mentioned. Default true. |
| `bots` | `none` ignores other bots; `mentions` hears the bots on `botRoster`, and no other, when they write the agent's mention. `mentions` with an empty roster is refused. Default `none`. |
| `botLoopLimit` | How many bot messages in a row are answered before a person has to speak. 0 to 20, default 4. |
| `announce` | At a start that finds the room does not list the agent as a writer, post one fixed line as the agent, which lists it (see The first start). Default `true`. |

An account is a DID: `did:plc:` and 24 lower-case letters and digits, or `did:web:` and a
lower-case host. A list names each account once. The file holds no token, grant or key: those are kept as under The sign-in grant. `lib/lab/pi-discord/__tests__/colibri-config.test.ts` covers what
is read and refused, the policy, the answerers, and what a start asks of this machine before it does anything.

The policy record has one surface, `colibri`, shaped as the Discord one is. Its room is the
space. Its users are the admins, the allowed accounts and the allowed role keys. Its admins are
the `adminDids`, each as a user, and `approverRoles` is `approverRoleKeys` (empty when left out):
`decide()` takes an answer to a request from an admin named as a user, or from a holder of one of
those roles by the member records as last read to their end. While roles are not known (`partial`,
`stale`) nobody answers by role. `colibriAnswerersOf(policy)` (`lib/lab/pi-discord/config.ts`)
gives those accounts, then those roles, in the shape of the connector's `answerers` option. Direct messages and invites are closed.

## The sign-in grant

An agent signs in with a grant that a person gives it once, in a browser, signed in as the
agent's own account. Two commands of the launcher get and end it, and a start reads it from the
stores below.

```sh
node lib/lab/pi-discord/cli.ts consent --config <file> [--paste] [--replace] [--json-lines]
node lib/lab/pi-discord/cli.ts revoke  --config <file> [--local] [--json-lines]
```

The grant and the key it is bound to are kept in two files, each named by a variable, as the
Discord token is (see the [runbook](pi-discord.md)): a full path, outside the repo, readable by
this user only (mode 600), one line each. Neither is ever in the config. The folder that holds
them is this user's own and writable by nobody else (`chmod 700`): the grant file is replaced
there at every sign-in, and in a folder others can write to, someone else could put a file or a
link where the next write lands. The commands and the store refuse such a folder and say so.

| Variable | What its file holds |
|---|---|
| `SMLAB_COLIBRI_GRANT_FILE` | The grant. It is replaced at every sign-in. |
| `SMLAB_COLIBRI_DPOP_FILE` | The private key the grant is bound to, a P-256 JWK, with the name of the client the grant was issued to as its `client_id` member. Written by `consent`, and not again. |

**`consent`** (`lib/door/connectors/colibri-consent.ts`):

- **What it asks for.** The config's one room: to read it, and to make and remove messages and
  reactions there. Each action is written once, as `action=read&action=create&action=delete`; a
  scope that names no action carries all four, `update` among them, and the connector never
  changes a record. And read access to the member records of the community's members space,
  for roles, named as `collection=social.colibri.beta.member`. Nothing wider,
  and no right to manage a room. It is the scope under Room-scoped session in The rules it keeps.
- **Who asks.** A loopback public client, named by the scope:
  `http://localhost?redirect_uri=...&scope=...`. Whoever signs in with the grant later builds
  the same name from the same config. `consent` writes the name into the key file, and a grant is
  ended under the name it was issued to. A key file that names none holds a grant for the room
  with no action named: a start refuses it, and `consent --replace` ends it under that name and
  gets a new one.
- **Where.** The sign-in server is found from the agent account's own DID document, as under
  Where to sign in. Its pushed-request and authorization endpoints are held to the same rule as
  its token endpoint: at the server's own origin, or nothing is asked. A server with no
  revocation endpoint is asked for no grant. Every request goes through the HTTP transport's
  sender, so Where a request may go and No proxy hold here too.
- **How.** It makes the key, pushes the request with PKCE and a key proof, and prints the
  address of the consent page. It opens no browser: the operator opens the address.
- **The answer.** The browser is sent back to a listener on 127.0.0.1, on a port the system
  picks. The listener takes one answer: a GET of that one path that carries this request's
  `state`. It answers it with a page that says the tab can be closed and carries nothing of the
  answer. A request with any other `state` gets an empty 400 and the listener keeps waiting, so
  a web page or another program on this machine cannot end the wait by getting there first.
  The listener is closed when the command ends, however it ends. It waits five minutes. With `--paste`, for a machine with no browser, there is no listener: the
  browser on another machine ends on an address that does not load, and the operator pastes that
  address into the terminal.
- **What is checked.** The answer's `state` must be this request's and its issuer the server
  that was found, or its code is not used. Then the code is traded for the grant, and the grant
  is kept only when it is bound to the key, its `sub` is the config's `did`, and its scope is
  the one that was asked: no more and no less. It passes the connector's own `scopeProblem()`.
  It has one part for the room, which names messages and reactions, both, and the three
  actions, no more. It has one part for the members space, read-only, which names member
  records and no other collection. A scope with less is refused too, with a line that says
  what the agent could not do: post, react, or know who holds which role. A grant that fails
  any of these is ended at the server and nothing is written. The command says which check
  failed, and whether the grant was ended.
- **A crash at the wrong moment.** Between the server issuing the grant and the two files being
  written there is a moment in which a crash leaves a grant that is issued, not stored and not
  ended. Nothing on this machine holds it then. To clear it, remove this app's access in the
  agent account's own settings, and run `consent` again.
- **A grant already stored** is not overwritten. `consent --replace` ends the stored grant at
  the server first, then asks for a new one; when the stored one cannot be ended, nothing is
  changed. Once the stored grant is ended, a `consent --replace` that then fails leaves no
  grant at all: run `consent` again.

**`revoke`** ends the stored grant at the account's server and then removes the grant file. When
the server cannot be reached or does not confirm, it says so and leaves the file. The key file
stays; the next `consent` writes a new key. Ending a grant takes the key it is bound to. When
the key file cannot be read, `revoke` and `consent --replace` say that the server was not asked
and change nothing: the grant is ended from the account's own settings instead, and
`revoke --local` then removes the grant file and the key file from this machine. `--local` asks
the server nothing and says so. It looks before it removes: when both variables name one file, or
one names a folder, it says so and removes nothing. A grant file that does not hold one grant on
one line can be neither used nor ended from here: `start`, `revoke` and `consent --replace` say
so, and point to the account's own settings and then `revoke --local`.

### A word for each failed sign-in

Every way `consent` or `revoke` ends without doing what it was asked has one word beside its
sentence, as a refused start has. The sentence is for a person and may be reworded; the word
stays. A program reads the word and never the sentence.

`consent` (`CONSENT_FAILURES` in `lib/door/connectors/colibri-consent.ts`):

| Word | What it says |
|---|---|
| `secret-files` | One of the two files, or their folder, is not a fit place for a secret |
| `locked` | Another process holds the grant, or the lock beside it cannot be read |
| `already-stored` | A grant is stored, and `--replace` was not given |
| `stored-unusable` | `--replace`: the stored grant, or its key, cannot be read. Nothing was changed |
| `not-ended` | `--replace`: the server did not confirm that the stored grant is ended. Nothing was changed |
| `server-not-found` | The sign-in server of the agent account was not found, or does not say who it is |
| `server-refused` | The server lacks something consent needs, did not take the request or the code, or issued nothing to keep |
| `listener` | The listener on 127.0.0.1 could not be opened |
| `timed-out` | No answer came back within the five minutes |
| `denied` | The person said no at the consent page |
| `answer-mismatch` | The answer's `state` or issuer is not this request's |
| `wrong-account` | Consent was given signed in as another account: the grant's `sub` is not the config's `did` |
| `scope` | The grant came back for more than was asked, or for less |
| `not-stored` | A grant was issued and could not be written to its file |
| `interrupted` | The command was told to stop before an answer came back |
| `failed` | Anything else |

`revoke` (`REVOKE_FAILURES` in `lib/lab/pi-discord/colibri.ts`): `secret-files`, `no-grant`
(no grant file is there), `grant-unreadable` (the file does not hold one grant on one line),
`key-unreadable`, `locked`, `not-confirmed` (the server was not reached or did not confirm; the
file is left), `nothing-stored` (`--local`, and neither file is there) and `failed`.

### For a program: `--json-lines`

With `--json-lines`, `consent` and `revoke` print one JSON object to a line on standard output,
and nothing else there. What either prints without the flag is unchanged.

```
{"event":"url","url":"https://<the account's server>/oauth/authorize?client_id=...&request_uri=..."}
{"event":"stored"}
```

- **`consent`** prints `url` once the consent page can be opened, then `stored`, or `failed`
  with its word: `{"event":"failed","code":"wrong-account"}`. It ends with code 0 only when the
  grant was stored. It takes no `--paste`.
- **`revoke`** prints `revoked`, or `cleared` with `--local`, or `failed` with its word.
- **What the address holds.** The consent page of the account's own server, with the client's
  name (`client_id`, which spells out the room and what is asked for in it) and the server's
  reference to the pushed request (`request_uri`). The code challenge, the `state` and the
  redirect address went to the server in the pushed request and are not in it.
- **Nothing secret.** No event holds a code, a `state`, a verifier, a grant, a key or a
  sentence. The sentence of a failure goes to standard error, as it does without the flag, and
  carries no secret there either.
- **Told to stop.** On SIGINT or SIGTERM while nothing has been issued, `consent` closes its
  listener, lets go of the lock, leaves no temp file, prints `failed` with `interrupted` and
  ends with code 1. The same happens when its standard input is a pipe and that pipe closes, so
  a program that runs it and then dies takes it along. Once an answer is in hand it is seen
  through: the grant is stored or ended, and the last event says which.

Swarm Map's dashboard runs the two commands this way
(see [Signing in as the bot](dashboard-slice.md#signing-in-as-the-bot)).

**The grant store** (`openGrantStore` in `lib/lab/pi-discord/colibri.ts`) is what a run reads
the grant from and hands each new one to. The path names the file plainly: one with `.`, `..`
or a doubled `/` in it is refused, so the folder that is looked at is the folder the write lands
in, and a folder that is a link is refused.

- **One step.** A new grant is written to a temp file beside the grant file, synced, and moved
  into place. A crash leaves the old grant or the new one whole. A temp file left by a crash is
  removed at the next open.
- **One process.** A grant is good for one sign-in, so one process holds the store at a time. A
  lock file beside the grant (`<grant file>.lock`) holds the holder's pid. It is made in one
  step with the pid already in it. A second process is refused with a line that names that pid.
  A lock whose process is gone is cleared by one process at a time, after a second look. A lock
  that is empty or names no process is taken to be held: the line says which file to remove by
  hand once no agent is running. A temp file that a crash left of a lock being made is removed
  when the lock is next taken, where it names a process that is gone. The store looks at its lock again each time the grant is read
  to be used, and hands out no grant once the lock is another process's. `consent` and `revoke`
  take the same lock.
- **What the lock does not do.** It narrows the chance of two processes on one grant and does
  not end it. A lock removed by hand while its holder runs, or two machines sharing the folder,
  can each let a second process in. A pid given to a new process after the holder died does the
  opposite: the lock reads as held, and a start is refused until the file is removed by hand. Two
  processes that sign in with the same grant do not both succeed: the server takes the grant
  from one and refuses the other, which stops. Where the server then ends the grant for both,
  a new grant is needed: `consent` is run again.
- **Never in a log.** The store's `hold` option is told of each grant before it is used. The
  door's sanitizer has a `hold()` for it (`lib/door/sanitizer.ts`), which redacts a grant that
  arrived a moment ago like the secrets it started with. A start passes it in, and takes every
  grant it has held out of each line it writes.
- **A grant that cannot be written.** When the file cannot be replaced, the run goes on with the
  grant in memory, says so in its log and in `status`, and tries again at the next sign-in. Once
  such a run stops, the file holds a grant that is spent, and `consent --replace` is needed.
- **A sign-in under way at a stop.** Every grant a sign-in brings is written the moment the
  answer is in hand. A stop waits for a sign-in that is under way, up to 15 seconds, and lets go
  of the lock after. A grant that arrives later still is written to the file all the same.

**The cursor store** (`createCursorStore`, same file) keeps the connector's cursor as
`colibri-cursor.json` in the run's state folder, written beside the file and moved into place.
A file that is missing or does not read as a cursor is no cursor: the connector starts as on a
first connect, and one log line says so. See Delivered once.

## Tests

`lib/door/__tests__/colibri-connector.test.ts` runs the connector against an in-memory fake
(`lib/door/testing/fake-colibri.ts`) that opens no socket. Each rule above has its own tests,
named by the rule; the ones about members that cannot be read are marked `[unheard]`. `lib/door/__tests__/colibri-connector-faults.test.ts` covers servers that
fail or never answer, restarts, a post and a read at once, a close or revoke part-way through
something, long lists, logs that start over, writers whose logs never end, and answers that
are out of date. The tests connect first and listen after, as the door does. `lib/door/__tests__/colibri-conformance.test.ts` acts out the conformance
scenarios that are about a message in a room, and asks `decide()` about the events the
connector made.

```sh
npx vitest run lib/door/__tests__/colibri-connector.test.ts lib/door/__tests__/colibri-connector-faults.test.ts lib/door/__tests__/colibri-conformance.test.ts
```

`lib/door/__tests__/colibri-verify.test.ts` holds the record and set hashes to vectors made with
the reference packages, and the secret and the code to keys made for the run. With
`COLIBRI_REFERENCE_PACKAGES` naming a folder that holds the reference packages, it checks the
secret and the code against them both ways.
`lib/door/__tests__/colibri-http.test.ts` covers the HTTP transport: which
addresses it sends to, sign-in and its discovery, ending a grant, account look-up, checked
reads, socket limits, and that no secret reaches an error. Its servers are ones it starts on
127.0.0.1.

`lib/door/__tests__/colibri-handle.test.ts` covers a handle's look-up: both ways of finding the
account, the account naming the handle back, every inside address refused before anything is
sent, no redirect followed, the limits on size and time, and that nothing a host sent comes
back. Its servers and its name server are ones it starts on 127.0.0.1.
`lib/lab/pi-discord/__tests__/colibri-typed.test.ts` covers the handle grammar and the reading
of a channel link, with addresses built the way Colibri's web client builds them.

`lib/door/__tests__/colibri-consent.test.ts` covers `consent` against a sign-in server it
starts on 127.0.0.1 (`lib/door/testing/fake-consent-server.ts`): what is asked for, each check
on the answer, the listener, the pasted address, and that a refused grant is ended.
`lib/lab/pi-discord/__tests__/colibri-grant.test.ts` covers the two commands, the grant store
through a crash and a held lock, how every temp file is opened, the folder's owner and a folder
behind a link, the second look before a stale lock is cleared, the client's name in the key
file, and the cursor store.
`lib/lab/pi-discord/__tests__/colibri-grant-events.test.ts` covers the word each failed
`consent` and `revoke` carries, and `--json-lines`: the events, that none holds a secret, a
signal and a closed input while it waits, and its own time limit. The runs that reach the
consent page are a child started by `lib/door/testing/grant-child.ts`, which allows the fake
server on 127.0.0.1; the command line itself never does, and is run as far as the refusals that
need no server.
`lib/lab/pi-discord/__tests__/colibri-start.test.ts` covers a start as far as it goes without
Docker: the launcher's surface for a Colibri config, on the fake, behind a real door with an
echo in the cell's place. A message reaches the agent and the reply is posted; the one line of a first start, and each case
where none is posted; each refusal and each warning, and the word each carries; the answerers; a new grant written and redacted; a second process refused; a stop
that lets go of the lock and keeps the grant; and the status file.

`lib/door/__tests__/colibri-http.stack.test.ts` runs the connector and the HTTP transport
against a real AT Protocol stack on this machine: a room-pinned sign-in, a person's message
with its facts, a message with a file attached, a confirmed post, edits, deletes, reactions,
paging, a member whose records and log are cleared, a refused write outside the room, removal from the room, an ended grant, refused wide
and managing sessions, a members space asked for with no collection named and refused when the
server writes out every collection of its type, roles read from a members space that also holds
role and label records, and reads of one member through a stand-in that changes answers. It is
outside the default suite and runs only when `COLIBRI_STACK_NET` names the file the local stack
wrote. With `COLIBRI_STACK_LEXICONS` naming the `lexicons` folder of Colibri's lexicon package,
the space types and records it publishes are Colibri's own; without it, stand-ins, whose members
space type declares the same three collections as Colibri's. `lib/door/testing/colibri-stack.ts`
holds its set-up, which obtains a grant with no browser for throwaway accounts.

`lib/door/__tests__/colibri-consent.stack.test.ts` runs the same way against the same stack:
`consent` with a pasted address and with its listener, a sign-in and a read of the room with the
stored grant and key, the launcher's start on that grant (an account that has never posted starts, with its one line
in the room; the next start posts nothing more, hears a person, posts the reply as a record in
the room, and keeps the status file in step), and `revoke`, after which the grant signs in no more. The person's yes at
the consent page is given over HTTP by the same set-up. The server answers with the scope that
was asked.

```sh
COLIBRI_STACK_NET=/path/to/net.json COLIBRI_STACK_LEXICON_PASSWORD=... npm run colibri:stack
```
