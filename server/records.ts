import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { paseoHome } from "./paths";
import { TranscriptEntry } from "./transcript";

const ConversationRecord = z.object({
  id: z.string().min(1),
  url: z.string().optional(),
  branch: z.string().optional(),
  cursor: z.string().optional(),
});

export const CloudRecord = z.object({
  conversation: ConversationRecord.nullable(),
  accountId: z.string().nullable(),
  /** The key of the turn that was running when this was saved. */
  turn: z.string().nullable(),
  history: z.array(TranscriptEntry),
  /** Pending handoff preserved until the replacement cloud conversation is confirmed. */
  handoffFrom: z
    .object({
      conversation: ConversationRecord,
      history: z.array(TranscriptEntry),
    })
    .nullable()
    .optional(),
});
export type CloudRecord = z.infer<typeof CloudRecord>;

const Key = z.uuid();

/**
 * Where each agent stands in the cloud. Paseo writes a provider's state only when a turn ends and sends it
 * to every client, so it gets a key, and the record is written here as soon as something changes.
 */
export class Records {
  constructor(private readonly directory: () => string = () => join(paseoHome(), "paseo-cloud", "agents")) {}

  read(key: string): CloudRecord | null {
    try {
      return CloudRecord.parse(JSON.parse(readFileSync(this.path(key), "utf8")));
    } catch {
      return null;
    }
  }

  write(key: string, record: CloudRecord): void {
    mkdirSync(this.directory(), { recursive: true, mode: 0o700 });
    const path = this.path(key);
    writeFileSync(`${path}.new`, JSON.stringify(record), { mode: 0o600 });
    renameSync(`${path}.new`, path);
  }

  private path(key: string): string {
    return join(this.directory(), `${Key.parse(key)}.json`);
  }
}
