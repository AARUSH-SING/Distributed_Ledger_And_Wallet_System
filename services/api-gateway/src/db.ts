import pg from 'pg';

export function createPool(url: string) {
  return new pg.Pool({ connectionString: url, max: 20 });
}
