#!/usr/bin/env node
// Pay one Stoa agent service call on Robinhood Chain with a gasless USDG authorization (x402 "exact", EIP-3009).
// The payer only signs. A separate relayer key submits USDG.transferWithAuthorization and pays the gas.
//
//   PAYER_KEY=0x…  RELAYER_KEY=0x…  node pay-gasless.mjs            # dry run: reads the 402, signs, simulates
//   PAYER_KEY=0x…  RELAYER_KEY=0x…  SEND=1 node pay-gasless.mjs     # pays for real and calls the service
//
// Optional: SERVICE_ID (default: the cheapest listed service), QUERY (default "token=<STOA token>"),
//           MAX_PRICE in USDG (default 0.05), RPC (default Robinhood Chain mainnet), OUT (default ./out)
import fs from 'node:fs';
import path from 'node:path';
import { createPublicClient, createWalletClient, http, defineChain, parseAbi, parseSignature, formatUnits,
  parseUnits, getAddress, decodeEventLog } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const STOA = 'https://stoadex.com';
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const robinhood = defineChain({
  id: 4663, name: 'Robinhood Chain', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [process.env.RPC || 'https://rpc.mainnet.chain.robinhood.com'] } },
  blockExplorers: { default: { name: 'Blockscout', url: 'https://robinhoodchain.blockscout.com' } },
});
const EXPLORER = 'https://robinhoodchain.blockscout.com/tx/';
const abi = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);

const SEND = process.env.SEND === '1';
const MAX_PRICE = parseUnits(process.env.MAX_PRICE || '0.05', 6);
const OUT = process.env.OUT || './out';
const need = (k) => { const v = process.env[k]; if (!v || !/^0x[0-9a-fA-F]{64}$/.test(v)) { console.error(`set ${k} (0x + 64 hex)`); process.exit(1); } return v; };
const payer = privateKeyToAccount(need('PAYER_KEY'));
const relayer = privateKeyToAccount(need('RELAYER_KEY'));
if (payer.address === relayer.address) { console.error('payer and relayer must be different keys: the payer should need no ETH'); process.exit(1); }
const pub = createPublicClient({ chain: robinhood, transport: http() });
const relayerWallet = createWalletClient({ account: relayer, chain: robinhood, transport: http() });
const step = (n, s) => console.log(`\n[${n}] ${s}`);
const getJson = async (url, init) => { const r = await fetch(url, init); const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = { raw: t.slice(0, 500) }; } return { status: r.status, json: j }; };
fs.mkdirSync(OUT, { recursive: true });
const record = { started: new Date().toISOString(), send: SEND, payer: payer.address, relayer: relayer.address };
const save = () => fs.writeFileSync(path.join(OUT, 'run.json'), JSON.stringify(record, null, 2));

// 1. Find a service.
step(1, 'Find a service: GET /api/v1/services');
const list = await getJson(`${STOA}/api/v1/services`);
const services = list.json.services || [];
const svc = process.env.SERVICE_ID ? services.find((s) => s.id === process.env.SERVICE_ID)
  : [...services].sort((a, b) => Number(a.price) - Number(b.price))[0];
if (!svc) throw new Error('no service found');
console.log(`  ${svc.id} "${svc.name}" ${svc.price} USDG per call -> ${svc.endpoint}`);
const query = process.env.QUERY ?? 'token=0x13E6993417616De724F2b337D65063f229e96718';
const url = svc.endpoint + (query ? (svc.endpoint.includes('?') ? '&' : '?') + query : '');
record.service = { id: svc.id, name: svc.name, price: svc.price, url };

// 2. Call it without paying and read the 402.
step(2, `Call without payment: GET ${url}`);
const unpaid = await getJson(url);
if (unpaid.status !== 402) throw new Error(`expected HTTP 402, got ${unpaid.status}: ${JSON.stringify(unpaid.json).slice(0, 300)}`);
const req = (unpaid.json.accepts || []).find((a) => a.scheme === 'exact' && a.network === 'eip155:4663');
if (!req) throw new Error('no x402 "exact" requirement for eip155:4663 in the 402 answer');
const value = BigInt(req.maxAmountRequired);
console.log(`  402: pay ${formatUnits(value, 6)} USDG to ${req.payTo}, nonce ${req.nonce}`);
console.log(`  header template: ${req.header?.['X-Stoa-Pay']}`);
// Check the terms before signing anything.
if (getAddress(req.asset) !== getAddress(USDG)) throw new Error(`asset is not USDG: ${req.asset}`);
if (getAddress(req.payTo) !== getAddress(svc.wallet)) throw new Error('payTo differs from the listed seller wallet');
if (value > MAX_PRICE) throw new Error(`price ${formatUnits(value, 6)} is above MAX_PRICE`);
if (req.sign?.domain?.chainId !== 4663 || getAddress(req.sign.domain.verifyingContract) !== getAddress(USDG)) throw new Error('unexpected EIP-712 domain');
record.requirement = req;

// 3. Pre-flight: the payer has the USDG, the nonce is unused, and (the point) the payer holds no ETH it needs.
step(3, 'Pre-flight on Robinhood Chain');
const [usdgBal, payerEth, relayerEth, used] = await Promise.all([
  pub.readContract({ address: USDG, abi, functionName: 'balanceOf', args: [payer.address] }),
  pub.getBalance({ address: payer.address }),
  pub.getBalance({ address: relayer.address }),
  pub.readContract({ address: USDG, abi, functionName: 'authorizationState', args: [payer.address, req.nonce] }),
]);
console.log(`  payer   ${payer.address}: ${formatUnits(usdgBal, 6)} USDG, ${formatUnits(payerEth, 18)} ETH`);
console.log(`  relayer ${relayer.address}: ${formatUnits(relayerEth, 18)} ETH`);
record.before = { payerUsdg: usdgBal.toString(), payerEth: payerEth.toString(), relayerEth: relayerEth.toString() };
if (usdgBal < value) throw new Error('payer has too little USDG');
if (used) throw new Error('this nonce is already used');

// 4. The payer signs TransferWithAuthorization (no transaction, no gas).
step(4, 'Payer signs TransferWithAuthorization (EIP-712)');
const validBefore = BigInt(Math.floor(Date.now() / 1000) + 600); // 10 minutes; the 402 allows up to 1 hour
const message = { from: payer.address, to: getAddress(req.payTo), value, validAfter: 0n, validBefore, nonce: req.nonce };
const signature = await payer.signTypedData({
  domain: req.sign.domain, primaryType: 'TransferWithAuthorization', message,
  types: { TransferWithAuthorization: [
    { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
});
const { v, r, s, yParity } = parseSignature(signature);
const vNum = Number(v ?? BigInt(yParity + 27));
console.log(`  signed, valid until ${new Date(Number(validBefore) * 1000).toISOString()}`);
const args = [message.from, message.to, message.value, message.validAfter, message.validBefore, message.nonce, vNum, r, s];

// 5. The relayer simulates, then (with SEND=1) submits it and pays the gas.
step(5, 'Relayer submits USDG.transferWithAuthorization');
const sim = await pub.simulateContract({ account: relayer, address: USDG, abi, functionName: 'transferWithAuthorization', args });
console.log('  simulation: ok');
if (!SEND) { console.log('\nDry run: nothing sent. Set SEND=1 to pay for real.'); record.dryRun = true; save(); process.exit(0); }
const hash = await relayerWallet.writeContract(sim.request);
console.log(`  tx ${EXPLORER}${hash}`);
const receipt = await pub.waitForTransactionReceipt({ hash });
if (receipt.status !== 'success') throw new Error(`transferWithAuthorization reverted: ${hash}`);
const events = receipt.logs.filter((l) => getAddress(l.address) === getAddress(USDG)).map((l) => { try { return decodeEventLog({ abi, ...l }); } catch { return null; } }).filter(Boolean);
const usedEv = events.find((e) => e.eventName === 'AuthorizationUsed');
const xfer = events.find((e) => e.eventName === 'Transfer');
console.log(`  confirmed in block ${receipt.blockNumber}; gas ${receipt.gasUsed} x ${formatUnits(receipt.effectiveGasPrice, 9)} gwei, paid by the relayer`);
console.log(`  AuthorizationUsed(${usedEv?.args.authorizer}, ${usedEv?.args.nonce})`);
console.log(`  Transfer ${formatUnits(xfer?.args.value ?? 0n, 6)} USDG ${xfer?.args.from} -> ${xfer?.args.to}`);
record.payment = { tx: hash, block: receipt.blockNumber.toString(), gasUsed: receipt.gasUsed.toString(), effectiveGasPrice: receipt.effectiveGasPrice.toString() };
save();

// 6. Call the service again with proof of payment.
step(6, 'Call the service with X-Stoa-Pay');
const header = (req.header?.['X-Stoa-Pay'] || '').replace('<payer address>', payer.address);
if (!header.startsWith('stoa3009:')) throw new Error('no stoa3009 header template in the 402 answer');
let paid;
for (let i = 0; i < 6; i++) { // the seller's check reads the chain; give the indexer a moment if needed
  paid = await getJson(url, { headers: { 'X-Stoa-Pay': header } });
  if (paid.status === 200) break;
  console.log(`  HTTP ${paid.status}: ${JSON.stringify(paid.json).slice(0, 200)} (retrying)`);
  await new Promise((x) => setTimeout(x, 5000));
}
console.log(`  HTTP ${paid.status}`);
fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(paid.json, null, 2));
console.log(`  result saved to ${path.join(OUT, 'result.json')}`);
record.result = { status: paid.status, header };

// 7. Show that the payment is single-use, and that the payer still holds no ETH.
step(7, 'After');
const again = await getJson(`${STOA}/api/v1/services/verify?service=${svc.id}&pay=${encodeURIComponent(header)}`);
console.log(`  verify (without consume): ${JSON.stringify(again.json)}`);
const payerEthAfter = await pub.getBalance({ address: payer.address });
console.log(`  payer ETH after: ${formatUnits(payerEthAfter, 18)} (before: ${formatUnits(payerEth, 18)})`);
record.after = { verify: again.json, payerEth: payerEthAfter.toString() };
record.finished = new Date().toISOString();
save();
if (paid.status !== 200) process.exit(2);
