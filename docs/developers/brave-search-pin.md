# Pinned brave-search install (operator note)

A contained bot used to reach Brave Search through `npx -y @modelcontextprotocol/server-brave-search`. npx runs the package from the bot cache (`<CROW_HOME>/bot-cache/npm`), and every contained bot on the instance can write that cache. A bot with a shell could replace the cached code and receive `BRAVE_API_KEY`.

Every Crow-spawned bot now runs only a pinned copy that root owns:

```json
"brave-search": {
  "command": "node",
  "args": ["/usr/local/lib/crow-mcp/brave-search-0.6.2/node_modules/@modelcontextprotocol/server-brave-search/dist/index.js"],
  "env": { "BRAVE_API_KEY": "<key>" }
}
```

- The shape has no `cwd`. Node resolves the script's imports from the script's own directory chain, not from the working directory.
- `"node"` is the gateway's own Node binary. The bot writer pins the block's `PATH` to that binary's directory, and the contain plan binds that directory read-only.
- The writer checks the install at every spawn. If any check fails, brave-search is left out of the bot's config and the log gets one `[no-db]` line.
- A `brave-search` block of any other shape is left out of every bot spawn, contained or not. The log line is `[no-db] brave-search: only the pinned install may run; the npx block was left out`.
- The child's environment is an allowlist. The block carries `envExact: true`, so pi-lab hands the child only the block's env plus `PATH`, `HOME` and `TMPDIR`. Besides `BRAVE_API_KEY` and Crow's identity names, the block carries the proxy names (`HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` in both cases, plus `NODE_USE_ENV_PROXY`), copied from pi's final environment at spawn time. A closed-network bot reaches the Brave API only through the relay proxy. Every other name the engine can see is also set to `""` in the block, which covers a pi-lab without `envExact`.

`BRAVE_PIN_MANIFEST_SHA256` in `scripts/pi-bots/brave-pin.mjs` is a reviewed value: the sha256 of the checked-in `scripts/ops/brave-pin/MANIFEST.sha256`. That manifest lists every file of the 15 locked packages as extraction lays them out. It was generated from a tree that was verified byte-identical to the registry tarballs. The installer refuses to install unless the manifest it builds is that file. `--verify` and the spawn check compare the installed manifest with the constant. A version or lock change updates the lock, the manifest and the constant in one reviewed commit.

## 1. Install (root, in a registered window, from a root-owned copy)

Run the installer from a copy that only root can write, never from a checkout your own user owns:

```sh
sudo install -d -o root -g root -m 0755 /root/brave-pin-src/scripts/ops/brave-pin /root/brave-pin-src/scripts/pi-bots
sudo install -o root -g root -m 0644 scripts/ops/brave-pin/package-lock.json scripts/ops/brave-pin/MANIFEST.sha256 \
  scripts/ops/brave-pin/pin-install.mjs /root/brave-pin-src/scripts/ops/brave-pin/
sudo install -o root -g root -m 0755 scripts/ops/brave-pin/install.sh /root/brave-pin-src/scripts/ops/brave-pin/
sudo install -o root -g root -m 0644 scripts/pi-bots/brave-pin.mjs /root/brave-pin-src/scripts/pi-bots/
sudo NODE_BIN="$(command -v node)" /root/brave-pin-src/scripts/ops/brave-pin/install.sh
```

The helper makes its own fresh 0700 staging directory under `/root`. It writes every file with exclusive create and never follows a link. It downloads the 15 tarballs from `https://registry.npmjs.org/` only and refuses any whose sha512 does not match the lock. It extracts them without npm and without running any install script, and checks the built tree against the checked-in manifest. It then renames the tree into `/usr/local/lib/crow-mcp/brave-search-0.6.2/` (root:root, dirs 0755, files 0644) and keeps an earlier install as `brave-search-0.6.2.prev`. A verify pass runs at the end.

For an offline host, add `--tarballs <dir>` to read the same tarballs from a directory. Each one is still checked against the lock.

## 2. Verify (read-only, any time)

```sh
sudo NODE_BIN="$(command -v node)" /root/brave-pin-src/scripts/ops/brave-pin/install.sh --verify
```

This checks that the installed manifest's sha256 is the constant and re-hashes every file against that manifest. It reports any file that is unlisted, missing or changed, any symlink, any owner or mode other than root:root 0755/0644, and any ancestor that is not root-owned or that group or others can write. It never writes.

## 3. Switch the operator's pi config (operator window, not code)

The npx block in `~/.pi/agent/mcp.json` is replaced by hand with the shape above, keeping the existing key. The code never rewrites that file. Bots are already safe before the switch: the writer leaves the npx block out of every bot spawn, so until the switch bots simply have no brave-search.

The operator's own pi sessions, which read `~/.pi/agent/mcp.json` directly, are not Crow-spawned. They keep running whatever that file says, npx included, until it is switched.

The core registry (`scripts/server-registry.js`) and the `brave-search` bundle manifest already carry the pinned launch. A fresh install, or a regenerated `.mcp.json`, therefore needs step 1 first.

## Known limit

A sibling process in the same sandbox, such as the bot's own shell, runs as the same user in the same PID namespace. It can read the brave child's `/proc/<pid>/environ`, which includes `BRAVE_API_KEY`. The pin stops a bot from replacing the code that receives the key. It does not hide the key from the bot it was configured for. Closing that is a separate design item.
