const TRANSIENT = new Set(['40001', '40P01', '55P03', '57014', '53300', '57P01', '57P02', '57P03']);

/** SQLSTATE of a server error, or undefined for network/driver errors. */
export function pgCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown })?.code;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
}

export function isTransient(err: unknown): boolean {
  const code = pgCode(err);
  return code === undefined || TRANSIENT.has(code) || code.startsWith('08');
}

export function isConstraint(err: unknown, name: string): boolean {
  return (err as { constraint?: unknown })?.constraint === name;
}
