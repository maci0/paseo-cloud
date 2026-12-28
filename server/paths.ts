import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function paseoHome(): string {
  const configured = process.env.PASEO_HOME?.trim();
  return configured ? resolve(configured) : join(homedir(), ".paseo");
}

/** A private folder of this plugin, created on first use. */
export async function dataDir(...parts: string[]): Promise<string> {
  const path = join(paseoHome(), "paseo-cloud", ...parts);
  await mkdir(path, { recursive: true, mode: 0o700 });
  return path;
}
