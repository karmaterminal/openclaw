---
summary: "CLI reference for `openclaw channels` (accounts, status, dead letters, held messages, capabilities, resolve, logs, login/logout)"
read_when:
  - You want to add or remove channel accounts (Discord, Google Chat, iMessage, Matrix, Signal, Slack, Telegram, WhatsApp, and more)
  - You want to check channel status or tail channel logs
  - You need to inspect or resubmit a failed inbound channel event
  - You need to close, resend, or delete an outgoing message that OpenClaw holds
title: "Channels"
---

# `openclaw channels`

Manage chat channel accounts and check their status. For setup steps per channel, see the [channel guides](/channels).

## Common commands

```bash
openclaw channels list
openclaw channels list --all
openclaw channels status
openclaw channels status --probe
openclaw channels capabilities
openclaw channels capabilities --channel discord --target channel:123
openclaw channels resolve --channel slack "#general" "@jane"
openclaw channels logs --channel all
openclaw channels dead-letters list --channel telegram --account default
```

### Choose the account and agent

| Flag             | Commands                                                      | Description                                                                                                                 |
| ---------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `--account <id>` | `add`, `login`, `logout`, `remove`, `capabilities`, `resolve` | Channel account. Leave it out for the default account; `capabilities` then checks all accounts. An empty value is an error. |
| `--agent <id>`   | the same                                                      | Agent whose workspace provides the channel plugin. Needed with several agents and no default.                               |

`--agent` does not route messages to that agent. For routing, use [`openclaw agents bind`](/cli/agents#routing-bindings).

## List

`channels list` shows configured accounts with `installed`, `configured`, and `enabled` tags. `--all` also shows channels you can add. It does not contact the Gateway; use `channels status --probe` for a live check.

`--json` includes `label`, `origin`, accounts, and install state for each channel, and `docsPath` for official channels.

For installed plugins, setting `channels.<id>.enabled` to `false` keeps saved named accounts listed. Other saved settings get a disabled channel row, not an assumed default account. JSON lists saved names with `enabled: false`. Environment variables and old logins add no accounts; the plugin and its tools stay off. Disabled settings for missing plugins remain omitted.

## Status and logs

| Command           | Flags                                                                            |
| ----------------- | -------------------------------------------------------------------------------- |
| `channels status` | `--channel <name>`, `--probe`, `--timeout <ms>` (default `60000`), `--json`      |
| `channels logs`   | `--channel <name\|all>` (default `all`), `--lines <n>` (default `200`), `--json` |

- `channels status` shows what the Gateway last recorded. Add `--probe` to test each account now.
- If the Gateway is unreachable, it shows only what is configured.
- During startup, `--json` returns `{ "status": "starting", "startupPhase": "…" }`. Run it again later.
- `lifecycle: "blocked"` means the channel plugin failed to load. Run `openclaw doctor`, repair or update the plugin, and restart the Gateway.
- If a credential comes from a SecretRef that this command cannot read, the account shows as configured with a note.

A quiet account can be healthy even if `openclaw sessions` shows no conversation for it. Use `channels status` to check connections.

## Inbound dead letters

A dead letter is an incoming message that OpenClaw could not process. This includes an
incoming message whose handler never adopted it after both an initial interrupted attempt
and an isolated replay. Routine queue pruning does not remove these crash-recovery dead
letters. `openclaw health` and `openclaw doctor` report dead letters. Run these commands on
the Gateway host:

```bash
openclaw channels dead-letters list --channel telegram --account default
openclaw channels dead-letters list --channel telegram --account default --limit 250 --json
```

The list shows event IDs, failure reasons, attempts, and ages. `--json` also prints the message content. Without `--account`, the `default` account is used.

`list` returns at most 100 events by default. If `openclaw health` reports more failures for that account, an event you are looking for may be missing; raise `--limit` to include it. The limit applies to text and JSON output.

Fix the cause, then queue the event again:

```bash
openclaw channels dead-letters resubmit <event-id> --channel telegram --account default
```

A running channel picks it up within about five minutes. A stopped channel does so when it starts. The command refuses events that are already waiting or completed, and old events saved without their content.

### Messages held after a crash

If the Gateway stops while it is preparing messages, it cannot tell which one caused it. After the restart it tries those messages one at a time, for 30 seconds in total. Any that are still unresolved are held with the reason `recovery_cause_unknown`, and later messages continue.

`list` shows what is known about the isolated try:

- `never started`: the message was not tried on its own. It may be harmless.
- `started, outcome unknown`: the message was tried on its own, but no result was recorded. Check what it did before you resubmit it, because a resubmit can repeat its effects.

Held messages are not retried automatically. A resubmitted message runs on its own and is never combined with newer messages.

## Held deliveries

A held delivery is an outgoing message that OpenClaw keeps but does not send again automatically. Most often, it cannot tell whether the message arrived. `openclaw health` shows how many there are. List them on the Gateway host:

```bash
openclaw channels held-deliveries list
openclaw channels held-deliveries list --limit 250 --json
```

The list shows each delivery's ID, queue, channel, agent, session, reason, attempts, number of payloads and attachments, and when it was queued and held. It never shows the message text or the recipient. The reason is a fixed description: an error from the channel can repeat the message, so its full text stays in the store. A session key can contain a chat ID.

The command only reads the local store. It works while the Gateway is running or stopped, runs no migration, and sends nothing. It returns at most 100 deliveries by default, oldest first; raise `--limit` to see more.

The `Store:` line, or `store` in JSON, names the store that was read. Check it when you look at a copy. With PostgreSQL, a copied state folder still points to the original schema. If there is no store in that place, the command fails instead of reporting zero.

To decide what happens to a held delivery, use [`openclaw channels held`](#held-messages).

## Held messages

A held message stays held until you close, resend, or delete it. `openclaw channels held` shows what OpenClaw knows about each one and carries out your decision:

```bash
openclaw channels held list
openclaw channels held show <id>
openclaw channels held close <id> --note "The recipient says it arrived"
openclaw channels held resend <id>
openclaw channels held delete <id>
```

- **list**: one line per held message with its ID, channel, account, when it became uncertain, the reason, and the number of attachments. The last line gives the count, the age of the oldest, and the number and size of the attachment files kept for held messages. It never shows the message text, the recipient, or the channel's error.
- **show**: the whole record: the text, the recipient, the session, the attempts, the channel's error, and any message ID the channel returned for a part. Evidence that the store doesn't have is shown as `unknown`. It also prints the record's revision.
- **close**: ends the hold without sending. `--note` is required. OpenClaw saves it with your system user name and the time. A closed message wasn't necessarily delivered.
- **resend**: sends the content again as a new message, linked from the held record. It first warns that the message can arrive twice, then asks you to confirm. Parts that the channel already confirmed are left out. If the new message's outcome is unclear too, it's held under its own ID.
- **delete**: removes the record and its content without sending. It asks you to confirm.

Closing or deleting a held message releases its kept attachment files unless another queued or held message still uses them. After a resend, the new message keeps them.

### Confirm the record you reviewed

`resend` and `delete` ask for confirmation in a terminal. In scripts or with `--json`, pass `--yes`. To act only on the record you reviewed, pass the revision that `show` printed:

```bash
openclaw channels held resend <id> --revision <revision> --yes
```

If the record changed since, for example because the Gateway finished recording the hold, the command changes nothing and says so. Run `show` again and decide on what it shows now.

You can repeat a command safely. If a `resend` timed out or was interrupted, run it again. It reports the same new message and never sends a second one.

### With the Gateway running or stopped

While the Gateway runs, the commands go through it, and `resend` sends the new message right away. While the Gateway is stopped, the commands change the local store, and the Gateway sends a resent message when it starts.

| Flag                    | Commands                    | Default  | Description                                        |
| ----------------------- | --------------------------- | -------- | -------------------------------------------------- |
| `--channel <name>`      | list                        | all      | List only this channel.                            |
| `--account <id>`        | list                        | all      | List only this account.                            |
| `--limit <n>`           | list                        | `100`    | The most messages to list.                         |
| `--queue <name>`        | show, close, resend, delete | none     | The queue, when the ID is in more than one.        |
| `--note <text>`         | close                       | required | Why the hold ends.                                 |
| `--revision <revision>` | close, resend, delete       | current  | Change nothing if the record changed since `show`. |
| `--yes`                 | resend, delete              | `false`  | Confirm without a prompt.                          |
| `--json`                | all                         | `false`  | Print JSON.                                        |

## Add / remove accounts

```bash
openclaw channels add --channel telegram
openclaw channels add --channel telegram --token <bot-token>
openclaw channels add --channel nostr --private-key "$NOSTR_PRIVATE_KEY"
openclaw channels remove --channel telegram
openclaw channels remove --channel telegram --delete
```

`remove` turns the account off and keeps its settings. `--delete` removes the settings without asking. A running Gateway stops the account first.

### Guided setup

Without credential flags, `channels add` starts guided setup. It needs an interactive terminal. It asks for account IDs, optional names, and whether to route the accounts to agents. You can [change routing](/cli/agents#routing-bindings) later.

### Setup with flags

You can pass the channel ID after the option terminator, as in `openclaw channels add --token <bot-token> -- telegram`. Put all setup flags before `--`.

Each channel has its own flags. List them with:

```bash
openclaw channels add --channel telegram --help
```

All channels accept `--agent`, `--channel`, `--account`, and `--name`. Examples of channel flags:

| Channel     | Flags                                                                                                |
| ----------- | ---------------------------------------------------------------------------------------------------- |
| Google Chat | `--webhook-path`, `--webhook-url`, `--audience-type`, `--audience`                                   |
| iMessage    | `--cli-path`, `--db-path`, `--service`, `--region`                                                   |
| Matrix      | `--homeserver`, `--user-id`, `--access-token`, `--password`, `--device-name`, `--initial-sync-limit` |
| Nostr       | `--private-key`, `--relay-urls`                                                                      |
| Signal      | `--signal-number`, `--signal-transport`, `--cli-path`, `--http-url`, `--http-host`, `--http-port`    |
| Tlon        | `--ship`, `--url`, `--code`, `--group-channels`, `--dm-allowlist`, `--auto-discover-channels`        |
| WhatsApp    | `--auth-dir`                                                                                         |

A missing channel plugin is installed for you. If that fails, the command exits nonzero and your config does not change.

### Headless hosts

Onboard first, then add each channel from environment variables:

```bash
export OPENAI_API_KEY="<provider-key>"
export TELEGRAM_BOT_TOKEN="<bot-token>"

openclaw onboard --non-interactive --accept-risk --skip-health \
  --mode local \
  --auth-choice openai-api-key \
  --secret-input-mode ref \
  --skip-channels \
  --no-install-daemon
openclaw channels add --channel telegram --use-env
```

`--use-env` fails and names the variable if one is missing. The Gateway service needs the same variables. A running Gateway with config reload enabled restarts the channel by itself.

See [CLI automation](/start/wizard-cli-automation) and, for containers, [Docker headless bootstrap](/install/docker#headless-bootstrap).

### Where credentials are saved

New credentials go to the [secret store](/gateway/secrets/secret-store-and-egress), and `openclaw.json` keeps only a reference. Existing references, environment variables, and token files stay as they are. When you move or restore the config, move the state directory with it.

If the CLI cannot save to the store while the Gateway runs, use an existing secret reference or stop the Gateway first. Existing plaintext credentials are not moved; use Doctor or the secrets migration.

### Second accounts

When you add a second account, OpenClaw moves the channel's existing settings into `channels.<channel>.accounts`, usually as `default`. If your config has both named accounts and top-level account settings, run `openclaw doctor --fix`.

Bindings without an account ID still match the default account. Setup with flags does not add bindings.

## Login and logout (interactive)

```bash
openclaw channels login --channel whatsapp
openclaw channels logout --channel whatsapp
```

Run `login` in a terminal on the Gateway host. Agents cannot run it through `exec`; in chat, use the channel's own login tool, such as `whatsapp_login`. You can leave out `--channel` when only one configured channel supports the action. `login` also accepts `--verbose`.

- After login, a local Gateway starts the account. If it does not, the CLI gives the reason; your sign-in is still saved. In remote mode, restart the account on the remote Gateway yourself.
- Logout stops the account and deletes its saved sign-in. It does not prove that the provider revoked the token. If it warns that other credentials can still be active, remove those too.
- `add` and `login` stop if the CLI and the local Gateway use different state or config paths. Run them with the Gateway's paths.

## Per-account recovery (non-destructive)

To reconnect one account without losing its pairing, stop and start it. Both calls need `operator.admin`.

```bash
openclaw gateway call channels.stop --params '{"channel":"whatsapp","accountId":"<accountId>"}'
openclaw gateway call channels.start --params '{"channel":"whatsapp","accountId":"<accountId>"}'
openclaw channels status --channel whatsapp --probe
```

Leave out `accountId` in both calls for the default account. `channels.stop` returns `{ channel, accountId, stopped }`. `channels.start` returns `{ channel, accountId, started, outcome }`:

| `outcome.status` | Meaning and next step                                                                                                                                                                  |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `handed-off`     | The account is starting. Check its status for the connection.                                                                                                                          |
| `retry`          | Another start or stop is in progress, or the account already runs. Reasons: `task-owned`, `start-in-flight`, `stop-in-flight`. Wait, then check status.                                |
| `skipped`        | The account cannot start. Fix the reason: `disabled`, `unconfigured`, `unlinked`, `unsupported`, `autostart-suppressed`, `ambient-suppressed`, `secret-unavailable`, or `manual-stop`. |

`started: true` does not prove that the provider connection works. An unavailable secret can also return an RPC error.

To restart everything, use `openclaw gateway restart`. If channels stay off after repeated crashes, see [Restart recovery](/gateway/restart-recovery).

<a id="capabilities-probe" />

## Capabilities check

Check what a channel supports and which permissions its account has:

```bash
openclaw channels capabilities
openclaw channels capabilities --channel discord --target channel:123
```

| Flag               | Description                                                         |
| ------------------ | ------------------------------------------------------------------- |
| `--channel <name>` | Check one channel. Default: all.                                    |
| `--account <id>`   | Check one account. Requires `--channel`.                            |
| `--agent <id>`     | Agent workspace. Requires `--channel`.                              |
| `--target <dest>`  | Discord only. `channel:<id>` or a channel ID. Requires `--channel`. |
| `--timeout <ms>`   | Timeout per check. Default: `10000`, maximum: `30000`.              |
| `--json`           | Output JSON.                                                        |

Disabled or unconfigured accounts show status, not a live check. Results vary by channel: bot identity, intents, scopes, or webhook state. Discord voice checks list missing `ViewChannel`, `Connect`, `Speak`, `SendMessages`, and `ReadMessageHistory` permissions.

For Discord servers, use numeric server and channel IDs. Checks show which setting allows or blocks the channel and whether mentions are required. Test sender access separately: mention the bot from an allowed account.

## Resolve names to IDs

```bash
openclaw channels resolve --channel slack "#general" "@jane"
openclaw channels resolve --channel discord "My Server/#support" "@someone"
openclaw channels resolve --channel matrix "Project Room"
openclaw channels resolve --agent ops --channel slack "#general"
```

| Flag               | Description                                      |
| ------------------ | ------------------------------------------------ |
| `--channel <name>` | Channel. It must be installed.                   |
| `--account <id>`   | Channel account.                                 |
| `--agent <id>`     | Agent workspace.                                 |
| `--kind <kind>`    | `auto` (default), `user`, `group`, or `channel`. |
| `--json`           | Output JSON.                                     |

Active entries win when several have the same name. If the account's secret is not available, names stay unresolved and the output says why.

## Related

- [CLI reference](/cli)
- [Channels overview](/channels)
- [Configuration](/gateway/configuration)
