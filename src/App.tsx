import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatUnits, parseEther, type Address } from "viem";
import { GIWA_CHAIN_ID, deployment } from "./chain";
import { Footer } from "./components/Footer";
import { Header } from "./components/Header";
import { MarketList } from "./components/MarketList";
import { SwapCard, type TokenChoice } from "./components/SwapCard";
import { explainError } from "./errors";
import { amountDraft, formatAmount, formatBps, parseAmount, shortAddress } from "./format";
import {
  initialMarkets,
  preferredMarket,
  refreshMarkets,
  saveCachedMarkets,
  type Market,
  type MarketSource,
} from "./markets";
import {
  approvalStillNeeded,
  executeQuotedSwap,
  findMarket,
  isWrappedNative,
  quoteMarket,
  warmRoute,
  wrapEth,
  type QuoteView,
} from "./trading";
import {
  connectWallet,
  formatEth,
  getInjected,
  readEthBalance,
  readTokenBalance,
  readWallet,
  switchToGiwa,
  walletClientFor,
} from "./wallet";

const REFRESH_BUDGET_MS = 8_000;
/** ETH kept back for gas when wrapping or using Max. Swaps on GIWA Sepolia cost far less. */
const GAS_RESERVE = parseEther("0.0002");
/** Below this the wallet cannot pay for even one transaction. */
const GAS_MIN = parseEther("0.000005");
const HIGH_IMPACT_BPS = 500n;
const SLIPPAGE_KEY = "giwa-swap.slippage.v1";

function initialSlippage(): number {
  try {
    const saved = Number(localStorage.getItem(SLIPPAGE_KEY));
    return Number.isInteger(saved) && saved > 0 && saved <= 500 ? saved : 50;
  } catch {
    return 50;
  }
}

function tokenFromUrl(): string | null {
  try {
    const value = new URLSearchParams(window.location.search).get("token");
    return value && /^0x[0-9a-fA-F]{40}$/.test(value) ? value.toLowerCase() : null;
  } catch {
    return null;
  }
}

function writeTokenToUrl(token: Address | null): void {
  try {
    const url = new URL(window.location.href);
    if (token) url.searchParams.set("token", token);
    else url.searchParams.delete("token");
    window.history.replaceState(null, "", url);
  } catch {
    // URL sync is a convenience only.
  }
}

export function App() {
  const [markets, setMarkets] = useState<Market[]>(() => initialMarkets());
  const [source, setSource] = useState<MarketSource | null>("saved");
  const [notice, setNotice] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [listStatus, setListStatus] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(() => initialMarkets().length === 0);
  const [reloadKey, setReloadKey] = useState(0);

  const urlToken = useRef<string | null>(tokenFromUrl());
  const [tokenIn, setTokenIn] = useState<Address | null>(() => startMarket(initialMarkets(), urlToken.current)?.quoteToken ?? null);
  const [tokenOut, setTokenOut] = useState<Address | null>(() => startMarket(initialMarkets(), urlToken.current)?.token ?? null);
  const [amount, setAmount] = useState("0.001");
  const [slippageBps, setSlippageBps] = useState(initialSlippage);

  const [quote, setQuote] = useState<QuoteView | null>(null);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [needsApproval, setNeedsApproval] = useState(false);

  const [account, setAccount] = useState<Address | null>(null);
  const [chainId, setChainId] = useState<number | null>(null);
  const [ethBalance, setEthBalance] = useState<bigint | null>(null);
  const [payBalance, setPayBalance] = useState<bigint | null>(null);
  const [receiveBalance, setReceiveBalance] = useState<bigint | null>(null);
  const [noWallet, setNoWallet] = useState(false);
  const [walletBusy, setWalletBusy] = useState(false);
  const [walletNote, setWalletNote] = useState<string | null>(null);

  const [phase, setPhase] = useState<"idle" | "wrapping" | "preparing" | "approving" | "swapping" | "done">("idle");
  const [swapError, setSwapError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<SwapReceipt | null>(null);

  const requestId = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    const budget = window.setTimeout(() => controller.abort(), REFRESH_BUDGET_MS);
    let alive = true;
    setListError(null);
    setListStatus("Checking for new launches…");
    if (markets.length === 0) setListLoading(true);
    void refreshMarkets(markets, {
      signal: controller.signal,
      onStatus: (message) => {
        if (alive) setListStatus(message);
      },
      onMarkets: (next) => {
        if (!alive) return;
        setMarkets(next);
        saveCachedMarkets(next);
        setListLoading(false);
      },
    })
      .then((result) => {
        if (!alive) return;
        setMarkets(result.markets);
        saveCachedMarkets(result.markets);
        setSource(result.source);
        setNotice(result.notice);
        setListError(result.error);
      })
      .catch((error: unknown) => {
        if (!alive || controller.signal.aborted) return;
        setListError(explainError(error));
      })
      .finally(() => {
        if (!alive) return;
        window.clearTimeout(budget);
        setListLoading(false);
        setListStatus(null);
      });
    return () => {
      alive = false;
      controller.abort();
      window.clearTimeout(budget);
    };
    // Reload is explicit. The in-flight refresh owns the list it started from.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadKey]);

  useEffect(() => {
    const wanted = urlToken.current;
    if (!wanted) return;
    const match = markets.find((item) => item.token.toLowerCase() === wanted);
    if (!match) return;
    urlToken.current = null;
    setTokenIn(match.quoteToken);
    setTokenOut(match.token);
  }, [markets]);

  useEffect(() => {
    if (tokenIn && tokenOut) return;
    const market = preferredMarket(markets);
    if (!market) return;
    setTokenIn(market.quoteToken);
    setTokenOut(market.token);
  }, [markets, tokenIn, tokenOut]);

  const tokens = useMemo(() => tokenChoices(markets), [markets]);
  const payToken = tokens.find((token) => token.address === tokenIn) ?? null;
  const receiveToken = tokens.find((token) => token.address === tokenOut) ?? null;
  const market = useMemo(
    () => (tokenIn && tokenOut ? findMarket(markets, tokenIn, tokenOut) : null),
    [markets, tokenIn, tokenOut],
  );

  useEffect(() => {
    if (market) warmRoute(market);
  }, [market]);

  const refreshBalances = useCallback(async () => {
    if (!account) {
      setEthBalance(null);
      setPayBalance(null);
      setReceiveBalance(null);
      return;
    }
    const [eth, tokenBalance, outBalance] = await withRetry(() =>
      Promise.all([
        readEthBalance(account),
        tokenIn ? readTokenBalance(account, tokenIn) : Promise.resolve(null),
        tokenOut ? readTokenBalance(account, tokenOut) : Promise.resolve(null),
      ]),
    );
    setEthBalance(eth);
    setPayBalance(tokenBalance);
    setReceiveBalance(outBalance);
  }, [account, tokenIn, tokenOut]);

  useEffect(() => {
    // Token balances belong to the selected pair, so clear them until the new read lands.
    setPayBalance(null);
    setReceiveBalance(null);
    let alive = true;
    const load = () => {
      // Keep the last known values on a failed read; the public RPC often rate limits.
      void refreshBalances().catch(() => undefined);
    };
    load();
    const timer = window.setInterval(() => {
      if (alive && document.visibilityState === "visible") load();
    }, 30_000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [refreshBalances, chainId]);

  useEffect(() => {
    try {
      localStorage.setItem(SLIPPAGE_KEY, String(slippageBps));
    } catch {
      // Private mode can block storage.
    }
  }, [slippageBps]);

  useEffect(() => {
    const provider = getInjected();
    void readWallet()
      .then((wallet) => {
        if (!wallet) return;
        setAccount(wallet.address);
        setChainId(wallet.chainId);
      })
      .catch(() => undefined);
    if (!provider?.on) return;
    const onAccounts = (...args: unknown[]) => {
      const accounts = args[0];
      const next = Array.isArray(accounts) ? accounts[0] : null;
      setAccount(typeof next === "string" ? (next as Address) : null);
      if (!next) setChainId(null);
    };
    const onChain = (...args: unknown[]) => {
      const value = args[0];
      if (typeof value === "string") setChainId(Number.parseInt(value, 16));
    };
    provider.on("accountsChanged", onAccounts);
    provider.on("chainChanged", onChain);
    return () => {
      provider.removeListener?.("accountsChanged", onAccounts);
      provider.removeListener?.("chainChanged", onChain);
    };
  }, []);

  useEffect(() => {
    if (tokenIn && tokenOut && tokenIn.toLowerCase() === tokenOut.toLowerCase()) {
      setQuote(null);
      setQuoteError("Choose two different tokens.");
      setQuoteLoading(false);
      return;
    }
    if (!tokenIn || !tokenOut || !market) {
      setQuote(null);
      setQuoteError(tokenIn && tokenOut && markets.length > 0 ? "These tokens do not share a launch market." : null);
      setQuoteLoading(false);
      return;
    }
    const payDecimals =
      tokenIn.toLowerCase() === market.quoteToken.toLowerCase() ? market.quoteDecimals : market.decimals;
    const draft = amountDraft(amount, payDecimals);
    if (draft === "empty") {
      setQuote(null);
      setQuoteError(null);
      setQuoteLoading(false);
      return;
    }
    if (draft === "invalid") {
      setQuote(null);
      setQuoteError("Enter an amount that fits this token's decimals.");
      setQuoteLoading(false);
      return;
    }
    if (draft === "partial") {
      setQuoteError(null);
      setQuoteLoading(true);
      return;
    }
    const parsed = parseAmount(amount, payDecimals);
    if (!parsed) return;

    let debounce = 0;
    let kill = 0;
    let interval = 0;
    const run = () => {
      window.clearTimeout(kill);
      const id = ++requestId.current;
      setQuoteLoading(true);
      setQuoteError(null);
      kill = window.setTimeout(() => {
        if (id !== requestId.current) return;
        setQuote(null);
        setQuoteError("The quote timed out. Try the amount again.");
        setQuoteLoading(false);
      }, 21_000);
      void quoteMarket({
        market,
        tokenIn,
        tokenOut,
        amountIn: parsed,
        slippageBps,
      })
        .then((next) => {
          if (id !== requestId.current) return;
          if (next.amountIn !== parsed || next.slippageBps !== slippageBps) return;
          window.clearTimeout(kill);
          setQuote(next);
          setQuoteError(null);
          setQuoteLoading(false);
        })
        .catch((error: unknown) => {
          if (id !== requestId.current) return;
          window.clearTimeout(kill);
          setQuote(null);
          setQuoteError(explainError(error));
          setQuoteLoading(false);
        });
    };
    debounce = window.setTimeout(run, 280);
    interval = window.setInterval(() => {
      // Keep the shared RPC budget for visible tabs.
      if (document.visibilityState === "visible") run();
    }, 20_000);
    return () => {
      window.clearTimeout(debounce);
      window.clearTimeout(kill);
      window.clearInterval(interval);
      requestId.current += 1;
    };
  }, [amount, market?.decimals, market?.model, market?.quoteDecimals, market?.status, market?.tradablePool, slippageBps, tokenIn, tokenOut]);

  useEffect(() => {
    if (!account || !quote) {
      setNeedsApproval(false);
      return;
    }
    let cancelled = false;
    void approvalStillNeeded(account, quote.approvals)
      .then((needed) => {
        if (!cancelled) setNeedsApproval(needed);
      })
      .catch(() => {
        if (!cancelled) setNeedsApproval(quote.approvals.length > 0);
      });
    return () => {
      cancelled = true;
    };
  }, [account, quote]);

  const wrongNetwork = account !== null && chainId !== GIWA_CHAIN_ID;
  const parsedAmount = payToken ? parseAmount(amount, payToken.decimals) : null;
  const quoteCurrent =
    quote &&
    parsedAmount &&
    tokenIn &&
    tokenOut &&
    quote.amountIn === parsedAmount &&
    quote.slippageBps === slippageBps &&
    quote.tokenIn.toLowerCase() === tokenIn.toLowerCase() &&
    quote.tokenOut.toLowerCase() === tokenOut.toLowerCase()
      ? quote
      : null;
  const payIsWeth = isWrappedNative(tokenIn);
  const shortfall =
    payBalance !== null && parsedAmount !== null && payBalance < parsedAmount ? parsedAmount - payBalance : 0n;
  const wrapAmount =
    payIsWeth && shortfall > 0n && ethBalance !== null && ethBalance >= shortfall + GAS_RESERVE ? shortfall : 0n;
  const insufficient = shortfall > 0n && wrapAmount === 0n;
  const noGas = ethBalance !== null && ethBalance < GAS_MIN;
  const highImpact =
    quoteCurrent?.priceImpactBps !== null && quoteCurrent?.priceImpactBps !== undefined
      ? quoteCurrent.priceImpactBps >= HIGH_IMPACT_BPS
      : false;
  const swapping =
    phase === "wrapping" || phase === "preparing" || phase === "approving" || phase === "swapping";
  const maxAmount =
    payBalance === null || !payToken
      ? null
      : payIsWeth && ethBalance !== null && ethBalance > GAS_RESERVE
        ? payBalance + ethBalance - GAS_RESERVE
        : payBalance;

  let buttonLabel = "Connect wallet";
  // While a transaction is in flight its step wins over background quote refreshes.
  if (account && phase === "wrapping") buttonLabel = "Wrapping ETH…";
  else if (account && phase === "preparing") buttonLabel = "Preparing…";
  else if (account && phase === "approving") buttonLabel = "Approve in wallet…";
  else if (account && phase === "swapping") buttonLabel = "Confirm swap…";
  else if (account && wrongNetwork) buttonLabel = "Switch to GIWA Sepolia";
  else if (account && !parsedAmount) buttonLabel = "Enter an amount";
  else if (account && quoteError) buttonLabel = "No route";
  else if (account && quoteLoading && !quoteCurrent) buttonLabel = "Quoting…";
  else if (account && (payBalance === null || ethBalance === null)) buttonLabel = "Checking balance…";
  else if (account && insufficient) buttonLabel = `Insufficient ${payToken?.symbol ?? "balance"}`;
  else if (account && noGas) buttonLabel = "Not enough ETH for gas";
  else if (account && phase === "wrapping") buttonLabel = "Wrapping ETH…";
  else if (account && phase === "approving") buttonLabel = "Approve in wallet…";
  else if (account && phase === "swapping") buttonLabel = "Confirm swap…";
  else if (account && phase === "preparing") buttonLabel = "Preparing…";
  else if (account && wrapAmount > 0n)
    buttonLabel = `Wrap ${formatAmount(wrapAmount, 18)} ETH and swap`;
  else if (account && needsApproval) buttonLabel = `Approve ${payToken?.symbol ?? "token"} and swap`;
  else if (account && highImpact) buttonLabel = "Swap anyway";
  else if (account) buttonLabel = "Swap";

  const buttonDisabled =
    swapping ||
    (account !== null &&
      !wrongNetwork &&
      (!parsedAmount ||
        Boolean(quoteError) ||
        insufficient ||
        noGas ||
        !quoteCurrent ||
        payBalance === null ||
        ethBalance === null));

  async function onConnect() {
    setWalletBusy(true);
    setWalletNote(null);
    try {
      const wallet = await connectWallet();
      setAccount(wallet.address);
      setChainId(wallet.chainId);
      if (wallet.chainId !== GIWA_CHAIN_ID) {
        const next = await switchToGiwa();
        setChainId(next);
      }
    } catch (error) {
      setNoWallet(!getInjected());
      setWalletNote(explainError(error));
    } finally {
      setWalletBusy(false);
    }
  }

  async function onSwitch() {
    setWalletBusy(true);
    setWalletNote(null);
    try {
      setChainId(await switchToGiwa());
    } catch (error) {
      setWalletNote(explainError(error));
    } finally {
      setWalletBusy(false);
    }
  }

  async function onAction() {
    if (!account) {
      await onConnect();
      return;
    }
    if (wrongNetwork) {
      await onSwitch();
      return;
    }
    if (!quoteCurrent || !parsedAmount) return;
    setSwapError(null);
    setReceipt(null);
    const wallet = walletClientFor(account);
    let wrapHash: string | null = null;
    try {
      if (wrapAmount > 0n) {
        setPhase("wrapping");
        wrapHash = await wrapEth({ account, wallet, amount: wrapAmount });
      }
      setPhase("preparing");
      const result = await executeQuotedSwap({
        quote: quoteCurrent,
        account,
        wallet,
        slippageBps,
        onPhase: setPhase,
      });
      // Read the new balances before re-enabling the button, so a second click cannot reuse old ones.
      await refreshBalances().catch(() => undefined);
      setReceipt({
        hash: result.hash,
        approvalHashes: result.approvalHashes,
        wrapHash,
        received:
          result.amountReceived !== null && receiveToken
            ? `${formatAmount(result.amountReceived, receiveToken.decimals)} ${receiveToken.symbol}`
            : null,
      });
      setPhase("done");
    } catch (error) {
      setPhase("idle");
      const message = explainError(error);
      setSwapError(wrapHash ? `ETH was wrapped to WETH, but the swap did not finish: ${message}` : message);
      void refreshBalances().catch(() => undefined);
    }
  }

  const outputLabel = quoteCurrent && receiveToken
    ? formatAmount(quoteCurrent.expectedAmountOut, receiveToken.decimals)
    : quoteLoading
      ? "…"
      : "—";
  const minOutLabel = quoteCurrent && receiveToken
    ? `${formatAmount(quoteCurrent.minimumAmountOut, receiveToken.decimals)} ${receiveToken.symbol}`
    : null;
  const feeLabel = quoteCurrent
    ? quoteCurrent.feeAmount === null
      ? "Included in the route"
      : `${formatAmount(quoteCurrent.feeAmount, feeDecimals(quoteCurrent, tokens))} ${feeSymbol(quoteCurrent, tokens)}`
    : "";

  return (
    <div className="page">
      <Header
        connected={account !== null}
        address={account}
        chainId={chainId}
        ethLabel={ethBalance === null ? null : formatEth(ethBalance)}
        busy={walletBusy}
        onConnect={() => void onConnect()}
        onSwitch={() => void onSwitch()}
      />
      <main>
        <SwapCard
          tokens={tokens}
          tokenIn={tokenIn}
          tokenOut={tokenOut}
          amount={amount}
          onAmount={(value) => {
            setAmount(value);
            setPhase("idle");
            setReceipt(null);
            setSwapError(null);
          }}
          onPick={(side, address) => {
            if (side === "in") setTokenIn(address);
            else setTokenOut(address);
            setPhase("idle");
            setReceipt(null);
            setSwapError(null);
          }}
          onFlip={() => {
            setTokenIn(tokenOut);
            setTokenOut(tokenIn);
            setPhase("idle");
            setReceipt(null);
            setSwapError(null);
          }}
          slippageBps={slippageBps}
          onSlippage={setSlippageBps}
          disabled={swapping}
          balanceLabel={
            payBalance !== null && payToken
              ? `${formatAmount(payBalance, payToken.decimals)} ${payToken.symbol}` +
                (payIsWeth && ethBalance !== null ? ` · ${formatEth(ethBalance)} ETH` : "")
              : null
          }
          receiveBalanceLabel={
            receiveBalance !== null && receiveToken
              ? `${formatAmount(receiveBalance, receiveToken.decimals)} ${receiveToken.symbol}`
              : null
          }
          onMax={
            maxAmount !== null && maxAmount > 0n && payToken
              ? () => {
                  setAmount(formatUnits(maxAmount, payToken.decimals));
                  setPhase("idle");
                  setReceipt(null);
                  setSwapError(null);
                }
              : null
          }
          warning={
            quoteCurrent && highImpact && quoteCurrent.priceImpactBps !== null
              ? `High price impact: ${formatBps(Number(quoteCurrent.priceImpactBps))}. You may get much less than the market price.`
              : quoteCurrent && wrapAmount > 0n
                ? `You have ${payToken?.symbol ?? "WETH"} short by ${formatAmount(wrapAmount, 18)}. The app wraps that much ETH first (one extra wallet confirmation).`
                : null
          }
          noWallet={noWallet}
          outputLabel={outputLabel}
          minOutLabel={minOutLabel}
          quoteLoading={quoteLoading}
          quoteError={quoteError}
          details={
            quoteCurrent
              ? {
                  model: quoteCurrent.model.toUpperCase(),
                  pool: quoteCurrent.pool,
                  block: quoteCurrent.quoteBlockNumber.toLocaleString("en-US"),
                  impact: quoteCurrent.priceImpactBps === null ? "—" : formatBps(Number(quoteCurrent.priceImpactBps)),
                  fee: feeLabel,
                  approval: !account
                    ? quoteCurrent.approvals.length === 0
                      ? "Not required"
                      : "Your wallet approves this if it is needed"
                    : needsApproval && quoteCurrent.approvals[0]
                      ? `${payToken?.symbol ?? "Token"} → ${shortAddress(quoteCurrent.approvals[0].spender)}`
                      : quoteCurrent.approvals.length === 0
                        ? "Not required"
                        : "Already approved",
                  expiresAtMs: quoteCurrent.expiresAtMs,
                }
              : null
          }
          buttonLabel={buttonLabel}
          buttonDisabled={buttonDisabled}
          onAction={() => void onAction()}
          note={
            swapError ??
            walletNote ??
            (quoteCurrent
              ? `Quote refreshes every 20 seconds. SDK deadline is 20 minutes. Deployment ${deployment.slot}.`
              : null)
          }
          receipt={receipt}
        />
        <MarketList
          markets={markets}
          loading={listLoading}
          status={listStatus}
          notice={notice}
          error={listError}
          source={source}
          selected={tokenOut}
          onSelect={(market) => {
            setTokenIn(market.quoteToken);
            setTokenOut(market.token);
            writeTokenToUrl(market.token);
            setPhase("idle");
            setReceipt(null);
            setSwapError(null);
          }}
          onRetry={() => setReloadKey((key) => key + 1)}
        />
      </main>
      <Footer />
    </div>
  );
}

export type SwapReceipt = {
  hash: string;
  approvalHashes: readonly string[];
  wrapHash: string | null;
  received: string | null;
};

async function withRetry<T>(run: () => Promise<T>, attempts = 4): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      last = error;
      if (attempt < attempts - 1) await new Promise((resolve) => setTimeout(resolve, 1_000 * 2 ** attempt));
    }
  }
  throw last;
}

function startMarket(markets: Market[], token: string | null): Market | null {
  if (token) {
    const match = markets.find((market) => market.token.toLowerCase() === token);
    if (match) return match;
  }
  return preferredMarket(markets);
}

function tokenChoices(markets: Market[]): TokenChoice[] {
  const map = new Map<string, TokenChoice>();
  for (const market of markets) {
    map.set(market.quoteToken.toLowerCase(), {
      address: market.quoteToken,
      symbol: market.quoteSymbol,
      name: market.quoteName,
      decimals: market.quoteDecimals,
    });
  }
  for (const market of markets) {
    map.set(market.token.toLowerCase(), {
      address: market.token,
      symbol: market.symbol,
      name: market.name,
      decimals: market.decimals,
    });
  }
  return [...map.values()];
}

function feeDecimals(quote: QuoteView, tokens: TokenChoice[]): number {
  return tokens.find((token) => token.address.toLowerCase() === quote.feeToken?.toLowerCase())?.decimals ?? 18;
}

function feeSymbol(quote: QuoteView, tokens: TokenChoice[]): string {
  return tokens.find((token) => token.address.toLowerCase() === quote.feeToken?.toLowerCase())?.symbol ?? "fee";
}
