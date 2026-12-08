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
- **It reads by polling.** One call asks the room which writers have something new; one more per
  writer fetches it. The interval is `pollMs`, one second unless set.
- **It holds no network code.** Every request goes through the transport it is given. Request
  signing and the keys live there.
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
| Room-scoped session | It signs in with a session whose scope names its one room: one community, one channel key. A session with a wider scope, with no scope, or without a key binding is not used, and `connect()` fails. It may also hold read access to the community's members space, for roles, and nothing else. |
| Confirmed posts | After a write it checks that the room lists this account as a writer and that the record is there with the content hash the server returned. A write that is not confirmed is taken back and the post fails. |
| Listed writers only | It asks only for the repos the room lists as writers. A record in any other repo is never fetched. |
| Sender from the repo | Who sent a record is the account whose repo it was read from. No field inside a record is read for it. |
| Bots by roster | `botRoster` is the door's own list of agent accounts. An account on it is a bot. What an account says of itself (`selfDeclaredBot`) can mark one more account as a bot and never clears one. The agent's own account is always a bot. |
| Approvals bind to content | Every message the connector hands on or posts is remembered with its content hash. A reaction is passed to the door only while its message has never been edited. After any edit, a reaction on that message is not passed on, whichever came first. A reaction on a message the connector has not read is not passed on either. |
| Credential renewal | It asks for a fresh room credential every `renewMs`, one minute unless set. A refusal stops it for good: it forgets what it holds, reads no more and calls `onFatal`. A server that does not answer is not a refusal: reading waits and starts again when the credential is renewed. |
| Fast cut-off | `close()` drops the session, the credentials and the transport's keys, and stops reading in the same step. A read already under way hands nothing on. `revoke()` does the same, tells the account's server the grant is over, and leaves the connector unable to connect again. |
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
| `sender.roles` | The community's member record for that DID: role keys, as written by the community account in its members space. Only that account's repo is read. With no access to the members space, nobody holds a role |
| `room.id` | The channel's space reference |
| `room.kind`, `isDm` | Always `channel` and `false` |
| `messageId` | The record's address: `<space>/<did>/social.colibri.beta.message/<rkey>` |
| `mention` | A facet with a `social.colibri.beta.richtext.facet#mention` feature naming the agent's DID |
| `inlineMention` | That facet covers a real stretch of the text |
| `replyToAgent` | The record's `parent.did` is the agent's DID |
| `replyTo` | The address of the record `parent` names |
| `text` | The record's `text` |
| `attachments` | One per entry in `attachments`: the blob's hash, its name, its size |
| Edit notice | A later version of a record already handed on |
| Delete notice | A record already handed on is removed |
| Reaction event | A new reaction record, with the reactor's DID as sender, on a message that still has the hash the door knows |

The text of a message is never searched for names. Only a facet makes a mention.

## Posting

- `send()` writes one message record per piece of text, at most `maxMessageChars` each.
- A reply sits under the message it answers: the first piece carries `parent`.
- `@<did>` in the text becomes a mention facet when that DID is a listed writer of the room.
  Nobody else can be mentioned.
- `react()` writes or removes the agent's own reaction record.
- The agent's own posts are not handed back to the door as messages heard.

## Delivered once

- What is in the room before the first connect is history and is not delivered.
- A message is delivered once across a close and a new connect of the same connector.
- With a cursor store (`cursor`), it is delivered once across a restart of the process. The
  cursor holds revisions, message addresses and content hashes. It holds no text and no secret.
- Each refresh of the session yields a new grant. `onGrantRotated` receives it, to be stored
  where secrets are kept.

## Trust

The connector reads each member's server directly, with a credential from the community's
server. It trusts each member's server for what is in that member's repo, and the community's
server for who the writers are and who holds which role. No index or app view sits between.

## Tests

`lib/door/__tests__/colibri-connector.test.ts` runs the connector against an in-memory fake
(`lib/door/testing/fake-colibri.ts`) that opens no socket. Each rule above has its own tests,
named by the rule. `lib/door/__tests__/colibri-conformance.test.ts` acts out the conformance
scenarios that are about a message in a room, and asks `decide()` about the events the
connector made.

```sh
npx vitest run lib/door/__tests__/colibri-connector.test.ts lib/door/__tests__/colibri-conformance.test.ts
```
