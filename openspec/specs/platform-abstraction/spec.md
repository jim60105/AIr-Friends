# Platform Abstraction & Extensibility

## Purpose

Defines the unified platform abstraction layer that normalizes events across Discord and Misskey into a common model, provides a base adapter class with required methods, manages multi-platform connections with automatic reconnection, and handles platform-specific behaviors transparently.

## Requirements

### Requirement: NormalizedEvent Model

The system SHALL normalize all incoming platform events into a `NormalizedEvent` structure carrying `platform`, `channelId`, `userId`, `username`, `messageId`, `isDm`, `guildId`, `content`, `timestamp`, `attachments`, `quotedNote`, and `raw`.

#### Scenario: Discord message normalization
- **GIVEN** a Discord message is received
- **WHEN** the adapter processes the message
- **THEN** it SHALL produce a `NormalizedEvent` with `platform` set to `"discord"`, sticker content appended as `[Sticker: name (tags)]` (or `[Sticker: name]` when tags are absent) in the content field, and attachments extracted from `message.attachments`

#### Scenario: Misskey note normalization
- **GIVEN** a Misskey note is received via WebSocket streaming
- **WHEN** the adapter processes the note
- **THEN** it SHALL produce a `NormalizedEvent` with `platform` set to `"misskey"`, `channelId` set to `"note:{noteId}"`, and attachments extracted from `note.files`

#### Scenario: Misskey chat message normalization
- **GIVEN** a Misskey chat message is received
- **WHEN** the adapter processes the message
- **THEN** it SHALL produce a `NormalizedEvent` with `channelId` set to `"chat:{userId}"` and `isDm` set to `true`

#### Scenario: Misskey DM normalization
- **GIVEN** a Misskey note with visibility `"specified"` is received via the mention stream
- **WHEN** the adapter processes the note
- **THEN** it SHALL normalize the note with `channelId` set to `"dm:{userId}"` and `isDm` set to `true`, with filtering controlled by the `allowDm` configuration
- **AND** the reply policy SHALL gate the note as a DM (e.g. in `public` mode a non-whitelisted `specified` note SHALL NOT receive a reply)

#### Scenario: Quote preserves outer identity
- **GIVEN** a Misskey user quotes a source authored by a different account
- **WHEN** the event is normalized
- **THEN** outer content, user id, workspace ownership, channel, visibility and reply anchor SHALL remain those of the quoting note
- **AND** the quoted author and source SHALL occur only in the separate `quotedNote` reference

#### Scenario: Misskey isDm derived from visibility
- **GIVEN** a Misskey note with visibility `"specified"`
- **WHEN** the note is normalized
- **THEN** `isDm` SHALL be set to `true` (the note is classified as a direct message)

#### Scenario: Optional and non-applicable fields
- **GIVEN** a normalized event where optional data is absent or a field is not applicable
- **WHEN** the `NormalizedEvent` is produced
- **THEN** `username`, `attachments` (array of `Attachment`), `quotedNote` (typed third-party note reference), and `raw` (original platform object) SHALL be optional, and `guildId` SHALL be an empty string when not applicable

#### Scenario: Outer message only
- **GIVEN** an incoming platform event carrying a quoted source
- **WHEN** the event is normalized
- **THEN** `content`, author fields, and `attachments` SHALL describe the outer message only, and the quoted source data SHALL remain separate

### Requirement: Platform Type Validation

The system SHALL restrict the `Platform` type to the literal union `"discord" | "misskey" | "email"` and provide a validator function for runtime checks.

#### Scenario: Valid platform string

- **GIVEN** a string value `"discord"`, `"misskey"`, or `"email"`
- **WHEN** validated as a Platform
- **THEN** it SHALL pass validation

#### Scenario: Invalid platform string

- **GIVEN** a string value not in the valid set
- **WHEN** validated as a Platform
- **THEN** it SHALL fail validation

#### Scenario: Email platform validation

- **WHEN** the runtime validates `email`
- **THEN** it SHALL accept email as a supported private mail platform

### Requirement: Attachment Model

The system SHALL represent network message attachments with the `Attachment` interface containing: `id`, `url`, `mimeType`, `filename`, optional `size`, `width`, `height`, and a computed `isImage` flag (true when mimeType starts with `"image/"`).

#### Scenario: Image attachment detection

- **GIVEN** an attachment with mimeType `"image/png"`
- **WHEN** the attachment is processed
- **THEN** `isImage` SHALL be `true`

#### Scenario: Non-image attachment

- **GIVEN** an attachment with mimeType `"application/pdf"`
- **WHEN** the attachment is processed
- **THEN** `isImage` SHALL be `false`

#### Scenario: Stored email file

- **WHEN** an email attachment is normalized
- **THEN** it SHALL use an opaque owner-bound local-email reference variant instead of a URL, with MIME/display/size metadata and computed image status

### Requirement: PlatformMessage Model

The system SHALL use `PlatformMessage` for conversation history entries with fields: `messageId`, `userId`, `username`, `content`, `timestamp`, `isBot`, optional `attachments`, and optional `quotedNote`. The quote reference SHALL use the same typed contract as normalized events, without concatenating source text into outer content or changing the outer bot status.

#### Scenario: Bot message marking
- **GIVEN** a message from a bot account
- **WHEN** converted to `PlatformMessage`
- **THEN** `isBot` SHALL be `true`

#### Scenario: History retains a quote
- **GIVEN** a retained Misskey history note has an embedded quoted source
- **WHEN** the history message is returned
- **THEN** its `quotedNote` SHALL preserve the immediately quoted source and original author
- **AND** its outer content and bot status SHALL retain their original meaning

### Requirement: PlatformAdapter Abstract Class

The system SHALL define an abstract `PlatformAdapter` base class that all platform implementations MUST extend, providing a uniform interface for platform operations.

#### Scenario: Required abstract methods
- **GIVEN** a new platform adapter implementation
- **WHEN** the class extends `PlatformAdapter`
- **THEN** it SHALL implement all abstract methods: `connect()`, `disconnect()`, `sendTyping()`, `sendReply()`, `fetchRecentMessages()`, `fetchEmojis()`, `addReaction()`, `editMessage()`, `sendFile()`, `getUsername()`, `isSelf()`, `getBotId()`, `getDmChannelId()`, `hasBotReaction()`, `hasBotMention()`, `fetchMessage()`, and `determineSpontaneousTarget()`

#### Scenario: Optional search method
- **GIVEN** a platform adapter
- **WHEN** `searchRelatedMessages` is not overridden
- **THEN** it MAY return undefined (the method is optional)

#### Scenario: Event emission
- **GIVEN** registered event handlers on an adapter
- **WHEN** `emitEvent()` is called with a `NormalizedEvent`
- **THEN** it SHALL invoke all registered handlers, catching and logging errors from individual handlers without blocking others

#### Scenario: Connection state tracking
- **GIVEN** a platform adapter
- **WHEN** the connection state changes
- **THEN** it SHALL update `connectionStatus` via `updateConnectionState()` with the new `ConnectionState` and optional error message

#### Scenario: Typing indicator support
- **GIVEN** a platform adapter
- **WHEN** `supportsTypingIndicator()` is called
- **THEN** it SHALL return `false` by default; subclasses MAY override to return `true`

### Requirement: PlatformCapabilities Declaration

Each platform adapter SHALL declare its capabilities via the `PlatformCapabilities` interface: `canFetchHistory`, `canSearchMessages`, `supportsDm`, `supportsGuild`, `supportsReactions`, and `maxMessageLength`.

#### Scenario: Discord capabilities
- **GIVEN** the Discord adapter
- **WHEN** capabilities are queried
- **THEN** it SHALL report `supportsGuild: true` and `maxMessageLength: 2000`

#### Scenario: Misskey capabilities
- **GIVEN** the Misskey adapter
- **WHEN** capabilities are queried
- **THEN** it SHALL report `supportsGuild: false` and `maxMessageLength: 3000`

---

### Requirement: PlatformRegistry Multi-Platform Management

The system SHALL provide a `PlatformRegistry` singleton that manages multiple platform adapters, forwarding events from all platforms to globally registered handlers.

#### Scenario: Adapter registration
- **GIVEN** a platform adapter
- **WHEN** registered with `PlatformRegistry`
- **THEN** the registry SHALL create a `ConnectionManager` for it and forward its events to all global handlers

#### Scenario: Connect all platforms
- **GIVEN** multiple registered adapters
- **WHEN** `connectAll()` is called
- **THEN** it SHALL connect all registered adapters via their respective `ConnectionManager` instances

#### Scenario: Disconnect all platforms
- **GIVEN** connected adapters
- **WHEN** `disconnectAll()` is called
- **THEN** it SHALL disconnect all adapters gracefully

#### Scenario: Status aggregation
- **GIVEN** multiple registered adapters
- **WHEN** `isAllConnected()` is called
- **THEN** it SHALL return `true` only if all adapters are in `CONNECTED` state

### Requirement: ConnectionManager Reconnection

The system SHALL provide a `ConnectionManager` with exponential backoff reconnection for each platform adapter.

#### Scenario: Retry configuration defaults
- **GIVEN** a ConnectionManager with default config
- **WHEN** initialized
- **THEN** it SHALL use `baseDelay: 1000ms`, `maxDelay: 60000ms`, `maxAttempts: 0` (infinite), and `backoffMultiplier: 2`

#### Scenario: Exponential backoff with jitter
- **GIVEN** a failed connection attempt
- **WHEN** calculating the next retry delay
- **THEN** it SHALL apply exponential backoff (`baseDelay * multiplier^attempt`) capped at `maxDelay`, with ±10% random jitter

#### Scenario: Connection monitoring
- **GIVEN** an active connection
- **WHEN** the connection monitor runs (30-second interval)
- **THEN** it SHALL detect stale connections and trigger reconnection if needed

#### Scenario: Graceful shutdown
- **GIVEN** an active connection with reconnection in progress
- **WHEN** `disconnect()` is called
- **THEN** it SHALL stop reconnection attempts and disconnect gracefully

---

### Requirement: Discord Message Processing

The Discord adapter SHALL handle message events with filtering, normalization, and mention processing.

#### Scenario: Message filtering
- **GIVEN** a Discord message event
- **WHEN** `shouldRespondToMessage()` evaluates the message
- **THEN** it SHALL reject messages from bots and messages from self
- **AND** in DM channels it SHALL respond only when DM allowance (`allowDm`) is enabled
- **AND** in guild channels it SHALL respond only when `respondToMention` is enabled and the message mentions the bot; no command-prefix trigger SHALL exist

#### Scenario: Prefix-prefixed guild message does not trigger
- **GIVEN** a guild (non-DM) Discord message whose content starts with a former command prefix such as `"!"` and which does NOT mention the bot, evaluated even if a caller still supplies a legacy `commandPrefix` option
- **WHEN** `shouldRespondToMessage()` evaluates the message
- **THEN** it SHALL return `false`

#### Scenario: Bot mention removal
- **GIVEN** a message that mentions the bot
- **WHEN** processed by the adapter
- **THEN** it SHALL remove the bot mention from the content before emitting the event

#### Scenario: Sticker handling
- **GIVEN** a Discord message with stickers
- **WHEN** normalized
- **THEN** sticker content SHALL be appended to the message content as `[Sticker: name (tags)]` when sticker tags are present, or `[Sticker: name]` when tags are absent

### Requirement: Discord Typing Indicator

The Discord adapter SHALL support typing indicators when configured.

#### Scenario: Typing indicator enabled
- **GIVEN** `typingIndicator.enabled` is `true` in Discord config
- **WHEN** `supportsTypingIndicator()` is called
- **THEN** it SHALL return `true`

### Requirement: Discord DM Channel Creation

The Discord adapter SHALL support creating DM channels for direct messaging.

#### Scenario: DM channel creation
- **GIVEN** a user ID
- **WHEN** `getDmChannelId()` is called
- **THEN** it SHALL create or fetch the DM channel via Discord API and return the channel ID

### Requirement: Discord Guild Emoji Formatting

The Discord adapter SHALL fetch and cache guild and application emojis.

#### Scenario: Emoji caching
- **GIVEN** configured guild IDs
- **WHEN** `fetchEmojis()` is called
- **THEN** it SHALL fetch guild and application emojis, filter out premium-only emojis, cache them with a 5-minute TTL, and return them as `PlatformEmoji` objects

### Requirement: Discord Slash Command Cleanup

The Discord adapter SHALL clean up any registered slash commands on startup.

#### Scenario: Command cleanup on ready
- **GIVEN** the Discord bot becomes ready
- **WHEN** the ready event fires
- **THEN** it SHALL delete all global and guild-scoped slash commands

### Requirement: Discord Spontaneous Target Selection

The Discord adapter SHALL select random targets from channels configured with `spontaneousPost: true`.

#### Scenario: Channel target selection
- **GIVEN** channels configured with `spontaneousPost: true`
- **WHEN** `determineSpontaneousTarget()` is called
- **THEN** it SHALL randomly select one channel, supporting both text channels and DM targets (via account entries)

### Requirement: Discord Search

The Discord adapter SHALL support simple keyword-based message search.

#### Scenario: Message search
- **GIVEN** a search query
- **WHEN** `searchRelatedMessages()` is called
- **THEN** it SHALL fetch up to 50 recent messages and filter them by keyword match

---

### Requirement: Misskey WebSocket Streaming

The Misskey adapter SHALL connect via WebSocket streaming to receive real-time events.

#### Scenario: Connection setup
- **GIVEN** valid Misskey host and token configuration
- **WHEN** `connect()` is called
- **THEN** it SHALL retrieve bot info, establish a WebSocket stream connection, and subscribe to the main channel for mentions, replies, and DMs

#### Scenario: Heartbeat keep-alive
- **GIVEN** an active WebSocket connection
- **WHEN** the heartbeat timer fires (60-second interval)
- **THEN** it SHALL send a ping to maintain the connection

### Requirement: Misskey Note Channel Types

The Misskey adapter SHALL support three distinct channel types identified by channel ID format.

#### Scenario: Note conversation thread

- **GIVEN** a channel ID in format `"note:{noteId}"`
- **WHEN** fetching recent messages
- **THEN** it SHALL assemble the thread with ancestors, the current note, and replies using fallback chains for fork compatibility

#### Scenario: DM channel

- **GIVEN** a channel ID in format `"dm:{userId}"`
- **WHEN** fetching recent messages
- **THEN** it SHALL fetch incoming notes via `notes/mentions` and keep only notes with `userId` equal to the channel's user, applying no `replyId`-based inclusion
- **AND** it SHALL fetch the bot's own notes via `users/notes` with `withReplies: true`, keeping only notes with `visibility` `"specified"` whose `visibleUserIds` include the channel's user
- **AND** it SHALL merge both sources, deduplicate by note ID, sort ascending by `createdAt`, and return the most recent `limit` entries

#### Scenario: DM channel excludes unrelated replies

- **GIVEN** a `notes/mentions` result containing a note authored by a different user that replies to or mentions the bot
- **WHEN** fetching recent messages for `"dm:{userId}"`
- **THEN** that note SHALL NOT be included in the returned history

#### Scenario: Chat channel

- **GIVEN** a channel ID in format `"chat:{userId}"`
- **WHEN** fetching recent messages
- **THEN** it SHALL fetch messages via `chat/messages/user-timeline` API

#### Scenario: Self timeline

- **GIVEN** a channel ID `"timeline:self"`
- **WHEN** fetching recent messages
- **THEN** it SHALL fetch the bot's own notes excluding replies via `users/notes` API

### Requirement: Misskey Reply Threading

The Misskey adapter SHALL thread replies to the original note using `replyId`.

#### Scenario: Reply to existing note
- **GIVEN** a send-reply request with a source note
- **WHEN** `sendReply()` is called with a `note:{noteId}` channel
- **THEN** it SHALL create a note with `replyId` pointing to the original note

#### Scenario: Visibility inheritance
- **GIVEN** a reply to an existing note
- **WHEN** `buildReplyParams()` is called
- **THEN** it SHALL inherit the original note's visibility and, for `"specified"` visibility, set `visibleUserIds` to `[originalNote.userId]`

#### Scenario: Timeline post without reply
- **GIVEN** a send-reply request for `"timeline:self"` channel
- **WHEN** `sendReply()` is called
- **THEN** it SHALL create a new note without `replyId`

### Requirement: Misskey Username Format

The Misskey adapter SHALL format usernames as `@displayName` in conversation history.

#### Scenario: Username formatting in history
- **GIVEN** a Misskey note or chat message with user info
- **WHEN** converted to `PlatformMessage`
- **THEN** the `username` field SHALL be formatted as `@displayName` (using the user's display name or username)

### Requirement: Misskey Bot Message Filtering

The Misskey adapter SHALL filter out messages from bot accounts.

#### Scenario: Bot note filtering
- **GIVEN** a note from a user with `isBot: true`
- **WHEN** `shouldRespondToNote()` evaluates the note
- **THEN** it SHALL return `false` to prevent responding

#### Scenario: Bot chat message filtering
- **GIVEN** a chat message from a user with `isBot: true`
- **WHEN** `shouldRespondToChatMessage()` evaluates the message
- **THEN** it SHALL return `false` to prevent responding

### Requirement: Misskey Chat Message Support

The Misskey adapter SHALL support private chat messages via Misskey's chat API.

#### Scenario: Chat message sending
- **GIVEN** a channel ID in format `"chat:{userId}"`
- **WHEN** `sendReply()` is called
- **THEN** it SHALL send the message via `chat/messages/create-to-user` API endpoint

#### Scenario: Chat reaction
- **GIVEN** a chat message ID
- **WHEN** `addReaction()` is called with a `"chat:{userId}"` channel
- **THEN** it SHALL use `chat/messages/react` API instead of `notes/reactions/create`

### Requirement: Misskey Delete-and-Recreate Edit Strategy

The Misskey adapter SHALL implement message editing via a delete-and-recreate strategy since Misskey has no native edit API.

#### Scenario: Edit message
- **GIVEN** a previously sent note
- **WHEN** `editMessage()` is called
- **THEN** it SHALL delete the original note via `notes/delete`, create a new note with the updated content, set `replyId` to the original trigger note (not the deleted note), and return the new message ID

### Requirement: Misskey Fallback Chains for Fork Compatibility

The Misskey adapter SHALL implement API fallback chains for compatibility with Misskey forks, triggering a fallback only for endpoint-unavailable or fork-compatibility errors.

#### Scenario: Reply fetching fallback

- **GIVEN** a note thread assembly on a server where both endpoints exist
- **WHEN** fetching replies
- **THEN** it SHALL call `notes/replies` (direct replies only) first and use `notes/children` only as a fallback when `notes/replies` is unavailable

#### Scenario: Reply fetching fallback on missing endpoint only

- **GIVEN** a note thread assembly where `notes/replies` returns a no-such-endpoint error
- **WHEN** fetching replies
- **THEN** it SHALL fall back to `notes/children`, and if that endpoint is also unavailable, return an empty reply list

#### Scenario: Transient errors do not trigger fallback

- **GIVEN** a note thread assembly where the first reply endpoint fails with a rate-limit, `INVALID_PARAM`, or HTTP 5xx error
- **WHEN** fetching replies
- **THEN** the fallback endpoint SHALL NOT be tried and the failure SHALL NOT be reported as an empty reply list by the helper
- **AND** the note-thread fetch SHALL still return a thread assembled from the successfully fetched parts (e.g. ancestors and the current note), with the original error recorded in a warning log
- **AND** the overall `fetchRecentMessages` call SHALL NOT fail the session for this degraded thread

#### Scenario: Ancestor fetching fallback

- **GIVEN** a note thread assembly
- **WHEN** fetching ancestor notes
- **THEN** it SHALL try `notes/conversation` first, fall back to walking the `replyId` chain via `notes/show`, and apply the same endpoint-missing-only fallback trigger

#### Scenario: Fallback trigger restriction
- **GIVEN** a fetch failure that is not an endpoint-unavailable or fork-compatibility error
- **WHEN** the fetch helper decides whether to fall back
- **THEN** it SHALL NOT trigger a fallback for that failure

#### Scenario: Endpoint-unavailable errors trigger fallback
- **GIVEN** an HTTP 404 response or a `NO_SUCH_ENDPOINT`-class API error
- **WHEN** the fetch helper encounters the error
- **THEN** it SHALL fall back to the next endpoint in the chain

#### Scenario: Non-fallback errors propagate
- **GIVEN** a rate-limit, invalid-parameter, or transient server error (HTTP 5xx)
- **WHEN** the fetch helper encounters the error
- **THEN** it SHALL NOT swallow the error as "endpoint unavailable" and SHALL NOT silently degrade to a narrower endpoint
- **AND** the error SHALL propagate out of the fetch helper

#### Scenario: Degraded thread assembly
- **GIVEN** an error propagates out of the fetch helper during note-thread assembly
- **WHEN** the recent-messages fetch is assembled
- **THEN** it SHALL degrade to the thread parts it successfully fetched (logging the original error) rather than failing the entire fetch

### Requirement: Misskey Spontaneous Target Selection

The Misskey adapter SHALL support `misskey/timeline/self` as a spontaneous posting target in addition to account-based targets.

#### Scenario: Timeline self target
- **GIVEN** `misskey/timeline/self` in configured spontaneous channels
- **WHEN** `determineSpontaneousTarget()` is called
- **THEN** it SHALL include `"timeline:self"` as a valid target option

---

### Requirement: Cross-Platform Workspace Isolation

The system SHALL use `workspace_key = "{platform}/{user_id}"` to ensure cross-platform memory isolation.

#### Scenario: Same user on different platforms
- **GIVEN** a user with the same user ID on Discord and Misskey
- **WHEN** workspace keys are generated
- **THEN** they SHALL produce different workspace keys (`"discord/{id}"` vs `"misskey/{id}"`)

### Requirement: Error Resilience

Platform adapters SHALL wrap errors in `PlatformError` with appropriate `ErrorCode` values and SHALL NOT allow individual operation failures to crash the bot.

#### Scenario: Event handler error isolation
- **GIVEN** multiple event handlers registered
- **WHEN** one handler throws an error
- **THEN** the adapter SHALL log the error and continue invoking remaining handlers

#### Scenario: Optional method failure
- **GIVEN** an optional method like search or emoji fetch
- **WHEN** the operation fails
- **THEN** it SHALL return an empty result (empty array or undefined) rather than throwing

---

### Requirement: Event Router

The `EventRouter` SHALL route `NormalizedEvent` instances to registered handlers based on condition predicates, evaluated in registration order, with an optional default fallback handler.

#### Scenario: Condition-based routing
- **GIVEN** one or more routes registered via `addRoute(name, condition, handler)`
- **WHEN** `route(event)` is called
- **THEN** the system SHALL evaluate each route's condition in registration order and invoke the handler of the first matching route

#### Scenario: Default fallback handler
- **GIVEN** no route condition matches the event
- **AND** a default handler has been set via `setDefaultHandler()`
- **WHEN** `route(event)` is called
- **THEN** the system SHALL invoke the default handler

#### Scenario: No matching route and no default handler
- **GIVEN** no route condition matches and no default handler is set
- **WHEN** `route(event)` is called
- **THEN** the system SHALL log a warning and take no further action

#### Scenario: Route handler error isolation
- **GIVEN** a route handler throws an error
- **WHEN** the handler is invoked during routing
- **THEN** the system SHALL catch and log the error without propagating it to the caller

#### Scenario: Predefined condition helpers
- **GIVEN** the router's exported reusable `RouteCondition` factories
- **WHEN** a route condition is built with one of them
- **THEN** it SHALL match events as follows:
  - `isDmEvent` — matches events where `isDm` is `true`
  - `isGuildEvent` — matches events where `isDm` is `false` and `guildId` is truthy
  - `isPlatform(...platforms)` — matches events whose `platform` is in the given list
  - `containsKeyword(...keywords)` — matches events whose `content` contains any keyword (case-insensitive)
  - `allOf(...conditions)` — combines conditions with AND logic
  - `anyOf(...conditions)` — combines conditions with OR logic

#### Scenario: Registry connection
- **GIVEN** a `PlatformRegistry` instance
- **WHEN** `connectToRegistry(registry)` is called
- **THEN** the router SHALL subscribe to the registry's event stream via `registry.onEvent()` and route each incoming event

### Requirement: Misskey Request Parameter Conformance

All Misskey REST API requests issued by the Misskey adapter SHALL use only request parameter names defined by the Misskey endpoint specification. In particular, the `users/notes` request for the bot's own timeline SHALL use the spec parameter `withReplies` (not the nonexistent `includeReplies`) to exclude replies.

#### Scenario: Self timeline excludes replies via spec parameter

- **GIVEN** a fetch of recent messages for channel `timeline:self`
- **WHEN** the adapter calls `users/notes`
- **THEN** the request parameters SHALL include `withReplies: false`
- **AND** the request parameters SHALL NOT include `includeReplies`

#### Scenario: No other non-spec parameters

- **WHEN** the Misskey adapter builds request parameters for any Misskey REST endpoint
- **THEN** every parameter name sent SHALL be a parameter defined for that endpoint in the Misskey API specification

### Requirement: Misskey Limit Normalization at Adapter Boundary

The Misskey adapter SHALL normalize every `limit` value passed to Misskey REST endpoints that accept a `limit` parameter (`users/notes`, `notes/mentions`, `notes/children`, `notes/replies`, `notes/conversation`, `notes/search`, `chat/messages/user-timeline`) into the inclusive range `1..100` before issuing the request, so that no out-of-range limit reaches the server and no `INVALID_PARAM` error results from limit overflow.

#### Scenario: Oversized limit is clamped to 100

- **GIVEN** `fetchRecentMessages` is called with `limit = 250`
- **WHEN** the adapter issues any paginated Misskey request
- **THEN** the request's `limit` parameter SHALL be `100`
- **AND** the request SHALL NOT fail with `INVALID_PARAM`

#### Scenario: Non-positive limit is clamped to 1

- **GIVEN** `fetchRecentMessages` is called with `limit = 0` or a negative value
- **WHEN** the adapter issues any paginated Misskey request
- **THEN** the request's `limit` parameter SHALL be `1`

#### Scenario: In-range limit passes through unchanged

- **GIVEN** `fetchRecentMessages` is called with `limit = 20`
- **WHEN** the adapter issues any paginated Misskey request
- **THEN** the request's `limit` parameter SHALL be `20`

### Requirement: Misskey Note Reaction Verification

When the Misskey adapter adds a reaction to a note via `notes/reactions/create`, it SHALL verify the stored result by reading the note back with `notes/show` and inspecting the bot's own reaction (`myReaction`), and report the outcome via `success`, an optional `storedReaction`, and an optional `verified` flag.

#### Scenario: Reaction stored as requested

- **GIVEN** a `react-message` request for a note channel with emoji `:misskey_emoji:`
- **WHEN** `notes/show` afterwards reports the bot's `myReaction` as `:misskey_emoji:`
- **THEN** the result SHALL have `success: true` and `storedReaction` `:misskey_emoji:`

#### Scenario: Server stored a fallback reaction

- **GIVEN** a `react-message` request with emoji `:restricted_emoji:` for which the server's reaction policy accepts the request but stores a different reaction
- **WHEN** `notes/show` afterwards reports the bot's `myReaction` as a different value
- **THEN** the result SHALL have `success: true` and `storedReaction` set to the actually-stored reaction, and SHALL NOT claim `:restricted_emoji:` was applied

#### Scenario: Verification readback fails

- **GIVEN** a note reaction whose POST succeeded but whose `notes/show` readback then fails
- **WHEN** the adapter returns the reaction result
- **THEN** the result SHALL have `success: true` and `verified: false`
- **AND** the result SHALL NOT present `:requested_emoji:` as a confirmed-applied reaction

#### Scenario: Policy downgrade is not a call failure
- **GIVEN** a reaction POST that succeeds but whose `notes/show` readback reports a different stored reaction
- **WHEN** the adapter returns the reaction result
- **THEN** the result SHALL always have `success: true` (a policy downgrade is not a call failure)
- **AND** the result SHALL NOT claim the requested emoji was applied when `storedReaction` differs from the requested emoji

#### Scenario: Unverified result does not claim the emoji
- **GIVEN** a reaction result where `verified` is `false`
- **WHEN** the adapter returns the reaction result
- **THEN** the result SHALL NOT present the requested emoji as confirmed-applied

### Requirement: Misskey Emoji Reaction-Availability Metadata

When fetching custom emojis, the Misskey adapter SHALL preserve the reaction-availability fields returned by the `emojis` endpoint — `isSensitive`, `localOnly`, and `roleIdsThatCanBeUsedThisEmojiAsReaction` — on its emoji representation, so downstream consumers can distinguish emojis carrying reaction restrictions from universally usable ones.

#### Scenario: Sensitive emoji flagged

- **GIVEN** an instance whose `emojis` response includes an emoji with `isSensitive: true`
- **WHEN** the adapter returns the emoji list
- **THEN** that emoji's entry SHALL carry the sensitive flag indicating it may not be usable as a reaction in all contexts

#### Scenario: Role-restricted emoji flagged

- **GIVEN** an emoji whose `roleIdsThatCanBeUsedThisEmojiAsReaction` is a non-empty array
- **WHEN** the adapter returns the emoji list
- **THEN** that emoji's entry SHALL carry the role-restriction metadata

### Requirement: Misskey One-Hop Quoted Note Reference

For a Misskey note with its own text or files and a quote relationship, the system SHALL preserve the immediately quoted source as a typed `quotedNote` reference.

#### Scenario: Embedded source needs no request
- **GIVEN** an eligible quote-renote with a valid complete embedded source, no reply parent and an article URL in source text
- **WHEN** the trigger or retained history entry is converted
- **THEN** source text, article URL, source identity and author SHALL be present in `quotedNote`
- **AND** zero additional source requests SHALL be issued

#### Scenario: Remote provenance remains distinct
- **GIVEN** the quoted source has a local instance id and a different remote source URI and author host
- **WHEN** the quote is represented
- **THEN** the local source id SHALL remain distinct from the remote URL and author handle
- **AND** non-HTTP(S) source URLs SHALL be omitted

#### Scenario: Nested quote is not expanded
- **GIVEN** the immediate source itself quotes another note
- **WHEN** quote context is created
- **THEN** only the immediate source's own body and files SHALL be represented
- **AND** no nested quote reference or recursive lookup SHALL be added

#### Scenario: Empty and attachment-only source
- **GIVEN** a source with valid id and author but null text
- **WHEN** it is converted with files or without files
- **THEN** the available reference SHALL have empty content and preserve any supplied files
- **AND** empty content alone SHALL NOT classify a valid source as unavailable

#### Scenario: Pure renote and ordinary behavior unchanged
- **GIVEN** a pure renote with no outer text or files, or an ordinary message without a quote
- **WHEN** it is evaluated and converted
- **THEN** existing trigger/filter behavior SHALL be unchanged
- **AND** no quote-driven source lookup, source-driven mention eligibility or additional quote reference SHALL be introduced

#### Scenario: Available reference content
- **GIVEN** an available quoted source
- **WHEN** the quote is represented as `quotedNote`
- **THEN** the reference SHALL contain source note id, original author identity and username with remote host when supplied, optional display name, source text and optional source attachments, plus a source HTTP(S) URL when available or derivable from the configured instance

#### Scenario: Unavailable reference content
- **GIVEN** a quoted source that is unavailable
- **WHEN** the quote is represented
- **THEN** the reference SHALL contain the known source id and a finite status reason without invented source content

#### Scenario: Missing quote data leaves quotedNote absent
- **GIVEN** an ordinary note, Discord message, or Misskey chat with no actual quoted source
- **WHEN** the message is normalized
- **THEN** `quotedNote` SHALL be absent

#### Scenario: Outer bot-mention removal preserves source text
- **GIVEN** a quoted source whose text would be affected by outer bot-mention removal
- **WHEN** the source text is represented
- **THEN** the source text SHALL remain unchanged by the outer bot-mention removal

### Requirement: Bounded Nonfatal Misskey Quote Resolution

When an eligible retained note has an authoritative source id without usable embedded data, the system SHALL attempt source resolution through the configured Misskey instance only, bounded by an enrichment budget and nonfatal on failure.

#### Scenario: Source-id-only note is hydrated
- **GIVEN** a quote contains a source id but no embedded source
- **WHEN** a source lookup succeeds with matching id and valid author
- **THEN** the trigger/history reference SHALL contain the retrieved source content
- **AND** the lookup SHALL target the configured instance with the source id, without fetching any supplied source or article URL

#### Scenario: Shared source is requested once
- **GIVEN** retained history contains multiple quotes of the same missing source and other notes excluded by the history limit
- **WHEN** enrichment occurs
- **THEN** at most one lookup SHALL occur for that retained source, including when it fails
- **AND** excluded notes SHALL cause no source lookups

#### Scenario: Lookup failure is nonfatal
- **WHEN** a source lookup returns missing, inaccessible, rate-limited, server-error or malformed data
- **THEN** the outer message and its own attachments SHALL still be returned
- **AND** the quote SHALL carry an unavailable reason without fabricated text, retries or alternate-endpoint requests

#### Scenario: Deadline bounds the whole operation
- **GIVEN** several retained quotes lack embedded sources and a lookup remains pending
- **WHEN** the five-second cumulative enrichment deadline expires
- **THEN** the pending HTTP operation SHALL be aborted and marked unavailable with reason `timeout`
- **AND** remaining unattempted sources SHALL have reason `budget_exhausted`
- **AND** embedded quotes and outer messages SHALL remain available

#### Scenario: Conflicting identity never becomes source content
- **GIVEN** embedded or fetched source id conflicts with the authoritative source id, or required author identity is absent
- **WHEN** source data is evaluated
- **THEN** the invalid data SHALL NOT become an available reference
- **AND** at most one authoritative-id lookup SHALL be attempted for unusable embedded data; invalid lookup output SHALL yield `invalid_source`

#### Scenario: Enrichment bounded by deadline and request count
- **GIVEN** several retained notes lack usable embedded source data
- **WHEN** enrichment runs for an event or history/search invocation
- **THEN** it SHALL use a cumulative five-second deadline, at most one request per distinct missing source id, invocation-local reuse of success/failure results, and no retries
- **AND** the active request SHALL be aborted on timeout

#### Scenario: History enrichment scope
- **GIVEN** retained history messages
- **WHEN** history enrichment occurs
- **THEN** it SHALL apply only to retained outer messages after existing retrieval limits

#### Scenario: Unavailable outcomes are distinguished
- **GIVEN** a source that remains unresolved
- **WHEN** the unavailable outcome is reported
- **THEN** it SHALL distinguish unattempted/not-loaded, lookup failure, timeout, exhausted enrichment budget, and invalid source

#### Scenario: Optional enrichment failure preserves context
- **GIVEN** an optional source lookup fails
- **WHEN** the related message is returned
- **THEN** the outer message and other successful context SHALL be preserved

### Requirement: Threaded private email adapter

Permitted email requests SHALL normalize as private events and receive ordinary replies and file mail in their owner-bound thread addressed only to the verified original sender.

#### Scenario: Threaded reply smoke

- **WHEN** valid source is loaded and adapter replies through local services
- **THEN** In-Reply-To and References preserve thread and SMTP recipient is the verified sender

### Requirement: Unsupported actions are explicit

Email SHALL advertise unsupported editing/reactions/typing and SHALL NOT emulate editing by sending another message.

#### Scenario: Edit delivered email

- **WHEN** edit-reply targets email
- **THEN** explicit unsupported result is returned and zero SMTP transactions occur

### Requirement: Complete file delivery result

Email file sending SHALL use existing count/aggregate-size limits and report submission state without claiming partial or recipient delivery success.

#### Scenario: Batch too large

- **WHEN** file count or total bytes exceed configured send-file limits
- **THEN** the entire request fails before construction or SMTP
