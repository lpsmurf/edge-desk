import { Terminal } from "@/components/terminal";
import { WalletProvider } from "@/components/wallet";

export default function Page() {
  return (
    <WalletProvider>
      <Terminal />
    </WalletProvider>
  );
}
