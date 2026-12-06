import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const REVISION = "1103-201103-v3";
const BASE_URL = `https://ocg1103nexus.com/environment/${REVISION}/`;
// SHA-256 values from this revision's public manifest.
const LANGUAGES = {
  "zh-CN": [
    "a418dcf0f90686e056bd057d5001a783768fe4380745ed99d09204f0f356037f",
    "f387fb5904f9e2c6977470f1240bf2ef68bf1d453b9cffa4b4f7711767a08191",
  ],
  "en-US": [
    "b6065aae20f9c913b8b10de8690d385c9f4d8aa543dac57f2fd1fef5419974aa",
    "726f9467495e8ed271035d712f2584b6e981539690cbf4237f50229d9b0bc823",
  ],
  "ja-JP": [
    "d6b8be0668c531140a9ccad8f7e11f8d490d0ade2d45cbadf19531c2869a3e20",
    "54718ad6eb701f2bbe1ec07fb0a52c09c4378a050a877857af555a1a1c77ef67",
  ],
  "ko-KR": [
    "28fd0cc6f7c3d811cd2ebdf06fcb09e111898bbd5df3cfd335778fae49a5e082",
    "2e7f725d7a6ba9db978a70cb738559a47de6a6f8e7bad11cc33fc9e1bfa2cf44",
  ],
};
const BANLIST_SHA = "ea375c0874c8674aac515e6020aa7db85b372608eebeb15e6896fc108143a1cc";

function sha256(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function prepareFile(root: string, relative: string, expected: string) {
  const target = join(root, relative);
  try {
    if (sha256(await readFile(target)) === expected) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const url = new URL(relative, BASE_URL);
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (sha256(bytes) !== expected) throw new Error(`SHA-256 mismatch for ${url}`);
  await mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.part`;
  try {
    await writeFile(temporary, bytes);
    await rename(temporary, target);
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

export async function defaultEnvironment(language: string) {
  if (!Object.hasOwn(LANGUAGES, language)) {
    throw new Error(`Choose a supported --lang value: ${Object.keys(LANGUAGES).join(", ")}`);
  }
  const [cardHash, stringsHash] = LANGUAGES[language as keyof typeof LANGUAGES];
  const cache = process.platform === "win32"
    ? (process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"))
    : (process.env.XDG_CACHE_HOME || join(homedir(), ".cache"));
  const root = join(cache, "ygopro-duel-mcp", REVISION);
  try {
    await Promise.all([
      prepareFile(root, `${language}/cards.cdb`, cardHash),
      prepareFile(root, `${language}/strings.conf`, stringsHash),
      prepareFile(root, "lflist.conf", BANLIST_SHA),
    ]);
  } catch (error) {
    throw new Error(`Could not prepare the 1103 card data: ${error instanceof Error ? error.message : error}. Retry online or pass --env with a local copy.`);
  }
  return root;
}
