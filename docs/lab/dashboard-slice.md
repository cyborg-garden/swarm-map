# The first door agent in the dashboard

This is the plan for the smallest slice that makes one door agent a normal row in Swarm Map, and
how to try what was built from it. It builds on the
[Pi in Discord launcher](pi-discord.md). Read that first if "door", "cell" or "dry run" are new.

Every id on this page is a placeholder.

## In short

- **A door agent is a fleet row.** It carries `runtime: "pi"`, `runtime: "letta-code"` or
  `runtime: "opencode"`, shows a runtime badge that names the harness, and its status comes from the door: running or stopped,
  and whether the cell was shown sealed.
- **It is made from a small form.** A name, a harness and one line about what it is for. The
  name is checked while it is typed, by the rule the server uses. The new agent's page opens on
  its Rules tab.
- **Swarm Map owns the rules.** One typed record per agent, in Swarm Map's data folder. The door's
  config and its start script are written from that record on every save. Nobody edits them by hand.
- **Start is checked first.** Start runs the launcher's dry run and refuses unless it ends
  "ready to start".
- **Secrets stay in two files.** The record holds the two paths. Swarm Map checks where each file is
  and who can read it, and never opens one. Only the launcher does, in its own process.
- **Hermes agents are untouched.** Hermes code never sees a door agent, and a Hermes-only route
  refuses a door agent's id.

## The shape

```
  rules record  --render-->  config.json + start.sh  --launcher-->  door + sealed cell
  (Swarm Map)                (generated, same folder)               (state/ in the same folder)
```

Everything for one agent lives in `<data dir>/door-agents/<id>/`:

| File | Holds | Written by |
|---|---|---|
| `record.json` | The rules record: the rules, the two secret file paths, a version | Swarm Map, on Save |
| `config.json` | The launcher's config | Rendered from the record |
| `start.sh` | The command a supervisor runs. Paths only | Rendered from the record |
| `dry-run.json` | The last dry run: when, the result, the rules it checked | Swarm Map |
| `started-by-page.json` | The pid of the door Swarm Map itself started last | Swarm Map |
| `door.log` | What the door printed | The door |
| `state/` | `receipts.jsonl`, `spend.json`, `run.json` | The door |

The fleet's `harnesses.json` also keeps one row for the agent, `{ id, name, runtime }`, where
`runtime` is `pi`, `letta-code` or `opencode`. That row reserves the name. Because Hermes code has
no adapter for any of these tags, every Hermes path already
leaves such a row alone: it is not listed as a Hermes agent, not matched to a container, and not
changed. This slice reuses that guard and adds the door paths beside it.

## What is in

1. **The rules record** (`lib/services/door-record.ts`). It holds the launcher's own config type
   (who is heard, the channels, mention required, named bots, loop limit, budget, persona, model)
   and is checked by the launcher's own parser and policy validator. No second set of rules.
2. **The lifecycle adapter** (`lib/services/door-agents.ts`, interface in `runtime-adapter.ts`):
   create, start, stop, status, logs, receipts, usage, remove. It talks to the launcher through a
   small interface, so tests swap in a stub.
3. **A supervisor command.** `start.sh` sits in the data folder. The page shows a `pm2` command
   that runs it. A door that exits with an error is restarted. A door stopped through Swarm Map
   stays stopped, and so does one killed by a signal, which pm2 does not count as an error.
   Once pm2 has an app for the door, Start and Save on the page go through pm2 (see
   [Under pm2](#under-pm2)).
4. **Usage from the spend ledger.** The month's spend against the budget. Today's cost and the
   invocation count are not kept by the door, so they show "—".
5. **Routes**, all resolved through `lib/harness-ref.ts` and covered by the route sweep:

   | Route | Does |
   |---|---|
   | `POST /api/harnesses/door` | Create a draft door agent from a name, a harness (`runtime`) and a one-line description |
   | `GET /api/harnesses/:id/door` | The record, status, usage and supervisor command |
   | `PUT /api/harnesses/:id/door/rules` | Save the rules and apply them |
   | `GET /api/harnesses/:id/door/receipts` | The decision log, newest first |
   | `GET /api/harnesses` and `GET`, `DELETE`, `start`, `stop`, `logs`, `usage` under `:id` | Now also answer for a door agent |

   An agent on Colibri, an open-source chat app built on AT Protocol, has more, behind a switch:
   see [Signing in as the bot](#signing-in-as-the-bot).

6. **The agent page** for a door agent: Overview, Rules, Receipts, Logs. No other tab is drawn.
   The Overview says which harness is in the cell and the one version of it that is pinned, when
   the cell's seal was last checked (or that it never was), whether the running door is on the
   rules now on record, and who started it: this page, a supervisor, or something else.
   `?tab=rules` in the address opens the page on that tab.
7. **The fleet table and the home page**: a runtime badge, Start and Stop, and no drift or
   database chip, since neither applies to a door agent.

## Which Node the start script names

`start.sh` ends by running the launcher with a Node named by its full path. A supervisor runs
that file again after a crash or a reboot, so the path has to keep working after Node is
upgraded. It is chosen in this order (`lib/services/door-node.ts`):

1. `SWARM_MAP_NODE`, when it is set in Swarm Map's environment: the full path of a Node binary.
2. The stable Homebrew path, when Swarm Map's own Node runs from a versioned Homebrew folder.
   `<prefix>/Cellar/<formula>/<version>/bin/node` is removed by `brew upgrade`.
   `<prefix>/opt/<formula>/bin/node` is the link Homebrew keeps pointed at the installed
   version, so that is written instead, if it is there and is the same major version.
3. Otherwise the Node Swarm Map runs on, as it is.

Before a start, and before a save is applied to a running door, the chosen Node is checked: it
must be there, be executable, and be new enough to run the launcher's TypeScript directly
(22.18 or newer). If not, nothing is run or stopped, and the refusal says which path and why. The
page shows it in the same place as a failed dry run.

`start.sh` is written again on every save and every start, and the Node is chosen again each
time. So an agent whose `start.sh` still names an old path picks up the new one the next time it
is started from Swarm Map, or its rules are saved. A supervisor that restarts a door on its own
runs the file as it was last written.

## A door agent on Colibri

The services can hold, check, render and start a door agent in a Colibri channel (see
[the Colibri connector](colibri.md)) behind a switch. The switch is `SWARM_MAP_COLIBRI` in Swarm
Map's environment. Only `1` is on, and off is the default. This is the services layer
(`lib/services/door-colibri.ts`, `door-record.ts`, `door-agents.ts`) and the routes under
[Signing in as the bot](#signing-in-as-the-bot). The screens are under
[From the dashboard](#from-the-dashboard).

**With the switch off:**

- Nothing about a Discord agent differs, with the switch off or on: the record, the rendered
  config and start script, the dry run's variables, the fleet row and the view are the same bytes.
- A `colibri` block is refused on save as any setting the launcher's config does not have, and
  `create` refuses to make a Colibri agent, in one plain sentence.
- A Colibri record already on disk is kept as it is. It is listed, stopped, with that sentence
  as its note; its status is read, and it can be stopped and removed. What it left is read as
  any door agent's is: usage, logs, receipts, and its notes, on the page and as a download.
- Everything else about it is refused with status 409: a start, a save of rules, `view` and
  `colibriView` (so no sign-in command is given), a sign-in or a sign-out of the bot, and a save
  or a wipe of notes or of the scratch folder.

**With the switch on:**

- **The record.** `DoorAgentService.create(name, runtime, description, opts, 'colibri')` stores a
  draft with a `colibri` block in place of the `discord` one (`draftColibriRecord`). The surface
  is fixed from then on: a save with the other surface's block is refused. Rules are checked by
  the launcher's own parser with its `colibri` switch.
- **The sign-in files.** An agent on Colibri has no bot token. Its grant and the key the grant
  is bound to are in `<data dir>/door-agents/<id>/secrets/`, a folder Swarm Map makes for this
  user only (mode 700). The place is never taken from a request and is not in the record. The
  launcher's `consent` writes the two files there (mode 600). Swarm Map runs it as a child
  (see [Signing in as the bot](#signing-in-as-the-bot)); `colibriView` also gives the command,
  for a terminal.
  Where the launcher would refuse the folder, as when the data folder is inside the repo, its
  own line is passed on as it is and the agent is not made.
- **Rendering and starting.** `start.sh` exports `SMLAB_COLIBRI_GRANT_FILE` and
  `SMLAB_COLIBRI_DPOP_FILE` where a Discord agent's has `SMLAB_DISCORD_TOKEN_FILE`, and the dry
  run is handed the same two. Start, stop and status go through the same launcher, run as a
  child. With no grant stored, a start is refused before anything is run: "Sign in as the bot
  first".
- **The view.** `colibriView(id)` holds what `view` holds for any door agent, and beside it:
  whether a sign-in is stored, the consent command, and what the door last wrote to
  `surface-status.json`, read with the launcher's own reader: the state and its reason, whether
  the room lists the agent, whether the start posted its line, and who cannot be heard as counts
  by reason. It names no account. `view(id)` answers for Discord agents only.
- **Refusals and warnings.** The launcher gives each one a word (see
  [A word for each refusal](colibri.md#a-word-for-each-refusal)). `COLIBRI_GUIDANCE` has one
  short sentence for each word, saying what to do next, and the view carries the word with its
  sentence. No sentence of the launcher's is matched.
- **Removing.** While a grant is stored the agent is not removed, since deleting the file would
  leave the grant good at the account's server with nothing left to end it. The refusal says to
  sign the bot out first, and names no file. Nor is it removed while a sign-in is under way.

`lib/services/__tests__/door-colibri.test.ts` covers each of these with a stub launcher and
made-up secrets, and runs the rendered start script through the real command as far as its
first refusal.

### From the dashboard

With the switch on, an agent on Colibri is made, signed in, started, stopped, signed out and
removed from the Harnesses page.

- **The form.** **Add door agent** asks the server which chat surfaces it makes agents on
  (`GET /api/harnesses/door`, `{ surfaces }`). Where the answer names Colibri the form first asks
  where the agent will be: Discord or Colibri. Where it does not, the form is the Discord one,
  element for element. The switch is read on the server only, and the create checks it again:
  nothing in the browser turns Colibri on. With Colibri chosen the form asks for the name, and
  keeps the harness and the description under **More**.
- **Which page.** The fleet row of an agent says where it is (`platform`). An agent on Colibri
  gets the Colibri page; every other door agent gets the door agent page.

#### The page of an agent on Colibri

`components/harness/colibri-agent-page.tsx`. It shows, and no more:

- **One line of status**: not set up, changes not saved, one thing still needed, ready to sign
  in, waiting for the approval, signed in, starting and waiting for the agent to join, or
  running since when.
- **Three fields**: the bot account, the channel, and who can approve. Each is checked as it is
  typed by the pattern the launcher's parser holds it to (`lib/lab/pi-discord/channels.ts`).
  Only the account ids and the space reference are saved.
- **A handle** typed for the bot account, or for someone who can approve, is said to be a
  handle, and a **Look up** button is shown under it. The page posts the handle to
  `.../door/lookup` on its own server and contacts nothing else. The server finds the account,
  checks that the account names the handle back, and answers with the account id and the handle
  ([Handles](colibri.md#handles) says what it contacts). The field then holds the account id,
  with the handle beside it as a label that is kept on the page and never saved. A refusal is
  one sentence under the field, and the handle stays in it. The three fields wait while a
  look-up is out. An account id typed directly makes no request.
- **A link to the channel** on `colibri.social` or `spaces.colibri.social`, pasted into the channel field, is read as the
  channel's space reference there and then, by its shape alone and with no request
  ([Channel links](colibri.md#channel-links)). The field shows the reference. Any other link is
  refused in one sentence.
- **One button**, for the next step, chosen by the page: **Save** while there are changes or
  something is still to fill in, **Sign in as the bot**, **Start**, **Stop**.
- **One card**, when something needs doing: why a save, a sign-in, a start or a sign-out was
  refused, or that the model is still to choose. Where a start is refused for several reasons
  the card shows the one to act on first: the sign-in, then the channel listing the bot, then
  who can approve, then the rest. Every word a route can
  return has a sentence in the page's own words (`COLIBRI_PAGE_GUIDANCE` for a start, and the
  sign-in and sign-out tables): it says bot account, channel and who can approve, names the
  page's own button and toggle, and uses no other name for those things. What a terminal is
  told keeps the launcher's words. The hints show what an account id, a handle and a channel reference look like, with made-up
  values. What the page says of a look-up uses the same words: account id, handle, look up. While the agent runs and nothing needs doing,
  the card says who it hears and how many of the people listed it cannot hear yet, as counts.

Everything else is under **More**, closed, each part closed in turn: the model and budget, who
else is heard, the persona, the tools, details of the cell and the room, the log, the receipts,
the supervisor command, and signing out and removing.

- **Signing in.** The page posts to `.../door/consent` and opens nothing itself. The address
  comes with the page's view, and the page makes one link of it, **Open the sign-in tab**
  (`noopener noreferrer`), which the operator clicks: a tab opened by an answer and not by a
  click is one a browser may block. The page looks at the address again before it is a link, and
  one that is not `https:` is a plain card and no link. While it waits the page asks
  `GET .../door/consent`: one request at a time, two seconds after the last answer, twice as
  long after each answer that fails up to thirty seconds, and not while the tab is hidden. A
  settled answer makes the page read its view again; what the page shows of the sign-in is
  what that view says, and nothing it remembers. **Cancel** is offered while it waits. The
  address is a link's target only and is not written on the page.
- **A refused save.** The reasons come under the names of settings. The page shows no name and
  none of those sentences: `components/harness/colibri-save-problems.ts` has, for each setting
  the check can name, the field it is filled in at, where that field is, and one sentence for
  what it needs. The card names the first field, where it is, and what is wrong; the others
  are said under their fields, or at the top of a part that draws its fields with a card of
  its own. A setting the page does not know is one general sentence that names nothing. The
  test gets its lines from the check itself, by setting each part of a whole record wrong in
  turn. What cannot be added to who can approve (the bot account itself, or what is no
  account id) stays in the box with the reason under it.
- **While a sign-in waits** the link and **Cancel** stay whatever else is changed, the three
  fields are locked with one line that says why, and **Save** comes back once the sign-in is
  settled.
- **Refusals.** A card shows the sentence the route gives for the word, as it is. The page reads
  the word and never the sentence. The lines a refused start answers with are not drawn: the
  refusal is read from `GET .../door/colibri`, where each line is a word and its sentence, or the
  one fixed sentence.
- **Signing out and removing** are asked about first. Sign out is switched off while the agent
  runs. Remove is switched off while the bot is signed in, and says to sign it out first. Where
  the route says the stored sign-in cannot be ended from here, the card offers to clear it on
  this machine, which is asked about too.
- **The header.** Every request that makes an agent on Colibri, signs its bot in or out, or
  looks a handle up carries `X-SM-Door: sign-in`.
- **With the switch off**, the page of a Colibri agent already on disk shows the route's one
  sentence and a Remove button.

`components/harness/colibri-agent-page.test.tsx` covers each of these, and
`components/harness/door-discord-screens-unchanged.test.tsx` holds the Discord form and page to
a stored snapshot of their markup, with the switch off and on.

### Signing in as the bot

An agent on Colibri signs in with a grant that a person gives once, in a browser, signed in as
the bot's own account (see [The sign-in grant](colibri.md#the-sign-in-grant)). A signed-in
operator does that, and ends it, through these routes. All of them need the session cookie, and
all answer 409 while the switch is off.

| Route | Does |
|---|---|
| `GET /api/harnesses/door` | Which surfaces an agent can be made on here: `discord`, and `colibri` with the switch on. This one answers with the switch off too |
| `POST /api/harnesses/door` with `surface: "colibri"` | Make a draft agent on Colibri, for a Swarm Map page only (see below). With the switch off: 400, in one sentence |
| `GET /api/harnesses/:id/door/colibri` | The record, status and usage as for any door agent, whether a sign-in is stored, how a sign-in stands, and what the door last wrote about the room |
| `POST /api/harnesses/:id/door/consent` | Start a sign-in. Answers 202 with the address of the consent page |
| `GET /api/harnesses/:id/door/consent` | How the sign-in stands |
| `DELETE /api/harnesses/:id/door/consent` | Cancel a sign-in that is under way |
| `POST /api/harnesses/:id/door/revoke` | Sign the bot out. With `{ "local": true }`: remove the two files from this machine instead |
| `POST /api/harnesses/:id/door/lookup` with `{ "handle" }` | The account id a handle stands for, checked both ways, for a Swarm Map page only. Answers `{ account, handle }`, or 422 with one sentence; 429 after six in a row from one account. Nothing is saved |
| `start`, `stop` and `DELETE` under `:id` | As for any door agent |

**The dashboard never holds the grant.** Swarm Map runs the launcher's `consent --json-lines` and
`revoke --json-lines` as a child, as it runs a start (`lib/services/door-launcher.ts`). The child
makes the key, opens the listener on 127.0.0.1, takes the browser's answer, trades the code,
checks the grant, and writes the two files. Swarm Map reads one thing from it: the events it
prints, each a word, and for the first the address of the consent page. From a line of the
child's output only the word and that address are taken (`grantEventOf`); what the child writes
to standard error is not read. So the grant, its key, the authorization code, the request's
state and the callback never pass through the dashboard's process, and none is in a response,
an audit line or a log of Swarm Map's.

**The address.** It is the consent page of the bot account's own server, with two things in its
query: `client_id`, the name of the loopback client, which spells out the room and what is asked
for in it, and `request_uri`, the server's reference to the request the child pushed. It holds
no code, no state and no key. Swarm Map hands it on only when it is an `https:` address with no
user name or password in it, and only while the sign-in waits. Any other address stops the
sign-in (`bad-address`).

**How a sign-in stands** (`consentState`): `none`, `waiting` (with the address), `stored`,
`failed`, `cancelled` or `timed-out`. A failed one carries the launcher's word and one sentence
that says what to do next (`CONSENT_GUIDANCE` has a sentence for every word in
[`CONSENT_FAILURES`](colibri.md#a-word-for-each-failed-sign-in), and does not compile without
one). The state is kept in memory, by agent: a restart of Swarm Map forgets it, and whether a
sign-in is stored is read from the two files.

- **One at a time.** One sign-in per agent. A second is refused while one is under way, and so
  are a start, a sign-out and a removal. A sign-in is refused while the door runs, and while a
  sign-in is already stored: sign the bot out first.
- **Cancel** tells the child to stop and waits until it has ended. The child closes its
  listener and lets go of the lock beside the grant before it ends. One that does not stop
  within 45 seconds is killed, and the lock it leaves is cleared by the launcher's own rule for
  a lock whose process is gone.
- **Time.** The child gives up by itself after the launcher's five minutes. Swarm Map kills one
  that is still there a minute later.
- **No orphan.** The child is not detached. Its input is a pipe that Swarm Map holds open and
  never writes to: when Swarm Map goes away the pipe closes, and the child stops as on a signal.

**Signing out** (`revoke`) runs the launcher's `revoke`: the grant is ended at the account's
server, then its file is removed. It is refused while the door runs. A sign-out that fails
answers 409 with the launcher's word and a sentence (`REVOKE_GUIDANCE`). Where the stored grant
or its key is damaged it cannot be ended from here: the answer says so with
`localClearing: true`, and the operator removes this app's access in the bot account's own
settings. `POST .../door/revoke` with `{ "local": true }` then removes the two files
(`revokeLocal`, the launcher's `revoke --local`). That is a call of its own, made only when the
body says exactly that, and its answer says the grant was not ended at the server.

**Only from a Swarm Map page.** The session cookie is `SameSite=Lax`, which stops other sites and
not other ports of this host. So the routes that change something or send a request out (`POST` and `DELETE` on
`consent`, `POST` on `revoke`, `POST` on `lookup`, and a create that asks for `surface: "colibri"`) also need the header `X-SM-Door: sign-in`, which a page on
another origin cannot send without a preflight this server does not answer, and an `Origin`
that names this server's own host and port when a browser sends one
(`lib/auth/own-page.ts`). Anything else answers 403 and runs nothing.

**What an answer holds.** Words, counts, the sentences above, and the address while the sign-in
waits. No path to the grant file or the key file, no command that names them, and no text of
the launcher's. `GET .../door/colibri` gives `supervisor.command` as a Discord page has it (it
names the start script and the log), says to start a sign-in here where a terminal is told to run
the consent command, and gives each line of a dry run that ends with one of the launcher's words
as that word and what to do next. Every other line together is one fixed sentence, "The launcher
refused; see the agent's log", so a path in any spelling, or what a server said, does not reach
a page. `colibriView` keeps the lines as written, for a terminal. An audit line of a
sign-in (`door:sign-in`) or a sign-out (`door:sign-out`) holds who, the agent, and the outcome
word, with the launcher's word where it failed.

**Rules and a stored sign-in.** A rules save is refused (409) while a sign-in is under way.
With a sign-in stored, a save that changes the bot account, the room or the account directory
(`plcUrl`) is refused (409) and says to sign the bot out first: the grant belongs to the account
and room on record, and is ended at the server that directory names. Any other change
saves. Removing an agent also forgets how its last sign-in ended.

**One machine.** The browser that opens the consent page and Swarm Map run on the same machine:
the account's server sends the browser back to `http://127.0.0.1:<port>/callback`, where the
child listens. From a browser on another machine that address does not load, and the sign-in
runs out its time. For that case the launcher's `consent --paste` is run in a terminal; the
routes have no pasted answer.

**What is not verified.**

- No test in the repo drives the pages from a browser: the repo carries no headless browser.
  The pages are tested as components, with the routes stubbed. How they look is checked by eye
  on screenshots taken with a headless browser kept outside the repo, at 1280 and 390 wide,
  light and dark, with the page route answered by made-up views for the states that need a
  sign-in or a running cell.
- No test runs a sign-in through the routes or the service against a real AT Protocol server or
  a real account. The service is tested with a stub child, and with the launcher's own code as
  a real child against a fake sign-in server on 127.0.0.1
  (`lib/door/testing/fake-consent-server.ts`).
- The launcher's command line takes no sign-in server on this machine, so that real child is
  started by `lib/door/testing/grant-child.ts`, which is the same code with that one allowance
  made. The command line itself (`cli.ts consent --json-lines`) is run only as far as its
  refusals that need no server.
- That a child stops when Swarm Map itself dies is tested by closing the child's input, not by
  killing a running dashboard.
- The `Origin` rule is tested on requests built by hand, not against a browser, and not behind
  a reverse proxy that rewrites `Host`: there a browser's request is refused.

`lib/services/__tests__/door-consent.test.ts` covers the service, `app/api/harnesses/door-colibri-routes.test.ts`
the routes, and `app/api/harnesses/door-discord-unchanged.test.ts` holds a Discord agent's
answers, with the switch off and on, to a stored snapshot.

## The harness

The record's `runtime` is the harness, fixed when the agent is made. The launcher's config is
rendered with `"harness": "letta-code"` for a Letta Code agent, `"harness": "opencode"` for an
OpenCode agent, and with no `harness` key for a
Pi agent, which is how the launcher has always read Pi: a Pi agent's `config.json` is written
exactly as before. An edit of the rules cannot change the harness.

What a harness cannot do is read from what its shim declares (`lib/lab/pi-discord/harnesses.ts`)
and shown in three places: the create form, the Overview, and for Letta Code beside the channel
field on the Rules tab. Letta Code keeps one memory for the whole agent, so it has one room
only. The launcher's parser refuses a second channel for it, so a save that names one is refused,
and the door holds the same rule (`mem.one-scope`).

OpenCode keeps no memory of its own, so it can be given several channels, as Pi can. Neither it
nor Letta Code can change the door's notes; the Memory tab can.

The Tools card offers what the launcher gives the agent's harness, read from the same table as
the parser (`toolSupport` in `harnesses.ts`). For Pi that is every choice. For OpenCode it is the
shell and writing files as off or "Ask an admin", reading files as "Allow" only while the shell
is off and only when chosen, one list of commands (the ones that never run), and no web, search or kept scratch
folder. The card is switched off for an OpenCode agent with a channel that hears anyone or one
with fewer tools, and for every Letta Code agent. A save that asks for more is refused by the
parser, which is the authority ([`acp.md`](acp.md#opencode-in-the-launcher)).

## Who started the door

Start on the page runs `start.sh` as a plain background process, and Swarm Map writes down the
pid it started. When the door on record runs under that pid, the Overview says "this page" and
that nothing restarts it. When the door's parent process is pm2, it says "a supervisor". When
neither is true, as for a door started from a command line, it says that Swarm Map has no note
that it started this door and saw no supervisor. That is what it knows, and no more: a door the
page started before Swarm Map kept that note is shown the same way until it is next started.

## How Save applies

1. The rules are checked. A problem is listed and nothing is stored.
2. If the door is stopped: store the record, write `config.json` and `start.sh`. Done.
3. If the door is running: write the new config beside the old one, dry-run it, and only if it
   ends "ready to start" stop the door, store the record, write the files and start it again.
   If the dry run fails, or the door cannot be stopped, nothing is stored: the door keeps the old
   rules, the record still says the old rules, and the page says why. If the stop ended the door
   but reported a failure (a cell left behind, say), the door is started again on the old rules,
   so a failed save does not leave it down.

## Under pm2

A door that runs under pm2 is started again by pm2, never beside it. Before Start or Save,
Swarm Map asks pm2 (`pm2 jlist`, only when pm2's daemon is up, since asking would start one)
for the app that runs this agent's `start.sh`, or the running door's pid.

- **Save** on a door under pm2: dry run, stop, store, write `config.json` and `start.sh`, then
  `pm2 restart <id>`. pm2 runs `start.sh` as it is now on disk, so the door comes up on the new
  rules, under pm2, and the page says pm2 restarted it and names the app.
- **Start** when pm2 has an app for this agent, running or stopped: dry run, then
  `pm2 restart <id>`. The page never starts a second door beside one pm2 runs.
- **Stop** is the launcher's `stop`, as before. The door exits with code 0, and pm2, started with
  `--stop-exit-codes 0`, leaves it stopped. That was checked against pm2 6.0.14: a door that
  exits 0, and one killed by a signal, both stay stopped.
- **Refused, with nothing stopped:** pm2 is up but did not answer (not on the `PATH` Swarm Map
  runs with, say), two pm2 apps run the same `start.sh`, or the door's parent is pm2 and pm2
  lists no app for it.
- Restarting goes by pm2's id, as an argument, never through a shell. Swarm Map waits for the
  door pm2 started to write its run record, and says so if it does not.

A door started from the page before pm2 had an app for it is unchanged: it is the page's own
process, and Save starts it again as one.

## What is out

- No create wizard. A door agent is made from a three-field form, then filled in on its Rules tab.
- No Discord app set-up. That stays manual: the form and the page link to the [runbook](pi-discord.md).
- No secret entry. The two files are made by hand, as the runbook says.
- No changing an agent's harness or name after it is made.
- No adopting an agent that was started from the command line.
- No keys page, surfaces page, analytics, duplicate or restart-all for door agents.
- No new compose generator. The cell is still built by the launcher.
- The dashboard does not start `pm2` itself. Its Start button runs `start.sh` as a plain
  background process. The `pm2` command is shown for whoever wants a supervisor.
- The door's code still runs from the checkout. Only the generated script moved out of it.

## Order of work, test first

Each step starts with a test that fails for the right reason.

1. Record: defaults, validation through the launcher's parser, rendering, secret paths refused
   when they are relative or inside the repo.
2. Service with a fake state folder and a stubbed launcher: status, usage ("—" when unknown),
   receipts newest first, start refused on a failed dry run, save-and-apply, remove.
3. `harness-ref`: a door id resolves only on door routes; Hermes routes answer 409.
4. Routes, and the sweep: every route under `:id` either handles a door agent or refuses it
   without touching anything.
5. UI: the door page shows four tabs; the fleet row shows the badge.
6. Hermes unchanged: the fleet table and agent page for a Hermes agent render exactly as on
   `main`, held by stored snapshots taken before this change.
7. Run the app on a spare port with a temporary data folder and read the pages and routes.

## Try it

This runs the dashboard against an empty home folder, so it sees none of your agents and writes
nothing into your own Swarm Map data.

```bash
export TRY_HOME="$(mktemp -d)"
mkdir -p "$TRY_HOME/.hermes-swarm-map"
echo '{"onboarded":true}' > "$TRY_HOME/.hermes-swarm-map/settings.json"
HOME="$TRY_HOME" HSM_OPERATOR_TOKEN=try npx next dev --port 3947
```

1. Open `http://localhost:3947/login` and sign in with `try`.
2. **Harnesses**, then **Add door agent**. Give it a name, pick Pi, Letta Code or OpenCode, and add a line
   about what it is for. Its page opens on the Rules tab.
3. **Rules**: fill in the ids, the model and the two file paths, then **Save**. The Overview tab
   lists what is still missing.
4. **Start**. It needs Docker and the launcher's two images
   (`node lib/lab/pi-discord/cli.ts build`, with `--harness letta-code` for a Letta Code agent or
   `--harness opencode` for an OpenCode agent),
   and the two secret files in place. The dry run takes
   a few seconds. If it does not end "ready to start", the page shows the checks that failed and
   nothing is started.
5. **Receipts** and **Logs** fill in once the door is running.

## Tools and approvals

Added with [the tools slice](tools-slice.md).

- **Rules** has a **Tools** card. Three classes (read files, write files, shell), each Off, Ask an
  admin, or Allow. All Off by default. It edits the `tools` part of the same rules record, so the
  launcher's parser decides whether a choice is sound. For an agent that hears anyone in the
  channel the three classes are switched off, and the card says why.
- The same card has the **Web** settings: listed sites, the public web, search, and whether each
  address waits for an admin. They stay open for an agent that hears anyone. See
  [Web through the door](tools-slice.md#web-through-the-door).
- **Receipts** has an **Approvals only** box. It shows each tool call that waited for an admin:
  that it was asked, every answer and who gave it, and whether it ran. A receipt holds the tool's
  name and the call's short hash, never the command.

## What the tests cover, and what they do not

- The record, the service, the routes and the pages are tested with a stubbed launcher and a fake
  state folder. The launcher adapter is tested against a stand-in command that touches no Docker.
- One real dry run was made by hand through the adapter, on one machine, and ended "ready to
  start". No test starts a real door, connects to Discord or calls a model.
- A Letta Code or OpenCode agent made on the page is tested the same way: with a stubbed
  launcher. The launcher itself is run end to end with each in the cell by
  `conformance/suites/letta-code-discord.docker.test.ts` and
  `conformance/suites/opencode-discord.docker.test.ts`, against a fake Discord and a scripted
  model, on a machine with Docker. No test joins the two: a Letta Code or OpenCode door started
  from the page's Start button.
- "A supervisor" is read from the door's parent process, and only pm2 is recognised. A door under
  another supervisor is shown as one Swarm Map has no note of starting, and Save starts it again
  as the page's own process.
- The pm2 paths are tested against a stub, and the adapter against a stand-in `pm2` command. They
  were run once by hand against real pm2 6.0.14 with a stand-in launcher; no test starts real pm2.
- Under `pm2`, a restart after an error exit goes straight to the launcher. The launcher still
  refuses a cell that is not sealed, but the dashboard's dry run is not run again.
- The dashboard cannot redact the door's log, because it never reads the secrets. The launcher
  redacts what it prints.

