import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { Address } from "viem";
import { explorerAddress, explorerTx } from "../chain";
import type { SwapReceipt } from "../App";
import { formatBps, hueFromAddress, shortAddress } from "../format";

export type TokenChoice = {
  address: Address;
  symbol: string;
  name: string;
  decimals: number;
};

type QuoteDetails = {
  model: string;
  pool: Address;
  block: string;
  impact: string;
  fee: string;
  approval: string | null;
  expiresAtMs: number;
};

type SwapCardProps = {
  tokens: TokenChoice[];
  tokenIn: Address | null;
  tokenOut: Address | null;
  amount: string;
  onAmount: (value: string) => void;
  onPick: (side: "in" | "out", address: Address) => void;
  onFlip: () => void;
  slippageBps: number;
  onSlippage: (bps: number) => void;
  balanceLabel: string | null;
  receiveBalanceLabel: string | null;
  onMax: (() => void) | null;
  warning: string | null;
  noWallet: boolean;
  disabled: boolean;
  outputLabel: string;
  minOutLabel: string | null;
  quoteLoading: boolean;
  quoteError: string | null;
  details: QuoteDetails | null;
  buttonLabel: string;
  buttonDisabled: boolean;
  onAction: () => void;
  note: string | null;
  receipt: SwapReceipt | null;
};

const PRESETS = [10, 50, 100];

export function SwapCard(props: SwapCardProps) {
  const [picker, setPicker] = useState<"in" | "out" | null>(null);
  const [slippageOpen, setSlippageOpen] = useState(false);
  const [customSlippage, setCustomSlippage] = useState("");
  const [search, setSearch] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const slippageId = useId();
  const customInvalid = customSlippage.trim() !== "" && !validSlippage(customSlippage);
  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    if (!term) return props.tokens;
    return props.tokens.filter(
      (token) =>
        token.symbol.toLowerCase().includes(term) ||
        token.name.toLowerCase().includes(term) ||
        token.address.toLowerCase() === term ||
        (term.startsWith("0x") && token.address.toLowerCase().startsWith(term)),
    );
  }, [props.tokens, search]);
  const tokenIn = props.tokens.find((token) => token.address === props.tokenIn) ?? null;
  const tokenOut = props.tokens.find((token) => token.address === props.tokenOut) ?? null;

  useEffect(() => {
    if (!picker) return;
    setSearch("");
    searchRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPicker(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [picker]);

  return (
    <section className="panel swap" aria-labelledby="swap-title">
      <div className="panel-head">
        <div>
          <h2 id="swap-title">Swap</h2>
          <p>Exact input. The SDK quotes the minimum you will receive.</p>
        </div>
        <div className="slippage">
          <button
            type="button"
            className="text-button"
            aria-expanded={slippageOpen}
            aria-controls={slippageId}
            onClick={() => setSlippageOpen((open) => !open)}
          >
            Slippage {formatBps(props.slippageBps)}
          </button>
          {slippageOpen ? (
            <div className="slippage-panel" id={slippageId}>
              {PRESETS.map((bps) => (
                <button
                  key={bps}
                  type="button"
                  className={props.slippageBps === bps ? "chip on" : "chip"}
                  onClick={() => {
                    props.onSlippage(bps);
                    setCustomSlippage("");
                  }}
                >
                  {formatBps(bps)}
                </button>
              ))}
              <label>
                Custom
                <input
                  inputMode="decimal"
                  value={customSlippage}
                  placeholder="0.30"
                  aria-invalid={customInvalid}
                  onChange={(event) => {
                    const next = event.target.value;
                    setCustomSlippage(next);
                    if (validSlippage(next)) {
                      props.onSlippage(Math.round(Number(next.replace(",", ".")) * 100));
                    }
                  }}
                />
              </label>
              {customInvalid ? <p className="hint warn">Enter a value from 0.01 to 5%.</p> : null}
              {props.slippageBps >= 300 ? (
                <p className="hint">High slippage. The swap can fill at a much worse price.</p>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      <div className="field">
        <div className="field-label">
          <span>You pay</span>
          <span className="balance">
            {props.balanceLabel ? `Balance ${props.balanceLabel}` : "Balance —"}
            {props.onMax ? (
              <button type="button" className="max" onClick={props.onMax} disabled={props.disabled}>
                Max
              </button>
            ) : null}
          </span>
        </div>
        <div className="field-row">
          <input
            inputMode="decimal"
            aria-label="Amount to pay"
            placeholder="0.0"
            value={props.amount}
            disabled={props.disabled}
            onChange={(event) => props.onAmount(sanitizeAmount(event.target.value))}
          />
          <TokenButton token={tokenIn} disabled={props.disabled} onClick={() => setPicker("in")} />
        </div>
      </div>

      <button type="button" className="flip" onClick={props.onFlip} aria-label="Flip tokens" disabled={props.disabled}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M7 8h10M14 5l3 3-3 3M17 16H7M10 13l-3 3 3 3" />
        </svg>
      </button>

      <div className="field receive">
        <div className="field-label">
          <span>You receive</span>
          <span>
            {props.quoteLoading ? "Quoting…" : "Estimated"}
            {props.receiveBalanceLabel ? ` · Balance ${props.receiveBalanceLabel}` : ""}
          </span>
        </div>
        <div className="field-row">
          <output className={props.quoteLoading ? "loading" : ""}>{props.outputLabel}</output>
          <TokenButton token={tokenOut} disabled={props.disabled} onClick={() => setPicker("out")} />
        </div>
      </div>

      {props.quoteError ? <p className="alert">{props.quoteError}</p> : null}
      {props.warning ? <p className="banner">{props.warning}</p> : null}

      {props.details ? (
        <dl className="details">
          <div>
            <dt>Minimum received</dt>
            <dd>{props.minOutLabel}</dd>
          </div>
          <div>
            <dt>Price impact</dt>
            <dd>{props.details.impact}</dd>
          </div>
          <div>
            <dt>Fee</dt>
            <dd>{props.details.fee}</dd>
          </div>
          <div>
            <dt>Route</dt>
            <dd>
              {props.details.model} · block {props.details.block}
            </dd>
          </div>
          <div>
            <dt>Pool</dt>
            <dd>
              <a href={explorerAddress(props.details.pool)} target="_blank" rel="noopener noreferrer">
                {shortAddress(props.details.pool)}
              </a>
            </dd>
          </div>
          {props.details.approval ? (
            <div>
              <dt>Approval</dt>
              <dd>{props.details.approval}</dd>
            </div>
          ) : null}
        </dl>
      ) : null}

      <button type="button" className="submit" disabled={props.buttonDisabled} onClick={props.onAction}>
        {props.buttonLabel}
      </button>
      {props.note ? <p className="note" role="status">{props.note}</p> : null}
      {props.noWallet ? (
        <p className="note">
          On a phone, open this page inside your wallet app's browser, for example{" "}
          <a href={`https://metamask.app.link/dapp/${window.location.host}${window.location.pathname}`}>
            open in MetaMask
          </a>
          .
        </p>
      ) : null}
      {props.receipt ? (
        <p className="receipt" role="status">
          Swap confirmed.{props.receipt.received ? ` You received ${props.receipt.received}.` : ""}{" "}
          <a href={explorerTx(props.receipt.hash)} target="_blank" rel="noopener noreferrer">
            View receipt
          </a>
          {props.receipt.approvalHashes.length > 0 ? (
            <>
              {" "}
              ·{" "}
              <a href={explorerTx(props.receipt.approvalHashes[0] ?? "")} target="_blank" rel="noopener noreferrer">
                Approval
              </a>
            </>
          ) : null}
          {props.receipt.unwrapHash ? (
            <>
              {" "}
              ·{" "}
              <a href={explorerTx(props.receipt.unwrapHash)} target="_blank" rel="noopener noreferrer">
                Unwrap
              </a>
            </>
          ) : null}
          {props.receipt.wrapHash ? (
            <>
              {" "}
              ·{" "}
              <a href={explorerTx(props.receipt.wrapHash)} target="_blank" rel="noopener noreferrer">
                Wrap
              </a>
            </>
          ) : null}
        </p>
      ) : null}

      {picker ? (
        <div className="modal-backdrop" onClick={() => setPicker(null)}>
          <div
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-label={picker === "in" ? "Choose token to pay" : "Choose token to receive"}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="modal-head">
              <h3>{picker === "in" ? "Pay with" : "Receive"}</h3>
              <button type="button" className="text-button" onClick={() => setPicker(null)}>
                Close
              </button>
            </div>
            <input
              ref={searchRef}
              className="search"
              type="search"
              placeholder="Search name, symbol or address"
              aria-label="Search tokens"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            {props.tokens.length === 0 ? (
              <p className="empty-inline">No tokens yet. Launches will show up here.</p>
            ) : filtered.length === 0 ? (
              <p className="empty-inline">No token matches “{search.trim()}”.</p>
            ) : (
              <ul>
                {filtered.map((token) => (
                  <li key={token.address}>
                    <button
                      type="button"
                      onClick={() => {
                        props.onPick(picker, token.address);
                        setPicker(null);
                      }}
                    >
                      <span
                        className="avatar"
                        style={{ background: `hsl(${hueFromAddress(token.address)} 42% 28%)` }}
                      >
                        {token.symbol.slice(0, 1)}
                      </span>
                      <span>
                        <strong>{token.symbol}</strong>
                        <em>{token.name}</em>
                      </span>
                      <code>{shortAddress(token.address)}</code>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function TokenButton({
  token,
  onClick,
  disabled,
}: {
  token: TokenChoice | null;
  onClick: () => void;
  disabled: boolean;
}) {
  return (
    <button type="button" className="token" onClick={onClick} disabled={disabled}>
      <span
        className="avatar small"
        style={token ? { background: `hsl(${hueFromAddress(token.address)} 42% 28%)` } : undefined}
      >
        {token ? token.symbol.slice(0, 1) : "?"}
      </span>
      {token ? token.symbol : "Select"}
    </button>
  );
}

function sanitizeAmount(value: string): string {
  // Accept a comma as the decimal separator (e.g. Turkish/European keyboards: "0,5").
  const cleaned = value.replace(/,/g, ".").replace(/[^\d.]/g, "");
  const [whole, ...rest] = cleaned.split(".");
  if (rest.length === 0) return whole;
  return `${whole}.${rest.join("").slice(0, 18)}`;
}

function validSlippage(value: string): boolean {
  const parsed = Number(value.replace(",", "."));
  return value.trim() !== "" && Number.isFinite(parsed) && parsed > 0 && parsed <= 5;
}
