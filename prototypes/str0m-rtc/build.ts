/**
 * Build str0m_rtc.wasm, the str0m reactor for wasm32-wasip1. The patched
 * crates come from the forks pinned in rust/Cargo.toml.
 *
 *   bun prototypes/str0m-rtc/build.ts
 */
import { copyFile } from 'node:fs/promises';
import path from 'node:path';
import { $ } from 'bun';

const here = import.meta.dir;
const rust = path.join(here, 'rust');

await $`cargo build --release --target wasm32-wasip1`.cwd(rust);
const wasm = path.join(rust, 'target', 'wasm32-wasip1', 'release', 'str0m_rtc.wasm');
await copyFile(wasm, path.join(here, 'str0m_rtc.wasm'));
console.log(`str0m_rtc.wasm: ${(Bun.file(wasm).size / 1024).toFixed(0)} KiB`);
