/**
 * Cloudinary credential check (6e). Reads the git-ignored `.env.local` and makes one read-only
 * lookup of an object that does not exist. Prints no key, secret or response body.
 *   pnpm --filter @spectra/media check:cloudinary
 */
import { loadCheckEnv } from '../../../../scripts/load-local-env.mjs';
import { CloudinaryStorage, parseCloudinaryUrl } from '../cloudinary';
import { isMediaProviderError } from '../types';

const line = (s: 'PASS' | 'FAIL' | 'WARN', name: string, detail: string) =>
  process.stdout.write(`${s.padEnd(5)} ${name}: ${detail}\n`);

async function main(): Promise<void> {
  loadCheckEnv('dev');
  const url = process.env.CLOUDINARY_URL ?? '';
  if (!url) {
    process.stdout.write('NOT EXECUTED: CLOUDINARY_URL is not set in .env.local\n');
    process.exitCode = 2;
    return;
  }
  let creds;
  try {
    creds = parseCloudinaryUrl(url);
  } catch {
    line('FAIL', 'CLOUDINARY_URL', 'not in the form cloudinary://key:secret@cloud');
    process.exitCode = 1;
    return;
  }
  line('PASS', 'CLOUDINARY_URL', 'format is valid');
  const mode = process.env.MEDIA_STORAGE ?? 'mock';
  line(
    mode === 'cloudinary' ? 'PASS' : 'WARN',
    'MEDIA_STORAGE',
    mode === 'cloudinary' ? 'cloudinary' : `${mode} (set cloudinary to use it in the app)`,
  );
  const storage = new CloudinaryStorage(creds);
  try {
    const found = await storage.getAsset('spectra-check/does-not-exist', 'image');
    line(found === null ? 'PASS' : 'WARN', 'authenticated lookup', 'credentials accepted');
  } catch (err) {
    line(
      'FAIL',
      'authenticated lookup',
      isMediaProviderError(err) ? err.message : 'unexpected failure',
    );
    process.exitCode = 1;
  }
}
void main();
