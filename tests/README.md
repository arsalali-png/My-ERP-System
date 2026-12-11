# Test suite

Jest + Supertest against a real, in-memory MongoDB. No mocks of the database:
every test exercises genuine Mongoose models, genuine BSON serialisation and
genuine transactions.

## Running

```bash
npm install
npm test
```

## Layout

| File | Covers |
|---|---|
| `auth.test.js` | Login, bcrypt storage, JWT issuing/validation, expiry, throttling, password rotation |
| `rbac.test.js` | The full rights matrix, forged/tampered tokens, separation of duties |
| `crud.test.js` | Every collection: happy paths, validation, REST aliases, multi-tenant scoping |
| `transaction.test.js` | Atomic gate-pass acceptance: commit, rollback, idempotency, concurrency |
| `helpers.js` | Boots an isolated replica set + fixtures + authenticated agents |

## Why a replica set

`tests/helpers.js` starts `MongoMemoryReplSet`, not a standalone mongod.
Multi-document transactions are only supported on a replica set, and the gate
accept endpoint depends on them.

## Isolation

Every test file boots its **own** in-memory database in `beforeAll` and destroys
it in `afterAll`, so files cannot see each other's data. `clearDatabase()` wipes
collections between individual tests.

## Known environment issue

If every test fails with:

```
MongooseServerSelectionError: Missing required sub-document 'driver' in the client metadata document
```

the local `mongodb-memory-server` default (MongoDB **8.2.x**) is rejecting the
node driver inside Jest's VM sandbox. The same code connects fine in plain Node,
so this is a tooling incompatibility, not an application bug.

Pin the long-term-support line to work around it (~600 MB, downloaded once):

```bash
MONGOMS_VERSION=7.0.14 npm test          # macOS / Linux
$env:MONGOMS_VERSION='7.0.14'; npm test  # Windows PowerShell
```

The same consideration applies to the application itself: **production MongoDB
must run as a replica set**, otherwise `PUT /api/v1/gate/inward/:id/accept`
returns 503 with an explanatory message rather than silently degrading to a
non-atomic write.