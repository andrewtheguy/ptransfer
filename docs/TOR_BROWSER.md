# pTransfer Browser Tor Integration

How this app implements [TOR_TRANSPORT.md](./TOR_TRANSPORT.md) in a page. The
CLI in `cli/` uses the same Tor client under Bun and the same `src/lib/tor`
handshake, framing, and transfer code; what differs is the host side — its
WASM loader and disk cache live in `cli/tor/`, while the directory freshness
rule both hosts apply is shared from `src/lib/tor/directory-policy.ts`. This
document covers the browser-side adapter and policy.

## Ownership boundary

The Tor client is [`@andrewtheguy/webtor-wasm`](https://github.com/andrewtheguy/webtor-rs),
a Tor implementation compiled to WASM that builds its own circuits from the
page. webtor-rs owns Snowflake bridge connections, Tor directory validation,
onion-service lookup and publication, descriptor lifecycle, introduction and
rendezvous circuits, and the privacy boundary of those paths. Those details are
documented with their implementation in webtor-rs's
[Onion-Service Architecture](https://github.com/andrewtheguy/webtor-rs/blob/main/docs/ONION_SERVICE_ARCHITECTURE.md).

pTransfer owns what it does with the resulting raw stream. Sending calls
`publishOnionService`, accepts one `OnionStream`, and runs the handshake from
[TOR_TRANSPORT.md](./TOR_TRANSPORT.md). Receiving calls `connectStream` and runs
the other half. pTransfer adds its password authentication, framing, content
keys, transfer limits, failure bounds, UI state, and browser cache policy;
none of those belongs to webtor-rs.

`src/lib/tor/onion-address.ts` parses and canonicalizes the address the spec
binds into the SPAKE2 transcript, and verifies the v3 checksum locally before
starting a network bootstrap.

## Bridge selection and bootstrap

The UI exposes webtor-rs's `websocket` and `webrtc` Snowflake choices and passes
the selection to `WebtorClient.create`. The bridge paths and their security and
availability tradeoffs are defined in webtor-rs, not here. The two transfer
sides choose independently because they meet only inside Tor.

`src/lib/tor/webtor.ts` loads the WASM package lazily, so visitors who never use
a Tor-backed feature do not download it. `src/lib/tor/client.ts` supplies the
selected bridge, the application's STUN URLs when WebRTC Snowflake needs them,
an optional authenticated development bridge, and the best directory seed the
application has.

## Directory cache policy

webtor-rs defines the contents, versioning, and cryptographic validation of
`directoryCache()` and `directorySeed`. pTransfer persists that opaque value in
IndexedDB through `src/lib/tor/directory-cache.ts`, or loads a deployment-time
snapshot from `/tor-directory.json`. Before passing either value back to
webtor-rs, pTransfer applies a stricter freshness rule that is specific to this
application (`judgeDescription` in `src/lib/tor/directory-policy.ts`, which the
CLI's disk cache applies too).

What gets persisted is whatever webtor-rs downloads, as it downloads it:
`onDirectoryChange` hands over each new directory, including the refreshes a
client does while a long transfer runs. `directoryCache()` is the matching
pull, used here only to report which directory a bootstrap ended up on — a seed
this application supplied is never handed back, so nothing rewrites what it
just read.

Reading a seed to apply that rule is webtor-rs's job as well:
`describeDirectory(seed)` answers with the validity window and the time period,
derived by the same code that will place the descriptors. pTransfer holds the
rule and not a second copy of the consensus format, which could otherwise
disagree with the client about where the ring falls.

### Why a cached seed can still be stale

A consensus stays valid for three hours, but a seed is only reused while it
also belongs to the onion-service time period in force now. Where a descriptor
lives is derived from the consensus's own `valid-after`, and the period rotates
on the interval declared by the consensus — daily by default. A seed from
before the rotation can therefore still be valid while describing a ring the
network has stopped using. A service also publishes to whichever adjacent
periods its directory supports, which covers one period of disagreement
between peers; a stale seed spends that slack for nothing, and past it every
HSDir a client tries answers 404 with no hint why. A seed in that state — or
one within ten minutes of expiring — is passed over and the directory
downloaded again, which costs time and never correctness.

The same mismatch can arrive from the network rather than the cache, when a
bridge or relay serves a consensus an hour behind. Nothing on this side can fix
that, so each peer instead logs the consensus it bootstrapped with and the time
period that consensus places it in:

```text
[tor] Directory: consensus valid 2026-08-27T12:00:00.000Z to 2026-08-27T15:00:00.000Z,
      onion time period 20692 (peers more than one period apart cannot reach each other)
```

Comparing that one number across the two peers is the difference between a
diagnosable failure and a silent one.

## Where the code is

| Module | What it does |
| --- | --- |
| `src/lib/tor/webtor-api.ts` | The typed surface of the WASM client, shared by both hosts' loaders |
| `src/lib/tor/webtor.ts`, `client.ts` | Loading the WASM client in a page and bootstrapping it |
| `src/lib/tor/directory-policy.ts` | The directory freshness rule both hosts apply |
| `cli/tor/webtor.ts`, `directory-fetch.ts`, `directory-store.ts` | The CLI's loader, its plain-HTTP directory download, and its disk cache |
| `src/lib/tor/directory-cache.ts` | The IndexedDB consensus/microdescriptor seed |
| `src/lib/tor/onion-address.ts` | Parsing, canonicalizing, and checksum-verifying the address |
| `src/lib/tor/handshake.ts` | The spec's handshake frames and key schedule |
| `src/lib/tor/framing.ts` | `TorFramedStream` — `[kind][length][payload]` over the stream |
| `src/lib/tor/transfer.ts` | The size caps, and `createTorLink`: the framed stream as the link the shared transfer protocol runs on |
| `src/lib/tor/serve.ts` | `serveUntilSent` — the sender's accept loop and its bounds, run by both hosts |
| `src/hooks/use-tor-send.ts`, `use-tor-receive.ts` | The tab's sender and receiver, and their UI state |
| `cli/tor/bootstrap.ts` | The CLI's bootstrap: the cached or freshly fetched directory, then the client |
| `cli/commands/send.ts`, `receive.ts` | `send --tor` and `receive --onion`, the terminal's sender and receiver |
| `cli/transfer/files.ts` | A file on disk as a transfer source, and the part-file sink that never overwrites |
| `cli/transfer/selection.ts` | `send`'s paths as one source: a lone file as itself, anything else walked into the tab's ZIP |

Above the framing, `sendFileOverLink` and `createTransferReceiver` in
`src/lib/p2p-transfer.ts` are the identical code the WebRTC path runs — one
shared wire protocol with two transports, which is why the `TransferLink`
interface exists. The protocol flows one way while it runs — the receiver's
only word is hanging up — so `createTorLink` gives the stream one read loop,
which on the sender's side watches for that close, and `TorFramedStream`
serializes its frame writes.

## Testing it

`bun run test:live:tor:web` runs a transfer between two browser tabs over real
circuits — one publishes a service, the other connects to it —
`bun run test:live:tor:cli` does the same between a `send --tor` and a
`receive --onion` process, and `bun run cli tor-test` is the CLI's own live
self-check: it fetches the directory, bootstraps, fetches a page from a real
onion service (the Tor Project's site unless `--url` names another), publishes
an onion service, and connects back to it. All three need the network.

```bash
# a local Snowflake bridge, so the directory download is local
cd ../webtor-rs && scripts/local-bridge/bridge.sh start

cd ../ptransfer
eval "$(../webtor-rs/scripts/local-bridge/bridge.sh env)" && bun run test:live:tor:web
eval "$(../webtor-rs/scripts/local-bridge/bridge.sh env)" && bun run test:live:tor:cli
```

Without a local bridge it still works, on the public one, and takes
considerably longer.

For manual testing, the same two variables reach the app as
`VITE_TOR_BRIDGE_URL` and `VITE_TOR_BRIDGE_FINGERPRINT` (both or neither — a URL
with no identity would be a request to trust whatever answers). A directory
snapshot served at `/tor-directory.json` is used when one is present; build one
shortly before testing, since a consensus expires in three hours:

```bash
bun ../webtor-rs/tests/tools/fetch-directory.ts public/tor-directory.json
```

### Testing an unreleased Tor client

`@andrewtheguy/webtor-wasm` is installed from a release tarball, which is the
only form that may be committed: a `file:` dependency resolves on nobody's
machine but the one it was written on. Testing a change to webtor-rs before it
is released means pointing at its build directory for a while, which
`scripts/webtor-source.ts` does in both directions:

```bash
# build the package webtor-rs publishes
cd ../webtor-rs && bun run build

cd ../ptransfer
bun run webtor:local     # -> file:../webtor-rs/crates/webtor-wasm/pkg
bun run webtor:status    # which of the two is installed now
bun run webtor:released  # -> the tarball for webtor-rs's current version
```

Bun links the local package file by file, so rebuilding in webtor-rs is picked
up here with no reinstall; `webtor:local` only has to be run again if a build
adds a file the previous one did not have. `webtor:released` takes an optional
released version (`bun run webtor:released <version>`) and otherwise uses the
one in webtor-rs's `Cargo.toml`, so switching back after a release lands on it.

## Could signaling run over Tor?

Yes. The webtor-rs client provides `connectWebSocket` for a relay running as an
onion service. A signaling adapter could carry Nostr messages
over that connection. Both peers would need to agree on the onion relays before
rendezvous and keep every retry on Tor. A connection to a public relay
outside Tor would expose the connecting device's address to that relay.

That design would add a Tor bootstrap and depend on reachable onion relays
on both sides. It would still leave STUN and direct WebRTC outside Tor.
pTransfer does not implement anonymous signaling. PIN Exchange carries
signaling over public Nostr relays. In Code Exchange, you pass the offer
and answer to each other by hand.

For files up to 100 MiB, senders in both modes probe public Nostr relays
while preparing the fallback, even if the direct connection later succeeds.
In Code Exchange this starts while the sender builds the offer. The receiver
contacts the fallback relays if the direct attempt fails or the receiver
simulates a missing direct route. Only the fallback sends encrypted file
pieces through public storage relays.

To keep the file transfer inside Tor, choose **Tor Onion Service** or use
`ptransfer send --tor <path>`. Share the onion address and one-time password
with the receiver. This mode uses the [Tor handshake](./TOR_TRANSPORT.md)
and needs no Nostr relay or direct WebRTC connection between peers.
