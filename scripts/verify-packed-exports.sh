#!/bin/sh

# Packs the package, unpacks the tarball into an empty ESM project and imports every
# subpath in the published `exports` map, so an export that points at a file missing
# from the tarball fails here instead of in a consumer's build.

set -eu

repository_directory="$(pwd)"
consumer_directory="$(mktemp -d -t payload-tx-esm-XXXXXX)"
trap 'rm -rf "$consumer_directory"' EXIT

package_tarball="$(pnpm pack --pack-destination "$consumer_directory" | tail -n 1)"

cd "$consumer_directory"
printf '%s' '{ "name": "payload-tx-esm-consumer", "private": true, "type": "module" }' > package.json

# The tarball is unpacked where a package manager would put it, rather than installed:
# an install would fetch the package's dependencies from the registry, and this check is
# about the tarball's own files. Every file of an npm tarball is under `package/`.
mkdir -p node_modules/@xtr-dev/payload-tx node_modules/@payloadcms
tar -xzf "$package_tarball" -C node_modules/@xtr-dev/payload-tx --strip-components=1

# A declaration map (`*.d.ts.map`) sends an editor's "go to definition" to the TypeScript
# source under `src/`, which is not in the tarball, so a published one is a dead link.
# The build does not emit them; this fails if `declarationMap` is ever turned on.
packed_declaration_maps="$(find node_modules/@xtr-dev/payload-tx -name '*.d.ts.map')"
if [ -n "$packed_declaration_maps" ]; then
  echo "The tarball contains declaration maps, which point at sources that are not published:" >&2
  echo "$packed_declaration_maps" >&2
  exit 1
fi

# The consumer borrows the repository's copies of what the package imports, the same way
# a host application would provide them: Payload for the main entry point, the three
# database adapters for the testing entry point, and the package's one runtime dependency.
for dependency in payload to-snake-case @payloadcms/db-mongodb @payloadcms/db-postgres @payloadcms/db-sqlite; do
  ln -s "$repository_directory/node_modules/$dependency" "node_modules/$dependency"
done

node --input-type=module --eval '
  import { existsSync } from "node:fs"
  import { readFile } from "node:fs/promises"
  import { join } from "node:path"

  const packageDirectory = "node_modules/@xtr-dev/payload-tx"
  const packageJson = JSON.parse(await readFile(join(packageDirectory, "package.json"), "utf8"))

  const expectedSubpaths = [".", "./testing"]
  const publishedSubpaths = Object.keys(packageJson.exports).sort()
  if (JSON.stringify(publishedSubpaths) !== JSON.stringify(expectedSubpaths)) {
    throw new Error(`Expected exports ${expectedSubpaths.join(", ")} but the tarball has ${publishedSubpaths.join(", ")}`)
  }

  // Every condition of every export (import, types, default) has to point at a packed file.
  for (const [subpath, conditions] of Object.entries(packageJson.exports)) {
    for (const [condition, target] of Object.entries(conditions)) {
      if (!existsSync(join(packageDirectory, target))) {
        throw new Error(`Export "${subpath}" (${condition}) points at ${target}, which is not in the tarball`)
      }
    }
  }

  // The source tree is not published, so main and types must have been rewritten to dist as well.
  for (const field of ["main", "types"]) {
    if (!existsSync(join(packageDirectory, packageJson[field]))) {
      throw new Error(`"${field}" points at ${packageJson[field]}, which is not in the tarball`)
    }
  }

  const importSpecifiers = publishedSubpaths.map((subpath) =>
    subpath === "." ? packageJson.name : `${packageJson.name}/${subpath.slice(2)}`,
  )
  const modules = await Promise.all(importSpecifiers.map((specifier) => import(specifier)))

  // A spot check that the entry points carry what they are documented to export.
  const expectedExports = [
    ["claimUpdate", "getTransactionID", "runAfterCommit", "deferUntilCommitted", "withoutTransaction", "executeSqlUpdate", "sqlLiteral", "TransactionNotOpenError"],
    ["globalSetup", "testDatabaseAdapter", "expectTransactions"],
  ]
  modules.forEach((module, index) => {
    for (const name of expectedExports[index]) {
      if (typeof module[name] !== "function") {
        throw new Error(`${importSpecifiers[index]} does not export a function named ${name}`)
      }
    }
  })
'
