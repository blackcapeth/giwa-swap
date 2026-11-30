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
        Unofficial community app for GIWA Sepolia testnet, not run by GIWA or Upbit. Testnet tokens have no
        value. Open source on{" "}
        <a href="https://github.com/blackcapeth/giwa-swap" target="_blank" rel="noopener noreferrer">
          GitHub
        </a>
        . Your wallet signs every approval and swap; this site never asks for a recovery phrase.
      </p>
    </footer>
  );
}
