# Contributing

## Running the checks

```bash
pnpm install
pnpm test             # SQLite
pnpm test:mongo       # in-memory replica set, or the server in DATABASE_URI
pnpm test:postgres    # needs DATABASE_URI
pnpm typecheck && pnpm lint
pnpm knip             # unused files, exports and dependencies
pnpm test:pack        # build, pack and import every published export
```

Local servers for the last two:

```bash
docker run -d --name tx-postgres -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55432:5432 postgres:16
DATABASE_URI=postgres://postgres:postgres@127.0.0.1:55432/postgres pnpm test:postgres

# The member address must be the one the tests connect to, hence the same port inside and out.
docker run -d --name tx-mongo --ulimit nofile=64000 -p 127.0.0.1:57017:57017 mongo:7 --replSet rs0 --bind_ip_all --port 57017
docker exec tx-mongo mongosh --port 57017 --quiet --eval 'rs.initiate({ _id: "rs0", members: [{ _id: 0, host: "127.0.0.1:57017" }] })'
DATABASE_URI='mongodb://127.0.0.1:57017/?replicaSet=rs0' pnpm test:mongo
```

Two more setups that CI runs:

```bash
# tests/standalone.spec.ts runs when this names a MongoDB server that is not a replica
# set, and is skipped otherwise. It can be combined with any DATABASE_ADAPTER.
docker run -d --name tx-mongo-standalone -p 127.0.0.1:57018:27017 mongo:7
STANDALONE_MONGODB_URI='mongodb://127.0.0.1:57018/' pnpm test

# The whole Postgres run on a server where backslashes in string literals are escapes.
# One group of tests in tests/sql.spec.ts turns the setting off for its own connections
# on any server.
docker exec tx-postgres psql -U postgres -c 'ALTER SYSTEM SET standard_conforming_strings = off' -c 'SELECT pg_reload_conf()'
```

Remove the containers when you are done: `docker rm -f tx-postgres tx-mongo tx-mongo-standalone`.

## Documentation style

Write the README, the pages in `docs/` and code comments by [DOCS-STYLE.md](https://github.com/xtr-dev/.github/blob/main/DOCS-STYLE.md), the writing rule for all xtr-dev plugins. Run its checklist before you merge a documentation change and before every release.

## Pull requests and releases

Give a pull request a conventional-commit title (`fix: …`, `feat: …`, `docs: …`) and do not change the version in `package.json`. Releases are cut with the manual "Release" workflow, which derives the version and `CHANGELOG.md` from the titles of merged pull requests.
