import { existsSync } from 'node:fs';

if (existsSync('.env')) process.loadEnvFile('.env');

function testUrl(): string {
  if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/crm');
  url.pathname = '/crm_test';
  return url.toString();
}

export const TEST_DATABASE_URL = testUrl();
