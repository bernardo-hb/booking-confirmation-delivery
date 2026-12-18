import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { createEmptyState } from '../storage/state.schema';

function loadDotEnvIfPresent(): void {
  try {
    process.loadEnvFile?.('.env');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
}

async function main(): Promise<void> {
  loadDotEnvIfPresent();
  const storageFile = process.env.STORAGE_FILE ?? './data/state.json';
  const data = `${JSON.stringify(createEmptyState(), null, 2)}\n`;
  await fs.mkdir(path.dirname(storageFile), { recursive: true });
  try {
    await fs.writeFile(storageFile, data, { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      console.error(
        `Storage file already exists at ${storageFile}; refusing to overwrite it.`,
      );
      process.exitCode = 1;
      return;
    }
    throw error;
  }
  console.log(`Storage initialized at ${storageFile}`);
}

main().catch((error: unknown) => {
  console.error(
    `Failed to initialize storage: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});
