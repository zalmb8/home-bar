// Local catalog importer CLI (#350). The origin and API Token come from the environment only.
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runImport, type ImportRunDeps } from "./catalog-import/runner";
import { DEFAULT_STATE_FILENAME } from "./catalog-import/state";

const USAGE = `Usage:
  import-catalog --file <manifest.json> [options]

Options:
  --dry-run            report the changes without making them
  --create-only        create missing items; never update existing ones
  --state-file <path>  photo state file (default: ${DEFAULT_STATE_FILENAME} beside the manifest)
  --photos-dir <path>  photo directory (default: the manifest's directory)
  -h, --help           show this message

Environment: HOME_BAR_ORIGIN (or APP_ORIGIN) and HOME_BAR_API_TOKEN (write scope).`;

const VALUE_FLAGS = new Set(["--file", "--state-file", "--photos-dir"]);
const SWITCHES = new Set(["--dry-run", "--create-only", "--help", "-h"]);

/** Returns the process exit code: 0 success, 1 import failure, 2 usage. */
export async function runImportCli(argv: readonly string[], deps: ImportRunDeps = {}): Promise<number> {
  const {
    stdout = (line: string) => console.log(line),
    stderr = (line: string) => console.error(line),
  } = deps;
  // Arguments are never echoed: a mistyped one could be a pasted secret.
  const usageError = () => {
    stderr(USAGE);
    return 2;
  };

  const values = new Map<string, string>();
  const switches = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (SWITCHES.has(flag)) switches.add(flag);
    else if (VALUE_FLAGS.has(flag)) {
      const value = argv[(index += 1)];
      if (!value || value.startsWith("-") || values.has(flag)) return usageError();
      values.set(flag, value);
    } else return usageError();
  }
  if (switches.has("--help") || switches.has("-h")) {
    stdout(USAGE);
    return 0;
  }
  const file = values.get("--file");
  if (!file) return usageError();

  const manifestPath = path.resolve(file);
  const photosDir = values.get("--photos-dir");
  return runImport(
    {
      manifestPath,
      photosBaseDir: photosDir ? path.resolve(photosDir) : undefined,
      statePath: path.resolve(values.get("--state-file") ?? path.join(path.dirname(manifestPath), DEFAULT_STATE_FILENAME)),
      dryRun: switches.has("--dry-run"),
      createOnly: switches.has("--create-only"),
    },
    deps,
  );
}

/** True when this file is the script Node was started with, including through a symlink. */
function isEntrypoint(): boolean {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return realpathSync(script) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  process.exitCode = await runImportCli(process.argv.slice(2));
}
