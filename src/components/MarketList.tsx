import { useMemo, useState } from "react";
import type { Address } from "viem";
import { formatTokenPrice, formatUsd, hueFromAddress, shortAddress, statusLabel } from "../format";
import type { Market, MarketSource } from "../markets";

type MarketListProps = {
  markets: Market[];
  loading: boolean;
  status: string | null;
  notice: string | null;
  error: string | null;
  source: MarketSource | null;
  selected: Address | null;
  /** Spot price in the quote token, read from each curve. Used when no USD price is available. */
  prices: ReadonlyMap<string, number>;
  onSelect: (market: Market) => void;
  onRetry: () => void;
};

export function MarketList({
  markets,
  loading,
  status,
  notice,
  error,
  source,
  selected,
  prices,
  onSelect,
  onRetry,
}: MarketListProps) {
  const [search, setSearch] = useState("");
  const term = search.trim().toLowerCase();
  const shown = useMemo(
    () =>
      term
        ? markets.filter(
            (market) =>
              market.symbol.toLowerCase().includes(term) ||
              market.name.toLowerCase().includes(term) ||
              market.token.toLowerCase().startsWith(term),
          )
        : markets,
    [markets, term],
  );
  return (
    <section className="panel markets" aria-labelledby="markets-title">
      <div className="panel-head">
        <div>
          <h2 id="markets-title">Launches</h2>
          <p>
            {source === "data-api"
              ? "Live tokens from the Ammora data API."
              : source === "factory-logs"
                ? "Saved launches, plus any new ones in the recent block window."
                : "Ammora launches on GIWA Sepolia."}
          </p>
        </div>
        <button type="button" className="text-button" onClick={onRetry} disabled={loading && markets.length === 0}>
          {loading && markets.length === 0 ? "Loading" : "Refresh"}
        </button>
      </div>

      {notice ? <p className="quiet">{notice}</p> : null}
      {error && markets.length === 0 ? (
        <div className="empty">
          <h3>Launches could not be loaded</h3>
          <p>{error}</p>
          <button type="button" className="solid" onClick={onRetry}>
            Try again
          </button>
        </div>
      ) : null}

      {loading && markets.length === 0 ? (
        <div className="skeleton-list" aria-hidden="true">
          <span />
          <span />
          <span />
          <span />
        </div>
      ) : null}

      {!loading && !error && markets.length === 0 ? (
        <div className="empty">
          <h3>No launches yet</h3>
          <p>The indexer has no Ammora tokens for GIWA Sepolia. Refresh after a new launch is created.</p>
        </div>
      ) : null}

      {status ? <p className="status-line">{status}</p> : null}

      {markets.length > 6 ? (
        <input
          className="search"
          type="search"
          placeholder={`Search ${markets.length} launches`}
          aria-label="Search launches"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
      ) : null}
      {term && shown.length === 0 ? <p className="quiet">No launch matches “{search.trim()}”.</p> : null}

      <ul className="market-list">
        {shown.map((market) => {
          const price =
            formatUsd(market.priceUsd) ?? formatTokenPrice(prices.get(market.token.toLowerCase()), market.quoteSymbol === "WETH" ? "ETH" : market.quoteSymbol);
          const active = selected?.toLowerCase() === market.token.toLowerCase();
          return (
            <li key={market.token}>
              <button
                type="button"
                className={`market ${active ? "selected" : ""}`}
                onClick={() => onSelect(market)}
              >
                <span
                  className="avatar"
                  style={{ background: `hsl(${hueFromAddress(market.token)} 42% 28%)` }}
                >
                  {market.imageUrl ? <img src={market.imageUrl} alt="" /> : market.symbol.slice(0, 1)}
                </span>
                <span className="market-copy">
                  <strong>{market.symbol}</strong>
                  <em>
                    {market.name} · {shortAddress(market.token)}
                  </em>
                </span>
                <span className={`pill status-${market.status}`}>{statusLabel(market.status)}</span>
                <span className="price" title={market.priceUsd ? "USD price from the Ammora data API" : "Spot price on the bonding curve"}>
                  {price ?? (market.status === 3 ? "Graduated" : "—")}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
