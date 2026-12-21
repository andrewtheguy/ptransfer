import { type Localized, setLocale, t } from '@/lib/i18n';
import { PROTOCOL_VERSION } from '@/lib/protocol-version';
import { receive } from './commands/receive';
import { send } from './commands/send';
import { torTest } from './commands/tor-test';
import { routeDiagnostics } from './diagnostics';
import { INTERRUPTED_STATUS, InterruptedError } from './interrupt';
import { detectLocale, systemLocale, takeLangFlag } from './locale';
import { UsageError } from './usage';
import { CLI_VERSION } from './version';

/**
 * The pTransfer command line, on Bun.
 *
 * It runs the web app's own `src/lib` — the same protocol code, the same
 * Tor client — so a change there is a change here by construction. What it
 * adds is the platform seam a process has and a page does not: files, a
 * cache directory, plain HTTP to the Tor directory authorities.
 *
 * It runs on Linux, macOS and Windows. Where they differ — the stop
 * signals, the rules for a file name, the cache directory, the kernel lock —
 * the difference is spelled out in the module it belongs to, not behind a
 * portability layer.
 *
 *   bun run cli <command> [options]
 */

const USAGE: Localized = {
  en: `usage: ptransfer [command] [options]

With no command, at a terminal, ptransfer opens its terminal UI: pick what to
send and how to carry it, or paste what a sender gave you.

commands:
  send       send files and folders, by Code Exchange, PIN Exchange, or a
             Tor onion service
  receive    receive what a sender is sending
  tor-test   bootstrap Tor, publish an onion service, and connect back to it

A command is the line interface: results on standard output, everything else
on standard error, which is what a script and a pipe want. Run one with --help
for its options, or ptransfer --version for the release and the protocol
version; a peer needs the same protocol version.

options, with any command or none:
  --lang <en|es>  the display language: English or Spanish. Without it,
                  the one LC_ALL, LC_MESSAGES or LANG names, or on Windows
                  the user's language; English when it is neither
`,
  es: `uso: ptransfer [comando] [opciones]

Sin comando, en una terminal, ptransfer abre su interfaz de terminal: elige qué
enviar y cómo llevarlo, o pega lo que te dio un emisor.

comandos:
  send       envía archivos y carpetas por Intercambio por código,
             Intercambio por PIN o un servicio onion de Tor
  receive    recibe lo que un emisor está enviando
  tor-test   inicia Tor, publica un servicio onion y vuelve a conectarse a él

Un comando es la interfaz de líneas: los resultados van a la salida estándar y
todo lo demás a la salida de error estándar, que es lo que necesitan un script
y una tubería. Ejecuta uno con --help para ver sus opciones, o
ptransfer --version para ver la versión publicada y la del protocolo; el otro
extremo necesita la misma versión del protocolo.

opciones, con cualquier comando o sin ninguno:
  --lang <en|es>  el idioma de la interfaz: inglés o español. Sin ella, el
                  que indique LC_ALL, LC_MESSAGES o LANG, o en Windows el
                  idioma del usuario; inglés si no es ninguno de los dos
`,
};

const COMMANDS: Record<string, (argv: string[]) => Promise<number>> = {
  send,
  receive,
  'tor-test': torTest,
};

async function main(args: string[]): Promise<number> {
  // Quiet until a command has read its own --verbose.
  routeDiagnostics(false);
  const { locale, argv } = takeLangFlag(args);
  if (locale) setLocale(locale);
  const [command, ...rest] = argv;
  if (!command) {
    // Loaded only now: the terminal UI pulls in React and OpenTUI's native
    // core, which a piped `ptransfer send` has no use for.
    const { runTui } = await import('./tui/start');
    return await runTui();
  }
  if (command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(t(USAGE));
    return 0;
  }
  if (command === '--version') {
    process.stdout.write(
      `ptransfer ${CLI_VERSION} (protocol ${PROTOCOL_VERSION})\n`,
    );
    return 0;
  }
  const run = COMMANDS[command];
  if (!run) {
    process.stderr.write(
      t({
        en: `Unknown command: ${command}\n\n${USAGE.en}`,
        es: `Comando desconocido: ${command}\n\n${USAGE.es}`,
      }),
    );
    return 2;
  }
  return await run(rest);
}

// Before anything prints: every message is said in this language, unless
// `--lang` names another — which `main` reads first of all.
setLocale(detectLocale(process.env, systemLocale()));

/**
 * End the process once what was handed to the sockets has left. A peer
 * connection closed on the way out gives its last datagrams, the ones that
 * tell the peer this side hung up, to sockets that send on the next tick,
 * and `process.exit` waits for nothing.
 */
async function leave(status: number): Promise<never> {
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  process.exit(status);
}

try {
  await leave(await main(process.argv.slice(2)));
} catch (error: unknown) {
  if (error instanceof InterruptedError) await leave(INTERRUPTED_STATUS);
  if (error instanceof UsageError) {
    process.stderr.write(`${error.message}\n`);
    await leave(2);
  }
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`,
  );
  await leave(1);
}
