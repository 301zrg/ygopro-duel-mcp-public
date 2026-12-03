import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const REVISION = "1103-201103-v2";
const BASE_URL = `https://ocg1103nexus.com/environment/${REVISION}/`;
// SHA-256 values from this revision's public manifest.
const LANGUAGES = {
  "zh-CN": [
    "1312428d46115a71ac09d35a304a7f7452592a08c2d454e0179d9d25452e245d",
    "f387fb5904f9e2c6977470f1240bf2ef68bf1d453b9cffa4b4f7711767a08191",
  ],
  "en-US": [
    "d2467aab14bce45b43849540bc56574a2d9a4858ab5ea7942d7f7312b419242d",
    "726f9467495e8ed271035d712f2584b6e981539690cbf4237f50229d9b0bc823",
  ],
  "ja-JP": [
    "944b10f9594dbf6effba2cd3c739d61853f4688ba2ca0fe41bdc2b329ac740dd",
    "54718ad6eb701f2bbe1ec07fb0a52c09c4378a050a877857af555a1a1c77ef67",
  ],
  "ko-KR": [
    "6863eadb4b646c78d70e614cdd1464b9e24671833d6d16214dee90780788627e",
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
