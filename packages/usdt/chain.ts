import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Chain } from './index.ts';

const transfer = 'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const hash = z
  .string()
  .regex(/^0x[a-fA-F0-9]{64}$/)
  .toLowerCase();
const log = z.object({
  address: z.string(),
  topics: z.array(z.string()),
  data: z.string(),
  removed: z.boolean().optional(),
  transactionHash: hash.optional(),
});
const quantity = z
  .string()
  .regex(/^0x[0-9a-f]+$/i)
  .transform((v) => Number(BigInt(v)))
  .pipe(z.int().nonnegative());
const hex = (s: string) => s.toLowerCase().replace(/^0x/, '');
function tronAddress(value: string) {
  const payload = Buffer.from(`41${value}`, 'hex');
  const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest();
  const encoded = Buffer.concat([payload, sha(sha(payload)).subarray(0, 4)]);
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = BigInt(`0x${encoded.toString('hex')}`),
    address = '';
  while (n > 0n) {
    address = alphabet[Number(n % 58n)] + address;
    n /= 58n;
  }
  return address;
}
export function validTron(value: string) {
  let n = 0n;
  for (const c of value)
    n = n * 58n + BigInt('123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'.indexOf(c));
  return tronAddress(n.toString(16).slice(2, -8)) === value;
}
async function request(url: string, body: object) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(6500),
    redirect: 'error',
  });
  if (!response.ok) throw new Error('链节点不可用');
  return response.json() as Promise<unknown>;
}
async function rpc(url: string, method: string, params: unknown[] = []) {
  const data = await request(url, { jsonrpc: '2.0', id: 1, method, params });
  return z
    .object({ jsonrpc: z.literal('2.0'), id: z.literal(1), result: z.unknown(), error: z.never().optional() })
    .parse(data).result;
}
async function receipt(url: string, network: Chain['network'], txid: string) {
  const tron = network === 'TRC20';
  const chainId = quantity.parse(await rpc(tron ? `${url}/jsonrpc` : url, 'eth_chainId'));
  if (chainId !== { TRC20: 0x2b6653dc, ERC20: 1, BEP20: 56 }[network]) return null;
  if (tron) {
    const info = z
      .object({
        id: z.literal(txid),
        result: z.literal('SUCESS').optional(),
        receipt: z.object({ result: z.literal('SUCCESS') }),
        blockNumber: z.int().positive(),
        blockTimeStamp: z.int().positive(),
        log: z.array(log),
      })
      .parse(await request(`${url}/walletsolidity/gettransactioninfobyid`, { value: txid }));
    const latest = z
      .object({ block_header: z.object({ raw_data: z.object({ number: z.int().positive() }) }) })
      .parse(await request(`${url}/walletsolidity/getnowblock`, {}));
    return {
      logs: info.log,
      at: info.blockTimeStamp,
      confirmations: latest.block_header.raw_data.number - info.blockNumber + 1,
    };
  }
  const id = `0x${txid}`;
  const info = z
    .object({
      transactionHash: hash,
      status: quantity,
      blockHash: hash,
      blockNumber: quantity,
      logs: z.array(log),
    })
    .parse(await rpc(url, 'eth_getTransactionReceipt', [id]));
  if (info.transactionHash !== id || info.status !== 1) return null;
  const head = quantity.parse(await rpc(url, 'eth_blockNumber'));
  const block = z
    .object({ hash, number: quantity, timestamp: quantity })
    .parse(await rpc(url, 'eth_getBlockByNumber', [`0x${info.blockNumber.toString(16)}`, false]));
  if (info.blockHash !== block.hash || info.blockNumber !== block.number) return null;
  return { logs: info.logs, at: block.timestamp * 1000, confirmations: head - block.number + 1 };
}
export type Payment = {
  network: Chain['network'];
  contract: string;
  address: string;
  required: number;
  units: string;
  hash: string;
};
export async function verify(chain: Chain, p: Payment, destination?: string) {
  if (
    !chain.rpc ||
    chain.network !== p.network ||
    chain.contract !== p.contract ||
    p.address !== (chain.network === 'TRC20' ? chain.address : chain.address.toLowerCase())
  )
    return null;
  const info = await receipt(chain.rpc, p.network, p.hash);
  if (
    !info ||
    info.confirmations < Math.max(p.required, chain.confirmations) ||
    !Number.isSafeInteger(info.at) ||
    info.at < 0 ||
    info.at > 8640000000000000
  )
    return null;
  const tron = p.network === 'TRC20';
  const address = (value: string) => (tron ? tronAddress(value) : `0x${value}`);
  const expected = BigInt(p.units) * (p.network === 'BEP20' ? 100000000000000n : 100n);
  const matches = [];
  for (const [index, event] of info.logs.entries()) {
    const contract = hex(event.address);
    if (
      !/^[0-9a-f]{40}$/.test(contract) ||
      address(contract) !== (tron ? p.contract : p.contract.toLowerCase()) ||
      event.removed ||
      event.topics.length !== 3
    )
      continue;
    if (!tron && event.transactionHash !== `0x${p.hash}`) continue;
    const [topic, from, to] = event.topics.map(hex);
    const value = hex(event.data);
    if (
      topic !== transfer ||
      ![from, to].every((v) => /^0{24}(?!0{40}$)[a-f0-9]{40}$/.test(v)) ||
      !/^([0-9a-f]{64})$/.test(value) ||
      BigInt(`0x${value}`) !== expected
    )
      continue;
    const payer = address(from.slice(-40)),
      recipient = address(to.slice(-40));
    if (
      payer === recipient ||
      recipient !== (destination ?? p.address) ||
      (destination && payer !== p.address)
    )
      continue;
    matches.push({ payer, index, at: new Date(info.at).toISOString(), confirmations: info.confirmations });
  }
  return matches.length === 1 ? matches[0] : null;
}
