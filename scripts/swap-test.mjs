/**
 * Testnet swap check with a local test wallet. Mirrors the app's swap path:
 * AmmoraRouteClient quote -> AmmoraSwapClient.prepareExactIn -> execute (approve + swap).
 *
 *   node scripts/swap-test.mjs <wallet.json> [amountIn=0.0005]
 *
 * wallet.json holds { privateKey }. GIWA Sepolia only.
 */
import { readFileSync } from "node:fs";
import {
  AmmoraRouteClient,
  AmmoraSwapClient,
  giwaSepoliaAutoRoute,
  giwaSepoliaAutoRouteCatalog,
  giwaSepoliaAutoRouteDeployment,
  giwaSepoliaAutoRouteDeploymentCatalog,
  giwaSepoliaAutoRoutePoolProfiles,
  resolveAmmoraFinalizedHead,
} from "@ammora-protocol/sdk";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  erc20Abi,
  formatUnits,
  http,
  parseAbi,
  parseUnits,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

const [walletFile, amountText = "0.0005"] = process.argv.slice(2);
if (!walletFile) throw new Error("Usage: node scripts/swap-test.mjs <wallet.json> [amount]");

const deployment = giwaSepoliaAutoRouteDeployment;
const rpc = deployment.chain.rpcUrls[0];
const explorer = deployment.chain.blockExplorerUrl;
const chain = defineChain({
  id: deployment.chain.id,
  name: deployment.chain.name,
  nativeCurrency: deployment.chain.nativeCurrency,
  rpcUrls: { default: { http: [rpc] } },
});
if (chain.id !== 91342) throw new Error(`Refusing to run on chain ${chain.id}`);

const account = privateKeyToAccount(JSON.parse(readFileSync(walletFile, "utf8")).privateKey);
const client = createPublicClient({ chain, transport: http(rpc, { timeout: 20_000, retryCount: 4, retryDelay: 1500 }) });
const wallet = createWalletClient({ account, chain, transport: http(rpc, { timeout: 20_000, retryCount: 4, retryDelay: 1500 }) });

const seed = JSON.parse(readFileSync(new URL("../src/seed-markets.json", import.meta.url), "utf8"));
const market = seed.find((m) => m.status === 1);
const WETH = market.quoteToken;
const amountIn = parseUnits(amountText, market.quoteDecimals);

const balances = async (label) => {
  const [eth, weth, out] = await Promise.all([
    client.getBalance({ address: account.address }),
    client.readContract({ address: WETH, abi: erc20Abi, functionName: "balanceOf", args: [account.address] }),
    client.readContract({ address: market.token, abi: erc20Abi, functionName: "balanceOf", args: [account.address] }),
  ]);
  console.log(`${label}: ETH ${formatUnits(eth, 18)} | WETH ${formatUnits(weth, 18)} | ${market.symbol} ${formatUnits(out, market.decimals)}`);
  return { eth, weth, out };
};

console.log(`Wallet ${account.address}`);
console.log(`Market ${market.symbol} (${market.model}) pool ${market.tradablePool}`);
const before = await balances("Before");

if (before.weth < amountIn) {
  const need = amountIn - before.weth;
  console.log(`Wrapping ${formatUnits(need, 18)} ETH -> WETH`);
  const hash = await wallet.writeContract({
    address: WETH,
    abi: parseAbi(["function deposit() payable"]),
    functionName: "deposit",
    value: need,
  });
  const r = await client.waitForTransactionReceipt({ hash });
  console.log(`  wrap ${r.status}: ${explorer}/tx/${hash}`);
}

// Quote exactly as the app does.
const verificationBlock = await resolveAmmoraFinalizedHead([client], giwaSepoliaAutoRoute.finality);
const routes = await AmmoraRouteClient.create({
  client,
  routeCatalog: giwaSepoliaAutoRouteCatalog,
  deploymentCatalog: giwaSepoliaAutoRouteDeploymentCatalog,
  factoryProfiles: giwaSepoliaAutoRoutePoolProfiles,
  pools: [{ model: market.model, pool: market.tradablePool, baseToken: market.token, quoteToken: market.quoteToken }],
  verificationBlock,
});
const quote = await routes.quoteExactIn({ tokenIn: WETH, tokenOut: market.token, amountIn, slippageBps: 50 });
const hop = quote.hops[0];
console.log(
  `Quote: ${amountText} WETH -> ${formatUnits(quote.expectedAmountOut, market.decimals)} ${market.symbol} ` +
    `(min ${formatUnits(quote.minimumAmountOut, market.decimals)}), model ${hop.model}, pool ${hop.pool}`,
);

// Execute exactly as executeQuotedSwap in src/trading.ts.
const swaps = await AmmoraSwapClient.create(client, {
  deploymentCatalog: giwaSepoliaAutoRouteDeploymentCatalog,
  factoryProfiles: giwaSepoliaAutoRoutePoolProfiles,
});
const prepared = await swaps.prepareExactIn({
  model: hop.model,
  pool: hop.pool,
  tokenIn: WETH,
  amountIn,
  payer: account.address,
  recipient: account.address,
  slippageBps: 50,
  executionMode: "direct-wallet",
});
const result = await prepared.execute(wallet, {
  sendApprovals: true,
  exactApproval: true,
  simulate: true,
  autoRefresh: true,
  onStatus: (s) => console.log(`  status: ${s.type}`),
});
for (const h of result.approvalHashes) console.log(`Approval tx: ${explorer}/tx/${h}`);
console.log(`Swap tx:     ${explorer}/tx/${result.hash}`);
const receipt = await client.waitForTransactionReceipt({ hash: result.hash });
console.log(`Swap receipt status: ${receipt.status}, block ${receipt.blockNumber}`);
if (result.amountReceived !== null && result.amountReceived !== undefined) {
  console.log(`SDK amountReceived: ${formatUnits(result.amountReceived, market.decimals)} ${market.symbol}`);
}
const after = await balances("After ");
console.log(`Received: ${market.symbol} +${formatUnits(after.out - before.out, market.decimals)}`);
