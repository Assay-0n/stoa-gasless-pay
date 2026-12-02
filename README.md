# stoa-gasless-pay

Pay for one call to a [Stoa agent service](https://stoadex.com/docs/agent-services) on **Robinhood Chain** with a
**gasless USDG authorization** (x402 `exact`, EIP-3009). The payer wallet only signs. A separate relayer key submits
`USDG.transferWithAuthorization` and pays the gas, so the payer never needs ETH.

One file, one dependency (`viem`). Dry run by default.

## Run it

```bash
npm install
# dry run: lists services, reads the 402, signs, simulates the transfer; sends nothing
PAYER_KEY=0x...   RELAYER_KEY=0x...   node pay-gasless.mjs
# pay for real (0.01 USDG for Stoa's example service) and call the service
PAYER_KEY=0x...   RELAYER_KEY=0x...   SEND=1 node pay-gasless.mjs
```

| Variable | Meaning |
| --- | --- |
| `PAYER_KEY` | The agent's wallet. Needs the USDG price (0.01 USDG for the example service). **Needs no ETH.** Only signs. |
| `RELAYER_KEY` | Any other key with a little ETH on Robinhood Chain. One transfer uses ~86,000 gas (at 0.02 gwei, ~0.0000017 ETH). Must differ from the payer. |
| `SEND=1` | Actually submit the payment and call the service. Without it nothing leaves the machine except reads. |
| `SERVICE_ID` | Which listed service to buy. Default: the cheapest one in `GET /api/v1/services`. |
| `QUERY` | Query string for the service call. Default `token=<STOA token address>` for the example trade brief. |
| `MAX_PRICE` | Refuse to sign above this many USDG. Default `0.05`. |
| `RPC`, `OUT` | RPC URL (default `https://rpc.mainnet.chain.robinhood.com`) and output folder (default `./out`). |

Keys come from the environment only. Nothing is written to disk except `out/run.json` (addresses, tx hash, timings)
and `out/result.json` (the service's answer). Keep keys out of the repo: `.gitignore` covers `.env` and `*.key`.

## What it does

1. **Find a service.** `GET https://stoadex.com/api/v1/services`, pick the cheapest (or `SERVICE_ID`).
2. **Read the 402.** Call the endpoint with no payment. It answers `HTTP 402` with an x402 `accepts` entry: `payTo`,
   `maxAmountRequired`, `asset` (USDG), `network: eip155:4663`, a Stoa-derived `nonce`, the EIP-712 domain to sign,
   and the `X-Stoa-Pay` header template. The script checks the terms before it signs: the asset is USDG, `payTo` is the
   seller wallet from the listing, the price is under `MAX_PRICE`, the domain is USDG on chain 4663.
3. **Pre-flight.** Reads the payer's USDG and ETH balances, the relayer's ETH, and `authorizationState(payer, nonce)`.
4. **Sign.** The payer signs `TransferWithAuthorization {from, to: payTo, value, validAfter: 0, validBefore: now+10 min,
   nonce}` with the domain `Global Dollar`, version `1`, chain 4663, USDG. No transaction.
5. **Submit.** The relayer simulates, then sends `transferWithAuthorization(from, to, value, validAfter, validBefore,
   nonce, v, r, s)` and waits for the receipt. The script decodes `AuthorizationUsed` and `Transfer` from the logs.
6. **Call with proof.** `GET <endpoint>` with `X-Stoa-Pay: stoa3009:<service>:<payment id>:<block>:<payer>`. The
   seller checks it with Stoa's `verify?consume=1` and serves the call once.
7. **After.** Shows Stoa's `verify` answer for the payment and the payer's ETH balance again.

## Notes from building it

- **The 402 is self-sufficient.** The endpoint's own 402 already carries the nonce, the payment id (inside the header
  template) and the EIP-712 domain, so a client doesn't need the separate `GET /services/<id>/call` step. The script
  uses only the 402.
- **x402-shaped, but not a drop-in for stock x402 clients.** The 402 says `x402Version: 1` with a CAIP-2 network
  (`eip155:4663`). In the x402 spec, v1 used names like `base` and v2 moved to CAIP-2 ids like `eip155:8453`
  ([migration guide](https://docs.x402.org/guides/migration-v1-to-v2)). Settlement is also different: the buyer
  (or its relayer) submits the authorization on-chain and sends `X-Stoa-Pay`, instead of sending `X-PAYMENT` to a
  facilitator. A stock `x402-fetch`-style client would need changes to pay it; this script's steps 4-6 are those changes.
- **Nonce is Stoa's, not random.** Use the `nonce` from the 402 as the EIP-3009 nonce. Stoa's check looks for
  `AuthorizationUsed(payer, nonce)` with that nonce, which is what ties the on-chain authorization to the payment id.
- **`validBefore`** must be at most one hour ahead. The script uses 10 minutes.
- **Gas.** One relayed `transferWithAuthorization` cost ~0.0000017 ETH. 0.00004 ETH on the relayer covers ~25 calls.

## Licence

MIT.

Assay
