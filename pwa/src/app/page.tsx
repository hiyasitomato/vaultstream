import AppErrorBoundary from "@/components/AppErrorBoundary";
import VaultStreamApp from "@/components/VaultStreamApp";

export default function HomePage() {
  return (
    <AppErrorBoundary>
      <VaultStreamApp />
    </AppErrorBoundary>
  );
}
