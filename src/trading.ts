import {
  AmmoraRouteClient,
  AmmoraSwapClient,
  giwaSepoliaAutoRoute,
  giwaSepoliaAutoRouteCatalog,
  giwaSepoliaAutoRouteDeploymentCatalog,
  giwaSepoliaAutoRoutePoolProfiles,
  resolveAmmoraFinalizedHead,
  type AmmoraSwapModel,
  type ERC20ApprovalRequirement,
} from "@ammora-protocol/sdk";
import {
  erc20Abi,
  parseAbi,
  type Address,
  type Hash,
  type WalletClient,
} from "viem";
import { WRAPPED_NATIVE, giwaChain, quoteClient } from "./chain";
import type { Market } from "./markets";

export type QuoteView = {
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  expectedAmountOut: bigint;
  minimumAmountOut: bigint;
  priceImpactBps: bigint | null;
  feeAmount: bigint | null;
  feeToken: Address | null;
  quoteBlockNumber: bigint;
  expiresAtMs: number;
  pool: Address;
  model: AmmoraSwapModel;
  slippageBps: number;
  approvals: readonly ERC20ApprovalRequirement[];
};

const QUOTE_TIMEOUT_MS = 20_000;
const ROUTE_CLIENT_TTL_MS = 5 * 60_000;

const SWAP_MODELS = new Set<AmmoraSwapModel>(["almm", "concentrated", "compounding", "dbc"]);

let swapClientPromise: Promise<AmmoraSwapClient> | null = null;
const routeCache = new Map<string, { at: number; client: Promise<AmmoraRouteClient> }>();

function getSwapClient(): Promise<AmmoraSwapClient> {
  swapClientPromise ??= AmmoraSwapClient.create(quoteClient, {
    deploymentCatalog: giwaSepoliaAutoRouteDeploymentCatalog,
    factoryProfiles: giwaSepoliaAutoRoutePoolProfiles,
  });
  return swapClientPromise;
}

export function warmRoute(market: Market): void {
  void getRouteClient(market).catch(() => undefined);
}

function getRouteClient(market: Market): Promise<AmmoraRouteClient> {
  const key = `${market.model}:${market.tradablePool.toLowerCase()}`;
  const cached = routeCache.get(key);
  // Building a route client verifies the pool's code and config with ~20 RPC reads.
  // That does not change between quotes, so reuse it; prices are read fresh on every quote.
  if (cached && Date.now() - cached.at < ROUTE_CLIENT_TTL_MS) return cached.client;
  const client = (async () => {
    const verificationBlock = await resolveAmmoraFinalizedHead(
      [quoteClient],
      giwaSepoliaAutoRoute.finality,
    );
    return AmmoraRouteClient.create({
      client: quoteClient,
      routeCatalog: giwaSepoliaAutoRouteCatalog,
      deploymentCatalog: giwaSepoliaAutoRouteDeploymentCatalog,
      factoryProfiles: giwaSepoliaAutoRoutePoolProfiles,
      pools: [
        {
          model: market.model,
          pool: market.tradablePool,
          baseToken: market.token,
          quoteToken: market.quoteToken,
        },
      ],
      verificationBlock,
    });
  })();
  routeCache.set(key, { at: Date.now(), client });
  client.catch(() => routeCache.delete(key));
  return client;
}

export function findMarket(
  markets: readonly Market[],
  tokenIn: Address,
  tokenOut: Address,
): Market | null {
  const left = tokenIn.toLowerCase();
  const right = tokenOut.toLowerCase();
  const matches = markets.filter((market) => {
    const base = market.token.toLowerCase();
    const quote = market.quoteToken.toLowerCase();
    return (base === left && quote === right) || (base === right && quote === left);
  });
  return (
    matches.find((market) => market.status === 1) ??
    matches.find((market) => market.status === 3) ??
    matches[0] ??
    null
  );
}

export async function quoteMarket(input: {
  market: Market;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  slippageBps: number;
}): Promise<QuoteView> {
  return withTimeout(quoteMarketAttempts(input), QUOTE_TIMEOUT_MS);
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Quote timed out")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function quoteMarketAttempts(input: {
  market: Market;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  slippageBps: number;
}): Promise<QuoteView> {
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const quote = await quoteMarketOnce(input);
      if (quote.amountIn !== input.amountIn) {
        throw new Error("Quote amount did not match the request.");
      }
      return quote;
    } catch (error) {
      last = error;
      if (!isRateLimit(error) || attempt === 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1_500 * (attempt + 1)));
    }
  }
  throw last;
}

async function quoteMarketOnce(input: {
  market: Market;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  slippageBps: number;
}): Promise<QuoteView> {
  if (input.market.status === 2) {
    throw new Error("This curve is ready to migrate. Trading resumes after the graduated pool is created.");
  }
  if (input.market.status === 0) {
    throw new Error("This launch is not active yet.");
  }

  try {
    const routes = await getRouteClient(input.market);
    const quote = await routes.quoteExactIn({
      tokenIn: input.tokenIn,
      tokenOut: input.tokenOut,
      amountIn: input.amountIn,
      slippageBps: input.slippageBps,
    });
    const hop = quote.hops[0];
    if (!hop || !isSwapModel(hop.model)) {
      throw new Error("No direct swap route for this pair.");
    }
    return {
      tokenIn: quote.tokenIn,
      tokenOut: quote.tokenOut,
      amountIn: quote.amountIn,
      expectedAmountOut: quote.expectedAmountOut,
      minimumAmountOut: quote.minimumAmountOut,
      priceImpactBps: quote.priceImpactBps,
      feeAmount: quote.fees.total,
      feeToken: quote.fees.token,
      quoteBlockNumber: quote.quoteBlockNumber,
      expiresAtMs: quote.expiresAtMs,
      pool: hop.pool,
      model: hop.model,
      slippageBps: input.slippageBps,
      approvals: quote.approvals,
    };
  } catch (routeError) {
    // A rate limit is not a pricing failure: asking the swap client would only send the same
    // reads again. Let quoteMarketAttempts back off and retry instead.
    if (isRateLimit(routeError)) throw routeError;
    const swaps = await getSwapClient();
    try {
      const prepared = await swaps.prepareExactIn({
        model: input.market.model,
        pool: input.market.tradablePool,
        tokenIn: input.tokenIn,
        amountIn: input.amountIn,
        payer: "0x0000000000000000000000000000000000000001",
        recipient: "0x0000000000000000000000000000000000000001",
        slippageBps: input.slippageBps,
        executionMode: "direct-wallet",
      });
      if (prepared.quote.tokenOut.toLowerCase() !== input.tokenOut.toLowerCase()) {
        throw routeError;
      }
      return {
        tokenIn: prepared.quote.tokenIn,
        tokenOut: prepared.quote.tokenOut,
        amountIn: prepared.quote.amountIn,
        expectedAmountOut: prepared.quote.expectedAmountOut,
        minimumAmountOut: prepared.quote.minimumAmountOut,
        priceImpactBps: prepared.quote.priceImpactBps,
        feeAmount: prepared.quote.feeAmount,
        feeToken: prepared.quote.feeToken,
        quoteBlockNumber: prepared.quote.quoteBlockNumber,
        expiresAtMs: prepared.quote.expiresAtMs,
        pool: prepared.quote.pool,
        model: prepared.quote.model,
        slippageBps: input.slippageBps,
        approvals: prepared.approvalRequirements,
      };
    } catch (swapError) {
      if (routeError instanceof Error && /No route|not active|ready to migrate/i.test(routeError.message)) {
        throw swapError;
      }
      throw swapError instanceof Error ? swapError : routeError;
    }
  }
}

function isRateLimit(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; current && depth < 5; depth += 1) {
    const value = current as { message?: unknown; details?: unknown; status?: unknown; code?: unknown; cause?: unknown };
    if (value.status === 429 || value.code === -32016) return true;
    const text = `${typeof value.message === "string" ? value.message : ""} ${typeof value.details === "string" ? value.details : ""}`;
    if (/429|rate limit|over rate/i.test(text)) return true;
    current = value.cause;
  }
  return false;
}

function isBusyRpc(error: unknown): boolean {
  if (isRateLimit(error)) return true;
  const code = (error as { code?: unknown })?.code;
  return code === "AMMORA_SDK_RPC_UNAVAILABLE";
}

function isSwapModel(model: string): model is AmmoraSwapModel {
  return SWAP_MODELS.has(model as AmmoraSwapModel);
}

export async function approvalStillNeeded(
  owner: Address,
  approvals: readonly ERC20ApprovalRequirement[],
): Promise<boolean> {
  if (approvals.length === 0) return false;
  const allowances = await Promise.all(
    approvals.map((approval) =>
      quoteClient.readContract({
        address: approval.token,
        abi: erc20Abi,
        functionName: "allowance",
        args: [owner, approval.spender],
      }),
    ),
  );
  return approvals.some((approval, index) => allowances[index] < approval.amount);
}

const wethAbi = parseAbi(["function deposit() payable", "function withdraw(uint256 amount)"]);

/** Stand-in address for native ETH in the token picker. Pools only trade WETH. */
export const NATIVE_ETH = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE" as Address;

export function isNativeEth(token: Address | null): boolean {
  return token !== null && token.toLowerCase() === NATIVE_ETH.toLowerCase();
}

/** The token a pool sees: native ETH trades as WETH. */
export function poolToken(token: Address | null): Address | null {
  return isNativeEth(token) ? WRAPPED_NATIVE : token;
}

export function isWrappedNative(token: Address | null): boolean {
  return token !== null && token.toLowerCase() === WRAPPED_NATIVE.toLowerCase();
}

/** Wrap native ETH into WETH and wait for the receipt. */
export async function wrapEth(input: { account: Address; wallet: WalletClient; amount: bigint }): Promise<Hash> {
  const hash = await input.wallet.writeContract({
    account: input.account,
    chain: giwaChain,
    address: WRAPPED_NATIVE,
    abi: wethAbi,
    functionName: "deposit",
    value: input.amount,
  });
  const receipt = await quoteClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (receipt.status !== "success") throw new Error("Wrapping ETH failed on chain.");
  return hash;
}

/** Unwrap WETH back to native ETH and wait for the receipt. */
export async function unwrapEth(input: { account: Address; wallet: WalletClient; amount: bigint }): Promise<Hash> {
  const hash = await input.wallet.writeContract({
    account: input.account,
    chain: giwaChain,
    address: WRAPPED_NATIVE,
    abi: wethAbi,
    functionName: "withdraw",
    args: [input.amount],
  });
  const receipt = await quoteClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (receipt.status !== "success") throw new Error("Unwrapping WETH failed on chain.");
  return hash;
}

export async function executeQuotedSwap(input: {
  quote: QuoteView;
  account: Address;
  wallet: WalletClient;
  slippageBps: number;
  onPhase: (phase: "approving" | "swapping") => void;
}): Promise<{ hash: Hash; approvalHashes: readonly Hash[]; amountReceived: bigint | null }> {
  const swaps = await getSwapClient();
  // Preparing only reads chain state, so it is safe to retry when the public RPC is busy.
  let prepared: Awaited<ReturnType<AmmoraSwapClient["prepareExactIn"]>> | null = null;
  for (let attempt = 0; prepared === null; attempt += 1) {
    try {
      prepared = await swaps.prepareExactIn({
        model: input.quote.model,
        pool: input.quote.pool,
        tokenIn: input.quote.tokenIn,
        amountIn: input.quote.amountIn,
        payer: input.account,
        recipient: input.account,
        slippageBps: input.slippageBps,
        executionMode: "direct-wallet",
      });
    } catch (error) {
      if (attempt >= 3 || !isBusyRpc(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1_500 * (attempt + 1)));
    }
  }
  const result = await prepared.execute(input.wallet, {
    sendApprovals: true,
    exactApproval: true,
    simulate: true,
    autoRefresh: true,
    onStatus: (status) => {
      if (status.type.startsWith("approval")) input.onPhase("approving");
      if (status.type.startsWith("swap")) input.onPhase("swapping");
    },
  });
  return {
    hash: result.hash,
    approvalHashes: result.approvalHashes,
    amountReceived: result.amountReceived,
  };
}
