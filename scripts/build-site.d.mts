export function buildSite(
  root?: string,
  options?: { outDir?: string },
): Promise<{ outDir: string; version: string; pages: string[] }>;
