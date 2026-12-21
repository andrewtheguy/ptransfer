/// <reference types="bun" />
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';

/**
 * Builds the CLI as one executable with `bun build --compile`.
 *
 *   bun scripts/build-cli.ts [--target <target>] [--outfile <path>]
 *
 * The target defaults to the machine the script runs on, and the executable
 * to `dist/cli/ptransfer`, `dist/cli/ptransfer.exe` for Windows. Two kinds of
 * compiled code have to end up inside it:
 *
 * - The wasm modules — the Tor client's, which `cli/tor/webtor.ts` imports,
 *   and the WebRTC stack's, which `cli/webrtc/load.ts` does — each imported
 *   `with { type: 'file' }`, so the bundler embeds them on its own, and the
 *   same files serve every target.
 * - OpenTUI's native core, `@opentui/core-<os>-<arch>`, which OpenTUI's own
 *   loader imports by a literal name per platform; the bundler follows the
 *   ones it can find and leaves the rest out, so the target's package has to
 *   be installed or the binary fails on opening the terminal UI. The Linux
 *   targets are glibc, which `OPENTUI_LIBC` pins at build time.
 *
 * `bun install` installs only the host's optional packages, which is why a
 * release builds each target on its own machine.
 */

/** Each target's OpenTUI core package. */
const TARGETS = {
  'bun-linux-x64': '@opentui/core-linux-x64',
  'bun-linux-arm64': '@opentui/core-linux-arm64',
  'bun-darwin-arm64': '@opentui/core-darwin-arm64',
  'bun-windows-x64': '@opentui/core-win32-x64',
} as const;

type Target = keyof typeof TARGETS;

const ROOT = resolve(import.meta.dirname, '..');

function hostTarget(): Target {
  // Bun names Windows targets `windows`, where Node's platform is `win32`.
  const os = process.platform === 'win32' ? 'windows' : process.platform;
  const target = `bun-${os}-${process.arch}`;
  if (!(target in TARGETS)) {
    throw new Error(`No release target for this machine: ${target}`);
  }
  return target as Target;
}

function requirePackage(name: string, target: Target): void {
  try {
    Bun.resolveSync(name, ROOT);
  } catch {
    throw new Error(
      `${name} is not installed, and the ${target} binary needs it. Build on a ${target} machine, or install that target's packages first.`,
    );
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      target: { type: 'string' },
      outfile: { type: 'string', default: 'dist/cli/ptransfer' },
    },
  });
  const target = (values.target ?? hostTarget()) as Target;
  if (!(target in TARGETS)) {
    throw new Error(
      `Unknown target ${target}; one of ${Object.keys(TARGETS).join(', ')}`,
    );
  }
  // Bun adds `.exe` for a Windows target on its own; named here, the path
  // printed is the one written.
  const named = resolve(ROOT, values.outfile);
  const outfile =
    target.startsWith('bun-windows-') && !named.endsWith('.exe')
      ? `${named}.exe`
      : named;
  requirePackage(TARGETS[target], target);

  await mkdir(dirname(outfile), { recursive: true });
  const result = await Bun.build({
    entrypoints: [resolve(ROOT, 'cli/main.ts')],
    root: ROOT,
    compile: { target, outfile },
    sourcemap: 'none',
    define: target.startsWith('bun-linux-')
      ? { 'process.env.OPENTUI_LIBC': JSON.stringify('glibc') }
      : {},
  });
  for (const log of result.logs) {
    process.stderr.write(`${log}\n`);
  }
  if (!result.success) {
    throw new Error('Build failed');
  }
  process.stdout.write(`${outfile}\n`);
}

try {
  await main();
} catch (error: unknown) {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
}
