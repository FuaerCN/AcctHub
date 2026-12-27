import { z } from 'zod';

export async function marketRate(fixed: string) {
  const key = process.env.COINGECKO_DEMO_KEY;
  if (!key) return { value: fixed.replace('.', ''), source: 'fixed' };
  try {
    const response = await fetch(
      'https://api.coingecko.com/api/v3/simple/price?ids=tether&vs_currencies=cny&include_last_updated_at=true&precision=4',
      {
        headers: { 'x-cg-demo-api-key': key },
        signal: AbortSignal.timeout(6000),
        redirect: 'error',
      }
    );
    if (!response.ok) return null;
    const { tether } = z
      .object({ tether: z.object({ cny: z.number().min(1).lt(100), last_updated_at: z.int().positive() }) })
      .parse(await response.json());
    const age = Date.now() / 1000 - tether.last_updated_at;
    if (age < 0 || age > 180) return null;
    const [whole, fraction = ''] = String(tether.cny).split('.');
    if (fraction.length > 4) return null;
    return { value: whole + fraction.padEnd(4, '0'), source: 'coingecko' };
  } catch {
    return null;
  }
}
