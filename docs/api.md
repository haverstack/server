# API Reference

All routes are prefixed by the base URL. Requests are authenticated with a `Bearer` token in the `Authorization` header.

A query param or JSON body key an endpoint doesn't define is refused with `400` rather than ignored, and a boolean param takes only `true` or `false`.

**Authentication is this server's; permission is core's.** A route that needs a session answers `401` without one. A `401` that refuses the session — a missing or invalid bearer token, or a [delegation chain](#signed-delegations) that no longer holds — has no body. The one exception is a delegation chain at [`POST /identity/succeed`](#identity-succession), which answers it with `invalid_delegation`. Every request is then served through the session's `ScopedStack`, whose refusals are the `403`s and `404`s below.

- **A body is validated before permission is decided**, so a malformed one is `400` or `422` whoever sends it.
- **`GET /changes` subscribes before its stream opens**, so a refused subscription is an ordinary error response.
- **This server's own surfaces are the one exception**: token management and the owner's review of install requests. No `StackClient` verb serves them, so they ask core whether the session is the owner acting alone, and refuse before reading a body. A delegated session whose chain no longer holds gets the `401` there too.

## Discovery

| Method | Path                 | Auth | Description                     |
| ------ | -------------------- | ---- | ------------------------------- |
| GET    | `/.well-known/stack` | None | Stack metadata and capabilities |
| GET    | `/health`            | None | Liveness check                  |

`GET /.well-known/stack` returns:

```json
{
  "version": "1.0",
  "ownerEntityId": "did:key:z6Mk...",
  "capabilities": {
    "filter": { "content": "path", "contentPresent": true, "contentByType": true, "search": true },
    "sort": {
      "fields": ["createdAt", "updatedAt", "version"],
      "contentField": true,
      "contentFieldByType": true
    },
    "limits": { "attachmentBytes": 52428800, "contentBytes": 1048576 }
  },
  "auth": { "methods": ["did-challenge"], "delegations": ["ucan/dlg@1.0.0"] },
  "changes": { "transports": ["sse"], "resume": true, "records": true },
  "installs": { "requests": true },
  "blobs": { "list": true },
  "head": { "read": true }
}
```

`version` is the wire protocol's own `MAJOR.MINOR` version (from `@haverstack/wire-types`' `WIRE_PROTOCOL_VERSION`), not this server's software version — a client refuses to `open()` a server whose major differs from its own; a minor difference is never a refusal in either direction. `capabilities.limits.attachmentBytes` and `contentBytes` are this server's own enforced ceilings (413 past either), letting a client pre-check and get a typed error instead of burning a round trip. `auth.methods` and `auth.delegations` are always present — this server always implements the DID challenge-response handshake described below, and always accepts a [signed delegation](#signed-delegations) with it, in the format `delegations` names.

`changes` is a top-level field, not part of `capabilities` — a client checks it and fails locally at `open()` rather than discovering a missing feed as a 404 partway through a connection. `transports` lists what it speaks (`sse` is the only one this version defines); `resume` is `true` — `GET /changes` mints and honors resume cursors; `records` is `true` because `GET /changes` already honors `?include=record` unconditionally. Both `resume` and `records` false is also a fully conformant response for a server that doesn't implement either — see [Change feed](#change-feed) below.

`installs: { requests: true }` is always present — this server always takes [install requests](#installs). So are `blobs: { list: true }` and `head: { read: true }`: this server always serves [`GET /blobs` and `GET /head`](#copying-a-stack-out), which is what lets the owner copy the stack out.

`capabilities.filter.content` is `"path"`, spread through from the underlying sqlite adapter: a `content` filter key may be a dot-separated path (`"profile.email"`), not just a top-level field — see [Content filter keys](#content-filter-keys) below. `capabilities` and its shape are defined by `@haverstack/core`'s `StackCapabilities`; see core's `wire-format.md` § Discovery for the normative reach ladder and field-by-field meaning.

## Authentication

| Method | Path              | Auth | Description                               |
| ------ | ----------------- | ---- | ----------------------------------------- |
| POST   | `/auth/challenge` | None | Request a nonce to prove control of a DID |
| POST   | `/auth/token`     | None | Redeem a signed nonce for a bearer token  |

Both endpoints are unauthenticated — they're how a token is earned in the first place. This is the DID challenge-response handshake: a client proves it holds the private key behind a `did:key` DID, and the server issues a bearer token for that DID without any out-of-band secret handoff. With a signed delegation, the token acts for the identity that signed it. `POST /tokens` (owner-only, see [Entity & Tokens](#entity--tokens)) remains as the owner's separate escape hatch for admin-issued and delegated tokens.

```
POST /auth/challenge   { "did": "did:key:z6Mk..." }
                     → { "nonce": "k7Qm2ZxRt9vLbNc4Hy8Wf3", "expiresAt": "2024-06-15T12:05:00.000Z" }

POST /auth/token       { "did": "...", "nonce": "...", "signature": "..." }
                     → { "token": "...", "expiresAt": "...", "principalId": "...", "subjectId": "..." }

POST /auth/token       { "did": "...", "nonce": "...", "signature": "...", "delegationChain": ["glhA..."] }
                     → { "token": "...", "expiresAt": "...", "principalId": "<did>", "subjectId": "<chain's subject>" }
```

`signature` is base64url. What gets signed is not the nonce alone but a domain-separated payload built by `buildAuthChallengePayload()` in `@haverstack/core/wire` — `haverstack-auth-v1\n<origin>\n<did>\n<nonce>` — where `<origin>` is this server's own configured public origin (`BASE_URL`), never a request header. Binding the origin into the signed payload is what stops a signature obtained for one server from being redeemed at another. `verifyAuthChallenge()` verifies it server-side; a client uses `signAuthChallenge()` / `didCredentialFromKeypair()` from the same module so both sides build the identical payload.

Without `delegationChain`, `principalId` and `subjectId` in the response are both `did`: proving key possession proves the principal and says nothing about whom that key may act for. A request body cannot name a subject.

`delegationChain` is a [UCAN chain](#signed-delegations) from a subject to `did`, as base64url envelopes, root first. The nonce is redeemed and the signature verified first, then the chain is verified. The token's `principalId` is `did`, its `subjectId` is the chain's subject, and the chain is stored with it and checked again on every request. A chain that does not decode, or that core refuses — not addressed to `did`, expired, revoked and so on — is answered `401` `invalid_delegation` and issues no token. It spends the nonce, as every redemption attempt does. A `delegationChain` that is not a non-empty array of base64url strings is `422`. The whole request is subject to the JSON body limit (`capabilities.limits.contentBytes`).

A token request is accepted from a `did:key` holding an Ed25519, P-256 or secp256k1 key, the same keys a delegation can be addressed to and signed by. Ed25519 signatures are strict RFC 8032; P-256 and secp256k1 signatures are the 64-byte compact form with low-S, over SHA-256. Web Crypto's ECDSA output can have a high S, so a client signing with it must normalize first. Any other DID method, a DID with a fragment, and a `did:key` longer than 128 characters are refused with `invalid_did`. So is a chain with a longer issuer, as `invalid_delegation`.

Handshake-issued tokens carry the label `did-challenge`, or `did-delegation` when issued on a chain, and a 7-day expiry either way; a chain that expires sooner ends the session then. The labels are what make them distinguishable in `GET /tokens` from tokens the owner minted deliberately, and from a subject the owner asserted out of band via `POST /tokens`' `subjectId`. `GET /tokens` never returns a chain. Expired tokens are reclaimed periodically rather than accumulating.

### Auth errors

Auth failures use their own vocabulary, deliberately outside the `WireErrorCode` taxonomy used elsewhere in this document — no Stack operation has begun yet, so none of these is a `StackError`:

| Code                 | Status | Meaning                                               | Retryable |
| -------------------- | ------ | ----------------------------------------------------- | --------- |
| `invalid_did`        | 400    | Not a `did:key` this server can verify                | No        |
| `unknown_nonce`      | 401    | Never issued, already spent, or issued to another DID | Yes       |
| `expired_nonce`      | 401    | Past `expiresAt`                                      | Yes       |
| `invalid_signature`  | 401    | Does not verify against the payload                   | No        |
| `invalid_delegation` | 401    | `delegationChain` won't decode or is refused          | No        |

The retryable column is why these carry a `code` at all rather than being bodyless 401s, as a refused session is: a stale or unknown nonce means re-run the handshake once from `POST /auth/challenge`; a rejected signature will be rejected identically forever, so a client that retried it would loop. `unknown_nonce` deliberately does not distinguish "never issued" from "already spent" from "issued to a different DID" — the three differ only in what an attacker would learn.

## Identity succession

| Method | Path                | Auth     | Description                                            |
| ------ | ------------------- | -------- | ------------------------------------------------------ |
| POST   | `/identity/succeed` | Required | Record that the session's identity follows another one |

An identity replaces its key by naming a new identity that follows it, on the strength of a commitment it signed and recorded beforehand. **A succession is permanent**: there is no endpoint to undo or change one, not even for the owner, an identity is succeeded only once, and the new identity can never commit to a successor of its own. The model is core's [Identity § Succession](https://github.com/haverstack/core/blob/main/docs/spec/identity.md#succession).

### Recording a commitment in advance

The commitment is signed by the current identity and names an offline key to be kept apart from it (`issueSuccessorCommitment()` in `@haverstack/ucan`). Its envelope, base64url-encoded, goes in the `successor` field of that identity's `_entity` card. Do this while the key is still safe: **a succession is refused unless the card already records the commitment its chain starts from.**

```
PATCH /entity/content   { "successor": "glhA..." }
```

That is the owner's card. Any other identity's card takes the same patch at `PATCH /records/:id/content`. `PATCH /entity/content` answers `404` when the owner has no card (`OWNER_NAME` creates one at startup).

Only the owner or the identity the card names may set `successor`, each acting alone. **It is set once**: a recorded `successor` can't be changed or removed, so check the key it names before sending it.

### Presenting the chain

When the old key is to be replaced, the offline key signs a succession naming the new DID (`issueSuccession()`). The new identity then gets a token for itself through the [handshake](#authentication), with no `delegationChain` there, and sends the chain under it:

```
POST /identity/succeed   { "delegationChain": ["glhA...", "glhA..."] }
                       → { "from": "did:key:z6Mk...", "to": "did:key:z6Mk..." }
```

`delegationChain` is `[commitment, succession]` as base64url envelopes, root first. The session's identity must be the one the chain names; no other standing is asked, and nobody else's will do, the owner's included. `APIAdapter.succeed()` sends this request.

Sending the same succession again answers the same `200`, even after its link has expired, so a client that lost the response retries. A retry also finishes anything an interrupted request left unmoved.

### What moves to the new identity

- **Ownership**, if the old identity owned the stack. Discovery reports the new owner from then on; see [After the owner is succeeded](./deployment.md#after-the-owner-is-succeeded).
- **Grants, record-level permissions and `member` or `admin` roster entries** naming the old DID.
- **Authorship, for access decisions.** The new identity has the author's access to what the old one wrote. `createdBy`, `updatedBy`, the journal and version history still name the old DID.

A card for the new DID is created from the old one if there is none, and the old card stays. Delegations the old identity issued stop working, so the new one issues them again. Tokens issued to the old DID still authenticate it, without the authority that moved.

### Responses

| Status | Code                 | When                                                                                                                                                                                                      |
| ------ | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 200    | —                    | The succession is recorded, now or by an earlier request                                                                                                                                                  |
| 400    | `bad_request`        | The body is not an object, lacks `delegationChain` or carries another key, or the request has a query param                                                                                               |
| 401    | none, and no body    | No bearer token, or an invalid one                                                                                                                                                                        |
| 401    | `invalid_delegation` | The chain won't decode or is refused: it does not validate, is not a succession, is outside its time bounds, has a revoked link or names another identity. So is a delegated session that no longer holds |
| 409    | `conflict`           | The chain contradicts the stack: no commitment recorded for the old identity, a different one recorded, or the old identity already succeeded by someone else, among others                               |
| 422    | `validation`         | `delegationChain` is not a non-empty array of base64url strings                                                                                                                                           |

The two `401`s call for different things: a new handshake may fix a refused session, but not a refused chain.

Discovery does not advertise this endpoint; it is always served.

## Records

| Method | Path                             | Auth     | Description                               |
| ------ | -------------------------------- | -------- | ----------------------------------------- |
| GET    | `/records`                       | Optional | Query records via URL params              |
| POST   | `/records/query`                 | Optional | Query records with content filters        |
| POST   | `/records`                       | Required | Create a record                           |
| GET    | `/records/:id`                   | Optional | Get a record by ID                        |
| PATCH  | `/records/:id/content`           | Required | Merge a content patch                     |
| PUT    | `/records/:id/parent`            | Required | Move into a container, or to the root     |
| PUT    | `/records/:id/unlisted`          | Required | Withhold from enumeration, or relist      |
| DELETE | `/records/:id`                   | Required | Soft-delete (or purge with `?purge=true`) |
| POST   | `/records/:id/undelete`          | Required | Reverse a soft delete                     |
| GET    | `/records/:id/permissions`       | Optional | Get permissions                           |
| POST   | `/records/:id/permissions`       | Required | Apply a list of permission edits          |
| PUT    | `/records/:id/permissions`       | Required | Replace the permission set                |
| GET    | `/records/:id/associations`      | Optional | List associations                         |
| POST   | `/records/:id/associations`      | Required | Apply a list of association edits         |
| PUT    | `/records/:id/associations`      | Required | Replace the association set               |
| GET    | `/records/:id/journal`           | Optional | Read the change journal                   |
| GET    | `/records/:id/versions`          | Optional | List version history                      |
| GET    | `/records/:id/versions/:version` | Optional | Get a specific version                    |
| POST   | `/records/:id/restore/:version`  | Required | Restore a previous version                |
| POST   | `/records/:id/migrate`           | Required | Change a record's typeId                  |

### One write endpoint per aspect

A record has five aspects — content, containment, listing, associations and permissions — and each has its own write endpoint, so no request can change more than its caller means to. Every one of them answers `200` with the record it produced, reads `If-Match` (see [Optimistic concurrency](#optimistic-concurrency)), and is refused with `409` on a soft-deleted record. Every body is parsed by core's parser for that endpoint (`@haverstack/core/wire`): a body that is not an object, carries a key the endpoint does not define, or lacks one it requires is `400`; a known field of the wrong type is `422`.

**Content.** `PATCH /records/:id/content` takes the bare patch — every key a content key — and merges it one level deep: an omitted field keeps its value, `null` removes one, and a nested object replaces rather than merges. A key the type does not declare is `422`, including one named like a native field (`parentId`, `typeId`), which is a content field of that name. It is the one aspect write that bumps `version` and snapshots. A patch the content already satisfies answers `200` having written nothing.

**Containment.** `PUT /records/:id/parent` takes `{ "parentId": "<id>" | null }` — a container, or `null` for the root. It needs write on the record and read on the destination. A malformed `parentId` (the empty string included) is `400`; one naming a record that does not exist, or a move that would make the record its own ancestor, is `409`. **Which of those a requester sees depends on who they are**: for anyone but the owner, a destination they cannot read and one that is not there are a single indistinguishable `403`, which is what stops the gate being an existence oracle.

**Listing.** `PUT /records/:id/unlisted` takes `{ "unlisted": true | false }` — see [Unlisted](#unlisted).

**Associations and permissions** each have two spellings: `POST` takes `{ "changes": [...] }`, a list of `{ "op": "add" | "remove", "association": <element> }` applied as one write, and `PUT` takes the whole set (`{ "associations": [...] }` or `{ "permissions": [...] }`) and replaces it. The edit spelling is what survives two clients editing one set at once; the set spelling states the whole of it. `repoint` is something the [journal](#journal) records, never something a caller sends, so it is `400`; an `add` naming an attachment the record already holds re-points it in place. See [Permissions](#permissions).

Only content bumps `version`. Containment, listing, associations and permissions each have an inverse of the same shape as the forward write, so none needs a snapshot to be recoverable: they leave `version` and `updatedAt` where they stand and write no version row. The [journal](#journal) carries what each of them moved.

**`permissions` and `associations` are separate aspects over one store.** A permission or `anyone` element sent to an association endpoint, or a data element sent to a permission endpoint, is `400` with code `bad_request`: the refusal says the caller named the wrong surface rather than sent a malformed value. Each endpoint replaces or edits only within its own aspect, so an app editing tags is never handed the ACL and cannot drop it.

A `relationship` association's `target` is a discriminated union naming which identifier space the value belongs to — a Record (in this Stack or another), an identity, or something outside the Stack entirely:

```json
{ "kind": "relationship", "label": "reply-to",      "target": { "kind": "record",   "recordId": "xyz789" } }
{ "kind": "relationship", "label": "author",        "target": { "kind": "entity",   "entityId": "did:key:z6Mk..." } }
{ "kind": "relationship", "label": "syndicated-to", "target": { "kind": "external", "ns": "atproto", "id": "at://..." } }
```

`GET /records/:id/associations` takes `?kind=` and `?label=`; an unrecognized `kind` is `400` rather than read as absent, which would answer with every kind. `GET /records/:id/associations` and `GET /records/:id/permissions` read the record as `GET /records/:id` does without `includeDeleted`, so a soft-deleted record answers `404` on both. Its tombstone, permissions included, is `GET /records/:id?includeDeleted=true`.

### History, restore and migrate

Version history and the [journal](#journal) require the same access a content write requires — a write-holder, or the owner — not plain read. A read-only requester gets `403`.

`GET /records/:id/versions` answers `{ "versions": [...], "cursor": ... }`, newest first, and takes `?limit=` and `?beforeVersion=` (exclusive). `cursor` is the `version` to send back as `beforeVersion`, and `null` once nothing older follows. This server caps a page at 500 versions; omitting `limit` reads the whole history by contract, so no default page size is supplied on the caller's behalf — the cap is announced through `cursor` instead, exactly as on the [journal](#journal). A `limit` of `0` is `400`.

**A snapshot carries content and the `typeId` it was read under, and nothing else.** No version has ever captured `parentId`, `unlistedAt`, `permissions` or `associations`, since none of those bumps a version, so `POST /records/:id/restore/:version` settles content and `typeId` alone: the record comes back in whatever container it is in now, listed however it is listed now, reachable by whoever reaches it now. Undoing a move is a `PUT .../parent` — the journal entry for the move is what names where it came from.

`POST /records/:id/migrate` is the only way a record's `typeId` changes after creation. Body is `{ toTypeId, content }`: `content` is the full post-migration content, computed client-side by the type's owning app; the server validates it against `toTypeId`'s schema before writing and leaves a pre-migration snapshot in version history. It is served to the stack owner acting alone, and to an [installed app](#installs) migrating within the families its install claims; anyone else gets `403` whatever grant or record-level permission they hold. Restoring a snapshot from another type family passes the same gate. An undefined `toTypeId` is `400`: there is no schema for the content to fail against.

### Create, undelete and optimistic concurrency

`POST /records/:id/undelete` reverses a soft delete and returns the record as it now stands (`deletedAt` absent). Idempotent — a second call on an already-active record returns the same result.

`POST /records` returns `200`, not `201` — the response is the created record, same shape as every other write. The body is the full record: `id` is client-minted (12 lowercase Crockford base-32 characters, no reserved `_` prefix — omit it to let the server generate one) and, when supplied, must encode a creation timestamp within the server's clock-skew tolerance; `version` is never accepted from the client — that, like `createdBy`/`updatedBy`, is always server-assigned. A duplicate `id` returns `409` with code `conflict`. A key no wire record carries is `400`.

`createdAt`/`updatedAt` are honored only from the stack owner acting alone (undelegated, authenticated as the owner) — the same tier that gates purge and `includeUnlisted`. From anyone else, both are dropped rather than forwarded: forwarding them would otherwise turn an ordinary grantee's create into a `403`, since a non-owner backdating attempt is refused outright rather than silently ignored. For an owner-acting-alone create: `updatedAt` defaults to `createdAt` (never to now), so a plain import doesn't fabricate an edit; `updatedAt` earlier than `createdAt` is a `422` validation error, including when `createdAt` itself defaulted to now; omitting `id` derives it from `createdAt` instead of the current time; supplying both `id` and `createdAt` checks them against each other under the same clock-skew tolerance. An owner's plain `id`-only create (no `createdAt`) is unaffected — it still gets the ordinary id-vs-now check. A malformed `createdAt`/`updatedAt` value returns `422` with code `validation`.

#### Optimistic concurrency

**Every write endpoint reads `If-Match: "<version>"` and always checks it** — the aspect writes above, `DELETE /records/:id`, `POST .../undelete`, `POST .../restore/:version`, `POST .../migrate` and `PATCH /entity/content`. That includes the writes that never move `version`: a precondition is a claim about the record as last read, not about what the write moves, which is what lets a publish widen access only over the content it reviewed. A mismatch returns `412` with code `version_conflict` and a `versionConflict: { recordId, expectedVersion, actualVersion }` payload, and changes nothing; omitting the header keeps last-writer-wins. A malformed value (not a bare, optionally quoted version — a weak comparator like `W/"5"` included) is `400`, not read as absent: a header sent to fence a write that silently degrades to unconditional last-writer-wins defeats the only thing it was sent to do.

### Query parameters

`GET /records` accepts, among others: `typeId`, `parentId`, `appId`, `createdBySubject`, `createdByPrincipal`, `tag`, `attachmentLabel`, `attachmentFileId`, `referencesFileId`, `relatedTo` (+ `relatedToStack`, `relatedToLabel`), `relatedToEntity` (+ `relatedToLabel`), `relatedToNs` (+ `relatedToId`, `relatedToLabel`), `search`, `createdBefore`/`createdAfter`, `updatedBefore`/`updatedAfter`, `includeDeleted`, `includeUnlisted`, `sort`/`sortContent`/`direction`, `limit`, `cursor`. `createdBySubject` filters by the record's author; `createdByPrincipal` by the principal behind that create, if delegated (see [Permissions](#permissions) below). Both are repeatable. `attachmentLabel` and `attachmentFileId` together match a single attachment association (either is valid alone); `referencesFileId` matches any record referencing the file, through an attachment association under any label or a top-level `file-ref` field. `baseId` (repeatable) matches every version of a type family. `includeUnlisted` is owner-only — see [Unlisted](#unlisted) below. `POST /records/query` accepts the same filters as a JSON body, plus `content` (field-equality), `contentPresent` (field-presence) and `contentByType` (a content predicate per `typeId`) filters, and `sort.contentFieldByType`. A query with no sort is `createdAt`, newest first; a named sort with no `direction` is ascending. Omitting `limit` returns one page of 50 records, never the whole result set — `cursor` is the only end-of-results signal — and a `limit` above 1000 is read as 1000. All three defaults are `Stack`'s, so this server applies none of its own.

Parsing and encoding these parameters is `@haverstack/core/wire`'s job, not this server's — `parseQueryParams`, `parseQueryBody`, and `parseChangeParams` there are the exact inverse of what `@haverstack/adapter-api` builds, and are the normative reference for every rule below. `docs/spec/wire-format.md` § Query parameters in `haverstack/core` documents the full parameter set and its edge cases; what follows here is a summary, kept for this server's own reference.

Both query endpoints' response envelope is `{ records, cursor }`. It carries no count of the whole match — every response has passed a permission boundary, so a count that ignores pagination would report how many records exist beyond what the requester may read. An empty `records` array with a non-null `cursor` is a valid response and does not mean the result set is exhausted — a low-visibility requester can see several empty pages before results appear, so `cursor: null` is the only end-of-results signal.

#### Relationship target filter (`relatedTo` family)

A relationship association's target names one of three scopes — a Record, an identity, or something outside the Stack — and the filter parameters mirror that:

| Parameter         | Scope        | Pairs with                                                  |
| ----------------- | ------------ | ----------------------------------------------------------- |
| `relatedTo`       | `record`     | `relatedToStack` (that Record's Stack URL, if not this one) |
| `relatedToEntity` | `entity`     | —                                                           |
| `relatedToNs`     | `external`   | `relatedToId` (omit to match the whole namespace)           |
| `relatedToLabel`  | any, or none | narrows any of the above; valid alone                       |

`relatedTo`, `relatedToEntity`, and `relatedToNs` name different, mutually exclusive scopes — mixing parameters from two of them is `400`. `relatedToStack` is only meaningful alongside `relatedTo`, and `relatedToId` only alongside `relatedToNs`; either appearing without its pair is `400`. Absence and emptiness are not the same thing: omitting `relatedToStack` means the target has no `stackUrl` (i.e. this Stack) and does _not_ match a target that carries one, while an _empty_ `relatedToStack` is `400` rather than being read as "local" or "any". The same holds for `relatedToId`: omit it to match the whole namespace; an empty value is `400`. A bare `relatedToLabel`, with none of the scope parameters, is valid and matches every target under that label. `filter.relatedTo` in the `POST /records/query` body carries the same rule as a `{ label?, target? }` object, `target` being `{ kind: 'record' | 'entity' | 'external', ... }`.

#### Content filter keys

`POST /records/query`'s `filter.content` matches content fields by exact value, keyed by field name. A key may be a dot-separated path (`"profile.email"`) to match a field nested inside an `object`-typed field — this server declares `capabilities.filter.content: "path"` in [Discovery](#discovery), so a multi-segment key is accepted rather than refused with `400`. An array anywhere along the path is matched element-wise. `filter.contentPresent` lists paths that must hold a value, the question an exact-match filter value can't ask.

### Soft delete and tombstones

`DELETE /records/:id` without `?purge=true` leaves a **tombstone**: the record continues to exist, but its `content` is projected as `{}` and `deletedAt` is set. `GET /records/:id` hides it unless called with `?includeDeleted=true`, as `GET /records` does — without the parameter a soft-deleted record answers `404`. The projection applies uniformly everywhere the record is served — `GET /records/:id?includeDeleted=true`, `GET`/`POST /records/query` with `includeDeleted`, the body a soft `DELETE` answers with, and a `removed`-kind change feed frame with `?include=record` — so a client sees the same emptied shape regardless of which route it came through. `GET /records/:id/versions` and `GET /records/:id/versions/:version` are the deliberate exception: version history is never tombstoned and continues to serve full content.

A soft-deleted record refuses further mutation: every aspect write and `POST .../restore/:version` return `409` with code `conflict` until `POST /records/:id/undelete` reverses the delete. `POST .../migrate` is exempt for the owner acting alone only: an [installed app](#installs) migrating a soft-deleted record gets the same `409`. The refusal comes after the read check, so a requester who cannot read the record still gets `404`. Version-history reads are unaffected.

**A purge answers `200` with the record it destroyed**, as it last stood, and `404` for a record that was not there. It is the one response that is not the record a write produced, because this write produces none: the attachment associations and `file-ref` fields in that body are the files the purge stranded, and the purge has just destroyed every other row naming them, so a client answered an empty body could not name the bytes it may now need to erase. A `purged` change-feed frame still carries nothing — that fans out to every subscriber, while this body goes only to the owner who authorized the purge.

## Journal

Every write that emits a change event also appends one entry to the record's journal — a second durable tier beside version history, holding what the change moved, who moved it, and the association deltas nothing else retains. A snapshot answers _what could be put back_; an entry answers _what happened_.

```
GET /records/:id/journal             — the log, oldest first
GET /records/:id/journal?afterSeq=4  — entries after seq 4, exclusive
GET /records/:id/journal?limit=50    — at most 50 entries
```

```json
{
  "entries": [
    {
      "seq": 2,
      "at": "2026-08-13T12:00:00.000Z",
      "kind": "changed",
      "ops": ["associate"],
      "version": 1,
      "typeId": "com.example/note@1",
      "actor": { "subjectId": "did:key:z6Mk..." },
      "associations": [
        {
          "op": "repoint",
          "association": {
            "kind": "attachment",
            "label": "avatar",
            "fileId": "abc123",
            "attachmentRecordId": "1hk153x00002"
          },
          "previous": {
            "kind": "attachment",
            "label": "avatar",
            "fileId": "abc123",
            "attachmentRecordId": "1hk153x00001"
          }
        }
      ]
    }
  ],
  "cursor": null
}
```

**`associations` is the field a client can get nowhere else.** Each element is a tagged edit — `add`, `repoint` or `remove` — and the two that displace something carry `previous` beside the thing that displaced it, so an inverse is read off one element rather than joined across two lists. It keeps what an add overwrote in place and what a removal took away, annotation included. The [change feed](#change-feed) reports only what is current, across two flat lists, and no snapshot carries associations at all.

**`seq` is the entry's own** — a dense integer from 1 per record, never the feed's opaque whole-stack cursor. No value crosses between them.

**`cursor` is the only end-of-log signal.** This server caps a page at 500 entries and reports the `seq` to send back as `afterSeq`; it is `null` once nothing follows. A page shorter than the `limit` asked for must not be read as an exhausted log. Omitting `limit` reads the whole log by contract, so no default page size is supplied on the caller's behalf — the cap is announced through `cursor` instead.

**`previousParentId` is the one field on any response where `null` is a value rather than an input spelling.** Absent means the entry is not a reparent; present and `null` means the record moved out of the root. Everywhere else the two collapse to absent, which here would lose which of them happened — and nothing else keeps a move's origin at all. `parentId`, which says where the record landed, follows the ordinary rule and is absent for the root.

**Gated on the mutate surface, exactly as the version endpoints are.** A write-holder, the owner, or the creator passes; a plain reader gets `403`. **Authority elements are omitted for a requester who may not reshare the record**: an entry's `ops` still carries `reshare`, so the response names that the ACL moved, but the `permission` and `anyone` elements are dropped and the `associations` field goes with them when nothing else is in it. Entries are never dropped, so `seq` stays dense.

A record the server does not have — never created, or purged — is `404`, never an empty log: a purge destroys the journal, and an empty log means "nothing changed" unconditionally. The 404-over-403 rule applies as everywhere, so a requester who cannot read the record gets `404` rather than the `403` above.

## Unlisted

`unlistedAt` is orthogonal to `permissions`: it says nothing about who may read a record, only whether it is enumerable. A record with `unlistedAt` set is still reachable by `GET /records/:id` for anyone who may already read it — unlisted withholds a record from enumeration, never from access.

```
PUT /records/:id/unlisted     body: { "unlisted": boolean }
```

Answers `200` with the updated record, carrying `unlistedAt` when `true` and absent when `false`. A listing transition is its own inverse, so it bumps no `version` and takes no snapshot — the [journal](#journal) is where it is recorded. Gated exactly like the permission endpoints: owner or creator, asked of both identities under delegation. A non-boolean value is `422`.

**`includeUnlisted` is owner-only.** `GET /records`, `POST /records/query`, and `GET /changes` all accept it (excluded by default, like `includeDeleted`), and all three refuse it with `403` for any requester but the owner acting alone — enumeration standing rests on nothing but ownership, so no grant or delegation carries it. On `GET /changes` the refusal happens before the SSE stream opens.

A `POST /records` body may carry `unlistedAt` to create the record already unlisted, so there is no window where it exists and is enumerable before a later write catches up — presence of the field is what matters; its value is not honored (`unlistedAt` on the response is stamped to the real create time, like `version`). This is **not** owner-only, unlike `createdAt`/`updatedAt`: it's gated the same way the `permissions` field is at create time — refused with `403` for a delegated app acting for anyone but the owner, but available to any other creator holding a create grant for the type.

### The feed transitions

`unlist` and `list` are change-feed ops (`unlist` maps to `kind: "removed"`, `list` to `kind: "changed"` — see [Change feed](#change-feed)). Only the `unlist` transition needs special-casing; every other row falls out of checking the record's current `unlistedAt` against the subscriber's `includeUnlisted`:

| Transition                   | Emits to a default subscriber? |
| ---------------------------- | :----------------------------: |
| Created unlisted             |               No               |
| Listed → unlisted (`unlist`) |            **Yes**             |
| Any change while unlisted    |               No               |
| Unlisted → listed (`list`)   |            **Yes**             |
| Hard delete while unlisted   |               No               |

## Change feed

| Method | Path       | Auth     | Description                                         |
| ------ | ---------- | -------- | --------------------------------------------------- |
| GET    | `/changes` | Optional | Live stream of record changes (`text/event-stream`) |

`GET /changes` opens a Server-Sent Events connection scoped exactly like `GET /records` — an authenticated requester sees what their session may read, an anonymous one sees only public records — via the same `canRead` predicate `get()`/`query()` answer with. Every connection gets a `ready` frame first, always, before anything else: it's what makes subscribe-then-query gap-free, since a client that awaits it before querying knows every later change reaches it as a frame.

This server mints resume cursors: `ready` carries the current head as `cursor`, and every `record` frame carries that same value as its SSE `id:`. A reconnect presenting `Last-Event-ID` (or the equivalent `?since=`) resumes from there — receiving exactly the changes it missed, never one it already has — or gets a `reset` frame naming why it can't: `cursor_expired` for a cursor this server no longer recognizes (its buffer aged out, or was minted for different query params — a cursor is self-describing, so a mismatch is detectable rather than silently resumed against the wrong stream), or `overflow` for a recognized buffer that has already dropped what a full resume would need. A cursor outside the base64url alphabet is refused locally as a `400`, before the connection ever opens, rather than answered with a `reset` — it isn't a value this server could ever have minted, so there's nothing to reconcile by resuming from it.

Resume is per-connection state, not global: each distinct (session, filter) pairing gets its own buffer — sessions holding different [delegation chains](#signed-delegations) never share one — retained for a bounded time and depth past the last connection using it — long enough for an ordinary reconnect, not indefinitely. A gap resumption can't close is exactly what `reset` exists for; a client's repair is the same either way — reconcile by querying `GET /records` / `POST /records/query`. A `purged` frame in a replayed backlog is never re-checked against current permissions (there is no record left to check, and the mutation-time decision is the only one that will ever exist); every other replayed frame is.

Query parameters, all optional and composable: `typeId` (repeatable, exact match as on `GET /records`), `baseId` (repeatable, the whole type family — so a type-version bump never orphans a subscription), `parentId` (`"null"` selects root records, same as `GET /records`), `createdBySubject` / `createdByPrincipal` (repeatable; the record's author, not who made the change), `kind` (repeatable: `created`, `changed`, `removed`, `purged`), `include=record` (attach the record as of the change; ignored for `kind=purged`), `includeUnlisted` (owner-only — see [Unlisted](#unlisted)). Filtering is exact, not advisory — a filtered connection never receives a frame it did not match, and an unrecognized `kind` or `include` value is a `400`. A `parentId` filter is the one place where matching and frame contents come apart, and a subscriber that reads the two as the same thing will misroute a move:

A `reparent` is matched against **both** containers the move concerns, so a subscription filtered on the origin learns the record left it — the record's post-change state alone would answer only for the destination. The frame carries the destination in `parentId`, as every frame carries the record's state at the moment of the change, so a subscriber compares it against its own filter to tell a departure from an arrival. Its `kind` is `changed`, not `removed`: the record is still there and still readable, only its container moved.

Every change (`event: record`) carries `kind`, `ops`, `recordId`, `typeId`, `version`, `updatedAt`, and — when known — `actor` (who made the change; never the record's own author, which is what `createdBySubject` filters on). `kind` is the coarse branch a handler can be complete on; `ops` names every aspect the write actually moved (`create`, `patch`, `associate`, `dissociate`, `reshare`, `reparent`, `migrate`, `restore`, `delete`, `undelete`, `purge`, `unlist`, `list`) for a consumer that distinguishes, say, a reshare from an edit. It is derived by diffing the record against its prior state rather than read off the request, so a write naming an aspect without moving it is never reported as moving it; it is never empty. Most ops bump no `version` — only `patch` and the whole-record transitions do — so a frame for one of the rest carries whatever `version`/`updatedAt` the record already held. `kind` resolves to the most conservative entry — anything carrying `unlist` is `removed`, because a subscriber holding the record still has to drop it. A frame whose `ops` include `associate` or `dissociate` carries `associationsAdded` / `associationsRemoved`, reporting what the call moved: an added association as it now stands, annotation included, and a removed one by identity only, since its annotation no longer describes anything current. Both report only what is true now — the [journal](#journal) is where an overwritten or removed annotation survives.

A `purged` frame — from a purge — carries none of `record`, `parentId`, or the record's own author, whatever the connection asked for: purge is the erasure primitive, and a frame naming what was destroyed is deliberately all that survives it.

A record this connection may not read produces no frame at all — not an empty or redacted one — the same reasoning that keeps a count of the whole match off the query envelope: the existence of a change is itself a disclosure.

`: keepalive` comment lines go out on an otherwise-idle connection periodically, same as any SSE comment — a conforming client ignores them. A connection whose bearer token is revoked or expires, or whose [delegation chain](#signed-delegations) no longer holds, is closed by the server rather than left delivering on stale authority; a reconnect gets a bodyless `401` before any stream opens. A connection opened with `OWNER_TOKEN` is likewise closed once a [succession](./deployment.md#after-the-owner-is-succeeded) changes the owner, so that reconnecting gets the new owner's view. So is any connection opened with `includeUnlisted` whose session is no longer the owner's, and reconnecting with it gets `403`. A change of owner also leaves every earlier cursor `cursor_expired`. A resume buffer whose subscription was refused is dropped, so a cursor into it gets `cursor_expired` if the chain holds again. A connection that falls too far behind (more in-flight frames than it's draining) is also closed rather than queued without bound — a client that can't tell it missed something can't repair it either, so the server disconnects instead of silently dropping a frame.

This server is single-process: `GET /changes` reports only writes made through this same process's `Stack`. A second process pointed at the same underlying storage would see nothing from this endpoint — worth knowing before running more than one instance against one stack.

## Types

| Method | Path         | Auth       | Description               |
| ------ | ------------ | ---------- | ------------------------- |
| GET    | `/types`     | None       | List all registered types |
| GET    | `/types/:id` | None       | Get a type by ID          |
| POST   | `/types`     | Owner only | Register a new type       |

`POST /types` takes a whole Type, as `GET /types/:id` returns one: `id`, `name`, `schema` and an optional `migratesFrom` are read, and `baseId`, `version`, `schemaHash` and `createdAt` are accepted and ignored, since `defineType()` derives or stamps each. Redefining an existing `id` with a non-additive schema is `409` with code `schema_drift`; a malformed schema is `422`.

## Attachments

| Method | Path                   | Auth       | Description                                                      |
| ------ | ---------------------- | ---------- | ---------------------------------------------------------------- |
| POST   | `/attachments`         | Required   | Store bytes and create the `_attachment@1` record in one request |
| GET    | `/attachments/:fileId` | Optional   | Download a file                                                  |
| DELETE | `/attachments/:fileId` | Owner only | Delete a file                                                    |
| POST   | `/attachments/gc`      | Owner only | Sweep and delete orphaned attachment bytes                       |

`POST /attachments` takes the raw bytes as the request body, `Content-Type` as the declared `mimeType` (defaults to `application/octet-stream`), an optional `Content-Disposition` header for the filename (`filename*` in UTF-8, preferred, or `filename`), and an optional `?appId=` query param. It returns the created `_attachment@1` record (`200`) — the same shape as `POST /records` — not a bare `fileId`. Requires a `create` grant on `_attachment@1`; anonymous requests get `401`, an authenticated requester with no grant gets `403`.

`GET /attachments/:fileId` resolves `Content-Type` from three sources, in order: the `?contentType` query param, extension inference from `?filename`, then the fileId's stored metadata (the first-recorded `_attachment@1` record's `mimeType`, by earliest `createdAt`). Whichever candidate wins is checked against a safe-list (`image/*` except `svg+xml`, `video/*`, `audio/*`, `application/pdf`, `text/plain`, `application/octet-stream`); anything else is served as `application/octet-stream` instead, regardless of which source produced it. When the candidate is forced this way, `Content-Disposition` is a bare `attachment` with no filename — Content-Type forcing alone doesn't stop a browser from sniffing the body back into the original type without both `nosniff` and a non-inline disposition. Otherwise it is `inline`, followed by the filename when there is one, as a quoted ASCII `filename` (other characters replaced by `_`) beside the exact name in `filename*`. The filename resolves as: `?filename` if given, else the requester's own `_attachment@1` record (by `createdBy.subjectId`), else the first-recorded record's. `X-Content-Type-Options: nosniff` is set on every response. For a non-owner requester, a missing fileId and one they simply can't access are indistinguishable — both return `403` (`401` if the requester is anonymous) — so a guessed fileId can't be used to probe whether specific bytes exist on the stack.

`POST /attachments/gc` sweeps for attachment bytes unreachable from any record — live or soft-deleted — and deletes both the bytes and their `_attachment@1` metadata. Body is `{ graceMs?, dryRun? }`, both optional: `graceMs` is how recently-uploaded an unreferenced file must be to survive collection (default 24 hours, covering the upload-then-associate window; `0` collects immediately), `dryRun` computes the result without deleting anything. Returns `{ deletedFileIds: [fileId...], reclaimedBytes }`. No built-in scheduling — invoke it directly, or drive it from an external cron; `dryRun` makes a probe-first workflow safe.

An `attachment` association (`{ kind: "attachment", label, fileId }`, added through `POST /records/:id/associations`) may carry an optional `attachmentRecordId`, naming the `_attachment` record whose upload established that particular reference — useful when several records share one `fileId` but each wants its own uploader's filename. The pointer annotates the reference rather than identifying it: association identity stays `(kind, label, fileId)`, so a `remove` edit matches without it, and re-associating with a different (or absent) `attachmentRecordId` re-points the existing association in place rather than adding a second one. `GET /attachments/:fileId` itself never resolves this pointer — a plain download names a fileId, not a reference — so a client holding the association resolves the filename itself (via `resolveReferencedAttachment()` from `@haverstack/core/wire`) and passes it as `?filename`.

## Copying a stack out

| Method | Path     | Auth       | Description                              |
| ------ | -------- | ---------- | ---------------------------------------- |
| GET    | `/blobs` | Owner only | List every blob the store holds          |
| GET    | `/head`  | Owner only | Where the store's writes currently stand |

Together with the record, history and type reads, these let the owner copy the whole stack out with `copyStack()` through `APIAdapter`, as from any other adapter. See core's [Portability § Copying a stack](https://github.com/haverstack/core/blob/main/docs/spec/portability.md#copying-a-stack).

`GET /blobs` answers `{ "blobs": [{ fileId, size, modifiedAt }], "cursor": ... }`, `fileId` ascending, every blob whether a Record names it or not. It takes `?afterFileId=` (exclusive) and `?limit=`. `cursor` is the `fileId` to send back as `afterFileId`, and `null` once nothing follows. This server caps a page at 500 blobs, announced through `cursor`, as on the [journal](#journal).

`GET /head` answers `{ "head": "..." }`, opaque and compared only for equality: two equal heads mean nothing was written between them. It is the head of the adapter every write goes through, so it moves on every Record, Type and blob write by any requester, and a restart starts a new one. Query workers only read, so they never move it.

Both are served to the owner acting alone — undelegated, as `POST /types` is — answering `401` without a token and `403` otherwise.

## Installs

| Method | Path                             | Auth       | Description                              |
| ------ | -------------------------------- | ---------- | ---------------------------------------- |
| POST   | `/installs`                      | Required   | Ask the owner to install an app manifest |
| GET    | `/installs/requests`             | Owner only | List install requests awaiting approval  |
| GET    | `/installs/requests/:id`         | Owner only | Review what approving a request changes  |
| POST   | `/installs/requests/:id/approve` | Owner only | Install the request's manifest           |
| DELETE | `/installs/requests/:id`         | Owner only | Decline a request                        |

An install has two halves. **The app's half** is `POST /installs`, pinned by core's wire contract: a key presents `{ "manifest": { appId, name, version?, types, requests } }` and answers `202 { "status": "pending" }` until the owner approves it for that key, then `200 { "status": "installed", "install": <_install record> }` once applying it would change nothing. Re-sending the same manifest is how an app checks; a changed manifest — an upgrade — is pending again. The key being installed is the session's principal, never named in the body, and a delegated session is `403`. A manifest defining a type outside the app's own namespace and the commons is `422`; a key whose `_app` card names a different `appId` is `409`.

**The owner's half** is this server's own: `/installs/requests`. A request is not an approval, so it lives beside the stack file rather than in it (`<DB_PATH>.installs`) and writes nothing into the owner's data. Each key holds at most one request; a request keeps its `id` while the key re-sends the same manifest and gets a new one when the manifest changes, so the id the owner reviewed always names what they reviewed. `GET /installs/requests/:id` returns the request with its current `plan` — the families it would claim, the type versions and grants it would add or remove, requests on families other apps own, and whether the key is new — computed afresh on each read, since it depends on the stack as it stands. Approving plans the stored manifest again and applies it (`Stack.planInstall()` then `installApp()`), answering `200` with `{ "status": "installed", "install": <_install record> }`, the body `POST /installs` answers the key with once the plan is empty. The review's `plan` carries a `fingerprint`, and approving takes it back as `{ "fingerprint": "..." }`: the manifest is applied only while it still plans to that fingerprint, so the owner approves exactly what they reviewed. A plan that has changed since — the install changing, a type being defined, the key being linked — is `409` with code `conflict` and installs nothing; review it again. A missing or non-string `fingerprint` is `422`. Declining drops the request (`204`). Approving or declining acts only on the request its id names: once the key sends a different manifest, the old id answers `404`. Manifests are compared as canonical JSON, so re-sending the same one with its keys in another order keeps the request's id. A request no one re-sends for 7 days is dropped.

## Roster and governance

| Method | Path          | Auth     | Description                            |
| ------ | ------------- | -------- | -------------------------------------- |
| GET    | `/roster`     | Optional | Get the stack's roster, a `_group`     |
| GET    | `/governance` | Optional | Read who changed the stack's governors |

A stack's **roster** is the one `_group` record that says who its members are. Members cannot read `_config`, so these endpoints are how they find the roster and what changed around it. See core's [Identity § The stack's own roster](https://github.com/haverstack/core/blob/main/docs/spec/identity.md#the-stacks-own-roster).

### Designating a roster

The owner, acting alone, patches `rosterId` on `_config`, naming a live `_group`:

```
PATCH /records/_config/content   body: { "rosterId": "1hk153x0000g" }
```

`{ "rosterId": null }` clears it. Anyone else gets `403`. The designated group cannot be deleted while `_config` names it.

**Designating a group gives nobody read access to it**, its members included. For members to see the roster, grant the group `read` on itself through [`POST /records/:id/permissions`](#permissions):

```json
{
  "changes": [
    {
      "op": "add",
      "association": {
        "kind": "permission",
        "label": "read",
        "grantee": { "kind": "group", "groupId": "1hk153x0000g", "role": "member" }
      }
    }
  ]
}
```

### `GET /roster`

Answers `200` with the designated record, as `GET /records/:id?includeDeleted=true` would. It answers `404` with code `not_found` both when no roster is designated and when the requester cannot read the one that is, with the same message, which names no ID. An anonymous request reads a roster that `anyone` may read.

### `GET /governance`

```
GET /governance               — the log, oldest first
GET /governance?after=WzE3…   — entries after an earlier page's cursor
GET /governance?limit=50      — at most 50 entries
```

Answers `{ "entries": [{ "recordId", "entry" }], "cursor": ... }`. Each `entry` is spelled as a [journal](#journal) entry, and `recordId` names the record whose journal holds it. Entries are whole, permission elements included.

`cursor` is opaque, sent back as `after`, and `null` once nothing follows. This server caps a page at 500 entries, so a page may be shorter than the `limit` asked for. A short page must not be read as the end of the log.

The owner acting alone sees every entry, and a member sees the entries from while they were a member. What the log covers is in core's [Journal § The governance log](https://github.com/haverstack/core/blob/main/docs/spec/journal.md#the-governance-log). No token is required; refusals are:

| Status | Code          | When                                                                                                        |
| ------ | ------------- | ----------------------------------------------------------------------------------------------------------- |
| `400`  | `bad_request` | A `limit` that is not a positive integer, or an `after` the server cannot decode                            |
| `403`  | `permission`  | An app acting for someone else; or a requester who was never a member and can read the roster               |
| `404`  | `not_found`   | No roster is designated; or the requester was never a member and cannot read it. The two answer identically |

## Entity & Tokens

| Method | Path              | Auth       | Description                           |
| ------ | ----------------- | ---------- | ------------------------------------- |
| GET    | `/entity`         | Required   | Get the owner entity record           |
| PATCH  | `/entity/content` | Required   | Merge a content patch into the record |
| GET    | `/tokens`         | Owner only | List API tokens                       |
| POST   | `/tokens`         | Owner only | Create an API token                   |
| DELETE | `/tokens/:id`     | Owner only | Revoke an API token                   |

`PATCH /entity/content` is an alias for `PATCH /records/:id/content` on the owner's entity record: the same bare patch, the same `If-Match` and the same write gate. A requester who cannot read the card gets `404`, as for a missing one, and one who reads it without write access gets `403`.

`POST /tokens` accepts `{ principalId?, subjectId?, label?, expiresAt? }` — the same `Actor` names the response and `GET /tokens` report. `principalId` is the token's principal (who authenticates), defaulting to the owner; `subjectId` optionally asserts a delegation — the subject the principal acts for. Both, when given, must be DIDs (`422` otherwise). The response always reports both: `{ id, token, principalId, subjectId, label, createdAt, expiresAt }`. Omitting `subjectId` issues an undelegated token, where `subjectId` equals `principalId`.

## Permissions

Records are private by default (readable only by the stack owner). A record's `permissions` field is a list of **authority associations** — the bit is the element's label, so granting and revoking are a plain add and remove:

```json
{ "kind": "permission", "label": "read",  "grantee": { "kind": "entity", "entityId": "did:key:..." } }
{ "kind": "permission", "label": "write", "grantee": { "kind": "group",   "groupId": "1hk153x0000g", "role": "member" } }
{ "kind": "anyone",     "label": "read" }
```

A group grantee always names a `role` — `member` is the wider set, `admin` the narrower, matching the roster labels where admin implies member. There is no absent-role spelling to fall back on. `anyone` spells reach to the world affirmatively and carries `read` or nothing, so no dropped field on a `permission` element can produce it.

```
GET  /records/:id/permissions   — read the set
POST /records/:id/permissions   — { "changes": [{ "op": "add" | "remove", "association": ... }] }
PUT  /records/:id/permissions   — { "permissions": [...] }; [] makes the record private
```

`POST` edits the set as one write — so granting `read` and `write` together never passes through a state holding only the `write` — and `PUT` replaces it. Editing is what survives two admins sharing one record at once. Both carry the **reshare gate** rather than the write bit: a write-holder who is neither owner nor creator gets `403`, because a write-holder who could grant would escalate to deciding who else reaches the record. Permission elements are associations, so neither endpoint bumps `version`; both check `If-Match` as every write does.

**Write implies read**, as a cross-element invariant over the set a write would produce. A body producing a set where some grantee holds `write` with no `read` beside it is `422` with code `validation` — here and anywhere else a request body carries `permissions` — so revoking a `read` while its `write` stands earns the same refusal. An `anyone` element satisfies it for every grantee: a world-readable record leaves no writer blind. `permissions: []` is an ordinary one-call write, since it names nothing at all.

Non-owner entities authenticate either via the DID challenge-response handshake above or with tokens issued by the owner via `POST /tokens`, and are subject to both record-level permissions and create-grant checks on write.

A type-level grant names its grantee affirmatively in `content.grantee`, in one of three tiers: `{ "kind": "entity", "entityId": ... }`, `{ "kind": "group", "groupId": ..., "role": "member" | "admin" }`, or `{ "kind": "authenticated" }`. The field is required, so no tier is reachable by omission — a body that lost it is `422` rather than stored as a grant to everyone. **`{ "kind": "authenticated" }` is a grant to the public**: it resolves for any authenticated entity, and since `POST /auth/challenge` lets anyone authenticate by generating a keypair, that means anyone who can reach the server — there is no vouching step in between. Name a DID unless you genuinely mean everyone. It is distinct from a record permission's `anyone`, which reaches an unauthenticated requester too.

### The grant surface

There is no `/grants` endpoint: a grant **is** a record of the system type `_grant@1`, so the record routes are its surface.

```
POST   /records                            — write a grant
GET    /records?typeId=_grant@1            — list them
DELETE /records/:id                        — withdraw one (soft delete)
POST   /records/:id/undelete               — put it back
```

A write is an ordinary `POST /records` whose `typeId` is `_grant@1` and whose content is `{ baseId, actions, grantee }`. `baseId` names a type family, so a grant reaches every version of it; a versioned value (`com.example/comment@1`) or a family a grant cannot target (`_grant`, `_config`, `_app`, `_install`, `_revocation`, `_succession`, `_charter`) is `422`:

```json
{
  "typeId": "_grant@1",
  "content": {
    "baseId": "com.example/comment",
    "actions": ["create", "read-own", "update-own", "delete-own"],
    "grantee": { "kind": "entity", "entityId": "did:key:..." }
  }
}
```

**Only the stack owner acting alone writes a grant.** No grant can confer it — `_grant` is among the families a grant cannot target — and no record-level `write` element reaches it either, so a delegated token is refused however the owner issued it. Editing an existing grant is refused on the same terms as minting a fresh one, since rewriting a grant's `actions`, `baseId` or `grantee` reaches the same escalation by another route. The fence covers every write verb, not merely the content one: every aspect write, `DELETE /records/:id`, `POST /records/:id/undelete` and `POST /records/:id/restore/:version` are all refused. A requester who can read the grant gets `403`; one who cannot gets `404`, per the disclosure rule above.

Writes to `_config` are likewise the owner's acting alone: anyone else gets `403`, including a requester who cannot read it.

Reads of a grant are not fenced: `GET /records/:id`, `GET /records/:id/versions` and `GET /records/:id/versions/:version` on a grant stay on their ordinary gates, so a write-holder can audit the grant they hold. History is the mutate surface, so a `read` element alone does not reach it.

**Listing is enumeration, so listing state applies.** A grant created with `unlistedAt` still confers — withholding a record from enumeration decides nothing about what it means — but it is excluded from `GET /records?typeId=_grant@1` like any other unlisted record. Pass `includeUnlisted=true` (owner only) to see every grant, which is what a "what have I granted" view needs: a grant that confers and cannot be found is the one state worth avoiding.

Withdrawal is a soft delete, and only deletion withdraws a grant. `DELETE /records/:id` takes effect on the next request — there is no authority cache to outlive it, on a query or a by-id read — and `POST /records/:id/undelete` restores it, the same recovery any other accidental delete has.

### Principal and subject

A token names two identities: the **principal**, who authenticated (governs authority — grant lookups, the reshare gate), and the **subject**, who the principal acts for (governs attribution — `record.createdBy.subjectId` on writes, `-own` matching). They're equal unless the token was issued with a distinct `subjectId`: by the owner via `POST /tokens`, or at [the handshake](#authentication) on a [signed delegation](#signed-delegations). A delegated write stamps both into `createdBy` (and `updatedBy`): `subjectId` is the subject, and `principalId` is present when the two differ. `GET /records` and `POST /records/query` can filter on either via `createdBySubject`/`createdByPrincipal`. Effective authority under delegation is the intersection of both parties' grants — a delegated app can't act beyond what the subject itself also permits.

### Signed delegations

A token may carry a signed delegation: a UCAN chain by which a subject authorizes an app to act for them with their own signature. The server verifies it with `@haverstack/ucan`, for `did:key` identities only, and core checks it on every operation, so expiry and revocation take effect at once. The session reaches what the principal and the subject are both granted, the delegation counting on the principal's side. An app earns such a token by sending the chain as `delegationChain` to [`POST /auth/token`](#authentication), and discovery lists the accepted format, `ucan/dlg@1.0.0`, in `auth.delegations`. See core's [Access control § Signed delegations](https://github.com/haverstack/core/blob/main/docs/spec/access-control.md#signed-delegations).

Once a chain no longer holds — expired, revoked, or otherwise refused by core — every request on its token answers a bodyless `401`, except [`POST /identity/succeed`](#identity-succession), which answers `invalid_delegation`.

#### Revoking a delegation

The owner revokes a delegation by writing a `_revocation@1` record naming the CID of any link in its chain. Revoking a link cuts off everything delegated from it. There is no separate endpoint:

```
POST /records   { "typeId": "_revocation@1", "content": { "cid": "zdpu..." } }
```

A link's CID is what `issueDelegation()` returns as `cid`, and what `Stack.verifyDelegationChain()` reports in `cids`. Only the owner acting alone can write the record; someone who signed a delegation and wants it withdrawn asks the owner. It takes effect on the next request, and an open `GET /changes` connection closes. To lift a revocation, delete every `_revocation` record naming that CID (`DELETE /records/:id`). See core's [Access control § Revoking a delegation](https://github.com/haverstack/core/blob/main/docs/spec/access-control.md#revoking-a-delegation).
