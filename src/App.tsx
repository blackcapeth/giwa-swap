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
  readCurvePrices,
  refreshMarkets,
  saveCachedMarkets,
  type Market,
  type MarketSource,
} from "./markets";
import {
  approvalStillNeeded,
  executeQuotedSwap,
  findMarket,
  isNativeEth,
  isWrappedNative,
  NATIVE_ETH,
  poolToken,
  quoteMarket,
  unwrapEth,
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
const DISCONNECTED_KEY = "giwa-swap.disconnected.v1";

function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeFlag(key: string, on: boolean): void {
  try {
    if (on) localStorage.setItem(key, "1");
    else localStorage.removeItem(key);
  } catch {
    // Private mode can block storage.
  }
}

/** Default pay token for a launch: native ETH when the pool trades WETH. */
function payTokenFor(market: Market): Address {
  return isWrappedNative(market.quoteToken) ? NATIVE_ETH : market.quoteToken;
}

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
  const [prices, setPrices] = useState<ReadonlyMap<string, number>>(() => new Map());

  const urlToken = useRef<string | null>(tokenFromUrl());
  const [tokenIn, setTokenIn] = useState<Address | null>(() => {
    const start = startMarket(initialMarkets(), urlToken.current);
    return start ? payTokenFor(start) : null;
  });
  const [tokenOut, setTokenOut] = useState<Address | null>(() => startMarket(initialMarkets(), urlToken.current)?.token ?? null);
  const [amount, setAmount] = useState("0.001");
  const [slippageBps, setSlippageBps] = useState(initialSlippage);

  const [quote, setQuote] = useState<QuoteView | null>(null);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  /** null while the allowance check for the current quote is still running. */
  const [needsApproval, setNeedsApproval] = useState<boolean | null>(false);

  const [account, setAccount] = useState<Address | null>(null);
  const [chainId, setChainId] = useState<number | null>(null);
  const [ethBalance, setEthBalance] = useState<bigint | null>(null);
  const [payBalance, setPayBalance] = useState<bigint | null>(null);
  const [receiveBalance, setReceiveBalance] = useState<bigint | null>(null);
  const [noWallet, setNoWallet] = useState(false);
  const [walletBusy, setWalletBusy] = useState(false);
  const [walletNote, setWalletNote] = useState<string | null>(null);

  const [phase, setPhase] = useState<
    "idle" | "wrapping" | "preparing" | "approving" | "swapping" | "unwrapping" | "done"
  >("idle");
  const [swapError, setSwapError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<SwapReceipt | null>(null);

  const requestId = useRef(0);
  const accountRef = useRef<Address | null>(null);
  accountRef.current = account;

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
    setTokenIn(payTokenFor(match));
    setTokenOut(match.token);
  }, [markets]);

  useEffect(() => {
    if (tokenIn && tokenOut) return;
    const market = preferredMarket(markets);
    if (!market) return;
    setTokenIn(payTokenFor(market));
    setTokenOut(market.token);
  }, [markets, tokenIn, tokenOut]);

  // Curve prices: read once the list is in, then every minute while the tab is visible.
  const priceKey = markets.map((item) => `${item.token}:${item.status}`).join(",");
  useEffect(() => {
    let alive = true;
    let retry = 0;
    const expected = markets.filter((item) => item.model === "dbc" && (item.status === 1 || item.status === 2)).length;
    const load = (allowRetry: boolean) => {
      void readCurvePrices(markets).then((next) => {
        if (!alive) return;
        // Keep earlier prices for curves the busy RPC did not answer this time.
        if (next.size > 0) setPrices((previous) => new Map([...previous, ...next]));
        if (allowRetry && next.size < expected) retry = window.setTimeout(() => load(false), 8_000);
      });
    };
    const first = window.setTimeout(() => load(true), 1_500);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") load(true);
    }, 60_000);
    return () => {
      alive = false;
      window.clearTimeout(first);
      window.clearTimeout(retry);
      window.clearInterval(timer);
    };
    // priceKey covers the parts of `markets` that matter here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [priceKey]);

  const tokens = useMemo(() => tokenChoices(markets), [markets]);
  const payToken = tokens.find((token) => token.address === tokenIn) ?? null;
  const receiveToken = tokens.find((token) => token.address === tokenOut) ?? null;
  const poolIn = poolToken(tokenIn);
  const poolOut = poolToken(tokenOut);
  const payIsEth = isNativeEth(tokenIn);
  const receiveIsEth = isNativeEth(tokenOut);
  const market = useMemo(
    () => (poolIn && poolOut ? findMarket(markets, poolIn, poolOut) : null),
    [markets, poolIn, poolOut],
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
        tokenIn ? (isNativeEth(tokenIn) ? readEthBalance(account) : readTokenBalance(account, tokenIn)) : Promise.resolve(null),
        tokenOut ? (isNativeEth(tokenOut) ? readEthBalance(account) : readTokenBalance(account, tokenOut)) : Promise.resolve(null),
      ]),
    );
    // Drop a read that finished after a disconnect or an account switch.
    if (accountRef.current !== account) return;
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
    // A visitor who pressed Disconnect stays disconnected until they connect again.
    void (readFlag(DISCONNECTED_KEY) ? Promise.resolve(null) : readWallet())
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
      if (next && readFlag(DISCONNECTED_KEY)) return;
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
    if (poolIn && poolOut && poolIn.toLowerCase() === poolOut.toLowerCase()) {
      setQuote(null);
      setQuoteError(
        tokenIn?.toLowerCase() === tokenOut?.toLowerCase()
          ? "Choose two different tokens."
          : "ETH and WETH are the same asset here. Pick a launch token on the other side.",
      );
      setQuoteLoading(false);
      return;
    }
    if (!poolIn || !poolOut || !market) {
      setQuote(null);
      setQuoteError(poolIn && poolOut && markets.length > 0 ? "These tokens do not share a launch market." : null);
      setQuoteLoading(false);
      return;
    }
    const payDecimals =
      poolIn.toLowerCase() === market.quoteToken.toLowerCase() ? market.quoteDecimals : market.decimals;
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
        tokenIn: poolIn,
        tokenOut: poolOut,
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
  }, [amount, market?.decimals, market?.model, market?.quoteDecimals, market?.status, market?.tradablePool, slippageBps, poolIn, poolOut]);

  useEffect(() => {
    if (!account || !quote) {
      setNeedsApproval(false);
      return;
    }
    let cancelled = false;
    setNeedsApproval(quote.approvals.length === 0 ? false : null);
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
    poolIn &&
    poolOut &&
    quote.amountIn === parsedAmount &&
    quote.slippageBps === slippageBps &&
    quote.tokenIn.toLowerCase() === poolIn.toLowerCase() &&
    quote.tokenOut.toLowerCase() === poolOut.toLowerCase()
      ? quote
      : null;
  const payIsWeth = isWrappedNative(tokenIn);
  const shortfall =
    payBalance !== null && parsedAmount !== null && payBalance < parsedAmount ? parsedAmount - payBalance : 0n;
  // Paying ETH wraps the whole amount; paying WETH wraps only what is missing.
  const wrapAmount = payIsEth
    ? parsedAmount !== null && ethBalance !== null && ethBalance >= parsedAmount + GAS_RESERVE
      ? parsedAmount
      : 0n
    : payIsWeth && shortfall > 0n && ethBalance !== null && ethBalance >= shortfall + GAS_RESERVE
      ? shortfall
      : 0n;
  const insufficient = payIsEth
    ? parsedAmount !== null && ethBalance !== null && ethBalance < parsedAmount + GAS_RESERVE
    : shortfall > 0n && wrapAmount === 0n;
  const approvalSymbol = payIsEth ? "WETH" : payToken?.symbol ?? "token";
  const noGas = ethBalance !== null && ethBalance < GAS_MIN;
  const highImpact =
    quoteCurrent?.priceImpactBps !== null && quoteCurrent?.priceImpactBps !== undefined
      ? quoteCurrent.priceImpactBps >= HIGH_IMPACT_BPS
      : false;
  const swapping =
    phase === "wrapping" ||
    phase === "preparing" ||
    phase === "approving" ||
    phase === "swapping" ||
    phase === "unwrapping";
  const maxAmount =
    payBalance === null || !payToken
      ? null
      : payIsEth
        ? ethBalance !== null && ethBalance > GAS_RESERVE
          ? ethBalance - GAS_RESERVE
          : 0n
        : payIsWeth && ethBalance !== null && ethBalance > GAS_RESERVE
          ? payBalance + ethBalance - GAS_RESERVE
          : payBalance;
  const steps = [
    wrapAmount > 0n ? "wrap" : null,
    needsApproval ? "approve" : null,
    "swap",
    receiveIsEth ? "unwrap" : null,
  ].filter((step): step is string => step !== null);
  const stepsLabel =
    steps.length === 1
      ? "Swap"
      : `${steps.slice(0, -1).join(", ").replace(/^./, (c) => c.toUpperCase())} and ${steps[steps.length - 1]}`;

  let buttonLabel = "Connect wallet";
  // While a transaction is in flight its step wins over background quote refreshes.
  if (account && phase === "wrapping") buttonLabel = "Wrapping ETH…";
  else if (account && phase === "preparing") buttonLabel = "Preparing…";
  else if (account && phase === "approving") buttonLabel = "Approve in wallet…";
  else if (account && phase === "swapping") buttonLabel = "Confirm swap…";
  else if (account && phase === "unwrapping") buttonLabel = "Unwrapping to ETH…";
  else if (account && wrongNetwork) buttonLabel = "Switch to GIWA Sepolia";
  else if (account && !parsedAmount) buttonLabel = "Enter an amount";
  else if (account && quoteError) buttonLabel = "No route";
  else if (account && quoteLoading && !quoteCurrent) buttonLabel = "Quoting…";
  else if (account && (payBalance === null || ethBalance === null)) buttonLabel = "Checking balance…";
  else if (account && needsApproval === null) buttonLabel = "Checking approval…";
  else if (account && insufficient) buttonLabel = `Insufficient ${payToken?.symbol ?? "balance"}`;
  else if (account && noGas) buttonLabel = "Not enough ETH for gas";
  else if (account && highImpact) buttonLabel = `${stepsLabel} anyway`;
  else if (account) buttonLabel = stepsLabel;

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
        ethBalance === null ||
        needsApproval === null));

  async function onConnect() {
    setWalletBusy(true);
    setWalletNote(null);
    try {
      writeFlag(DISCONNECTED_KEY, false);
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

  function onDisconnect() {
    writeFlag(DISCONNECTED_KEY, true);
    accountRef.current = null;
    setAccount(null);
    setChainId(null);
    setEthBalance(null);
    setPayBalance(null);
    setReceiveBalance(null);
    setNeedsApproval(false);
    setPhase("idle");
    setReceipt(null);
    setSwapError(null);
    setWalletNote(null);
    // Wallets that support it also drop the site's permission; others just stop being used here.
    void getInjected()
      ?.request({ method: "wallet_revokePermissions", params: [{ eth_accounts: {} }] })
      .catch(() => undefined);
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
    let swapped: { hash: string; approvalHashes: readonly string[]; amountReceived: bigint | null } | null = null;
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
      swapped = result;
      let unwrapHash: string | null = null;
      if (receiveIsEth) {
        if (result.amountReceived === null || result.amountReceived <= 0n) {
          throw new Error("The swap finished but its WETH amount is unknown, so it was not unwrapped.");
        }
        setPhase("unwrapping");
        unwrapHash = await unwrapEth({ account, wallet, amount: result.amountReceived });
      }
      // Read the new balances before re-enabling the button, so a second click cannot reuse old ones.
      await refreshBalances().catch(() => undefined);
      setReceipt({
        hash: result.hash,
        approvalHashes: result.approvalHashes,
        wrapHash,
        unwrapHash,
        received:
          result.amountReceived !== null && receiveToken
            ? `${formatAmount(result.amountReceived, receiveToken.decimals)} ${receiveToken.symbol}`
            : null,
      });
      setPhase("done");
      // The public RPC can lag a block or two behind; read once more so balances settle.
      window.setTimeout(() => void refreshBalances().catch(() => undefined), 4_000);
    } catch (error) {
      setPhase("idle");
      const message = explainError(error);
      if (swapped) {
        setReceipt({
          hash: swapped.hash,
          approvalHashes: swapped.approvalHashes,
          wrapHash,
          unwrapHash: null,
          received: null,
        });
        setSwapError(`The swap went through and you received WETH, but unwrapping to ETH did not finish: ${message}`);
      } else {
        setSwapError(wrapHash ? `ETH was wrapped to WETH, but the swap did not finish: ${message}` : message);
      }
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
        onDisconnect={onDisconnect}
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
              ? payIsEth
                ? `${formatEth(payBalance)} ETH`
                : `${formatAmount(payBalance, payToken.decimals)} ${payToken.symbol}` +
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
              : quoteCurrent && account && steps.length > 1
                ? `Pools trade WETH, so this takes ${steps.length} wallet confirmations: ${steps.join(", ")}.` +
                  (wrapAmount > 0n ? ` ${formatAmount(wrapAmount, 18)} ETH is wrapped first.` : "")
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
                      ? `${approvalSymbol} → ${shortAddress(quoteCurrent.approvals[0].spender)}`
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
          prices={prices}
          onSelect={(market) => {
            setTokenIn(payTokenFor(market));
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
  unwrapHash: string | null;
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
  if (markets.some((market) => isWrappedNative(market.quoteToken))) {
    map.set(NATIVE_ETH.toLowerCase(), { address: NATIVE_ETH, symbol: "ETH", name: "Ether", decimals: 18 });
  }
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
