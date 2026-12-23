import { ioError } from "./fs.ts";
import { openReader } from "./reader.ts";
import {
  type FileJournal,
  type FileJournalOptions,
  readSettings,
} from "./settings.ts";
import { openWriter } from "./writer.ts";

export async function openFileJournal(
  dir: string,
  options: FileJournalOptions = {},
): Promise<FileJournal> {
  const settings = readSettings(dir, options);
  try {
    return options.readOnly
      ? await openReader(settings)
      : await openWriter(settings, options.id);
  } catch (error) {
    throw ioError(`cannot open the journal in ${dir}`, error);
  }
}
