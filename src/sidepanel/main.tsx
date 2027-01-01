import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../styles/index.css";
import { WalletApp } from "../ui/WalletApp";
import { createExtensionRuntime } from "../ui/runtime";

const rootEl = document.getElementById("root");
if (rootEl !== null) {
  const root = createRoot(rootEl);
  root.render(
    <StrictMode>
      <main className="min-h-screen w-full max-w-xl mx-auto p-4 font-sans text-xs text-neutral-400">
        Loading Nocket Wallet…
      </main>
    </StrictMode>
  );

  void createExtensionRuntime()
    .then((runtime) => {
      window.addEventListener("pagehide", () => runtime.dispose(), { once: true });
      root.render(
        <StrictMode>
          <WalletApp runtime={runtime} surface="sidepanel" />
        </StrictMode>
      );
    })
    .catch(() => {
      root.render(
        <StrictMode>
          <main
            role="alert"
            className="min-h-screen w-full max-w-xl mx-auto p-4 font-sans text-xs text-red-200"
          >
            Failed to initialize local Nocket Wallet runtime.
          </main>
        </StrictMode>
      );
    });
}
