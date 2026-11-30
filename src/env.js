// Settings and secrets shared by the command-line entry points.
import { readFile } from 'node:fs/promises';

export function loadEnv() {
  try {
    process.loadEnvFile(); // local runs read .env; GitHub passes secrets as env vars
  } catch {}
}

export function need(names) {
  const missing = names.filter((n) => !process.env[n]);
  if (missing.length) throw new Error(`Missing settings: ${missing.join(', ')}. See README.md.`);
}

export async function loadServiceAccount() {
  if (process.env.GOOGLE_SERVICE_ACCOUNT_FILE) {
    return JSON.parse(await readFile(process.env.GOOGLE_SERVICE_ACCOUNT_FILE, 'utf8'));
  }
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON.trim();
  return JSON.parse(raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8'));
}

export const sheetIdFromEnv = () => process.env.SHEET_ID.match(/\/d\/([\w-]+)/)?.[1] ?? process.env.SHEET_ID.trim();

export function argv(args = process.argv.slice(2)) {
  const option = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const number = (name) => {
    const v = option(name);
    return v === undefined || v === '' ? null : Number(v);
  };
  return { flag: (name) => args.includes(name), option, number };
}
