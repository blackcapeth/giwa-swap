export function Footer() {
  return (
    <footer className="site-footer">
      <p>
        Built with the{" "}
        <a href="https://www.npmjs.com/package/@ammora-protocol/sdk" target="_blank" rel="noopener noreferrer">
          Ammora SDK
        </a>{" "}
        for{" "}
        <a href="https://ammora.org" target="_blank" rel="noopener noreferrer">
          Ammora
        </a>{" "}
        launches on GIWA Sepolia.
      </p>
      <p className="fine">
        Testnet only. Quotes come from the SDK. Your wallet signs every approval and swap.
      </p>
    </footer>
  );
}
