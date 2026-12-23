import { useEffect, useState } from "react";
import {
  Activity,
  BookOpen,
  Cpu,
  Layers,
  Link2,
  Lock,
  LogOut,
  Menu,
  Play,
  ScrollText,
  Server,
  X,
} from "lucide-react";
import { apiFetch, setAdminToken } from "./lib/api";
import type { AuthStatus, EndpointStatusResponse, NavSection } from "./types";
import { EndpointView } from "./components/EndpointView";
import { DashboardView } from "./components/DashboardView";
import { ProvidersView } from "./components/ProvidersView";
import { ModelsView } from "./components/ModelsView";
import { CombosView } from "./components/CombosView";
import { PlaygroundView } from "./components/PlaygroundView";
import { LogsKeysView } from "./components/LogsKeysView";
import { DocsView } from "./components/DocsView";

const NAV_ITEMS: Array<{ id: NavSection; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: "endpoint", label: "Endpoint", icon: Link2 },
  { id: "dashboard", label: "Dashboard", icon: Activity },
  { id: "providers", label: "Providers & Keys", icon: Server },
  { id: "models", label: "Model Explorer", icon: Cpu },
  { id: "combos", label: "Combos Builder", icon: Layers },
  { id: "playground", label: "Playground", icon: Play },
  { id: "logs", label: "Logs & Access", icon: ScrollText },
  { id: "docs", label: "Docs", icon: BookOpen },
];

export default function App() {
  const [section, setSection] = useState<NavSection>("endpoint");
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [activeEndpointUrl, setActiveEndpointUrl] = useState<string>(`${window.location.origin}/v1`);
  const [loginPassword, setLoginPassword] = useState("");
  const [loginError, setLoginError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ msg: string; tone: "ok" | "warn" | "error" } | null>(null);

  const notify = (msg: string, tone: "ok" | "warn" | "error" = "ok") => {
    setToast({ msg, tone });
    window.setTimeout(() => {
      setToast((prev) => (prev?.msg === msg ? null : prev));
    }, 3500);
  };

  const checkAuth = async () => {
    try {
      const status = await apiFetch<AuthStatus>("/admin/auth/status");
      setAuthStatus(status);
      if (!status.locked || status.authenticated) {
        apiFetch<EndpointStatusResponse>("/admin/endpoint")
          .then((ep) => setActiveEndpointUrl(ep.active_url))
          .catch(() => {});
      }
    } catch {
      setAuthStatus({ locked: false, env_managed: false, authenticated: true, enforce_virtual_keys: false });
    }
  };

  useEffect(() => {
    void checkAuth();
  }, []);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError(null);
    try {
      const res = await apiFetch<{ token: string }>("/admin/auth/login", {
        method: "POST",
        body: JSON.stringify({ password: loginPassword }),
      });
      setAdminToken(res.token);
      setLoginPassword("");
      await checkAuth();
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : "Invalid password");
    }
  };

  const handleSignOut = async () => {
    try {
      await apiFetch("/admin/auth/logout", { method: "POST" });
    } catch {
      // ignore
    }
    setAdminToken(null);
    await checkAuth();
  };

  if (authStatus === null) {
    return <div className="min-h-screen bg-[#09090B]" />;
  }

  if (authStatus.locked && !authStatus.authenticated) {
    return (
      <div className="min-h-screen bg-[#09090B] flex items-center justify-center p-6">
        <form
          onSubmit={handleLogin}
          className="w-full max-w-sm bg-[#111114] border border-[#27272A] rounded-lg p-6 space-y-5"
        >
          <div className="flex items-center gap-3">
            <img
              src="/logo.png"
              alt="FastRouter logo"
              className="w-10 h-10 rounded-lg object-contain bg-white p-0.5 border border-[#27272A] shrink-0"
            />
            <div>
              <div className="flex items-center gap-1.5 text-[#F4F4F5] font-semibold text-base tracking-tight">
                <Lock className="w-3.5 h-3.5 text-[#10B981]" />
                FastRouter
              </div>
              <p className="text-xs text-[#A1A1AA]">
                Enter the admin password to unlock console access.
              </p>
            </div>
          </div>
          <input
            type="password"
            autoFocus
            required
            value={loginPassword}
            onChange={(e) => setLoginPassword(e.target.value)}
            placeholder="Admin password"
            className="w-full bg-[#09090B] border border-[#27272A] rounded-md px-3 py-2 text-sm text-[#F4F4F5] focus:outline-none focus:border-[#3F3F46]"
          />
          {loginError && <div className="text-xs font-mono text-[#EF4444]">{loginError}</div>}
          <button
            type="submit"
            className="w-full py-2 text-xs font-medium text-[#09090B] bg-[#10B981] hover:bg-[#34D399] rounded-md cursor-pointer transition-colors"
          >
            Unlock Console
          </button>
        </form>
      </div>
    );
  }

  const activeNav = NAV_ITEMS.find((n) => n.id === section)!;

  const brandBlock = (
    <div className="flex items-center gap-3 min-w-0">
      <img
        src="/logo.png"
        alt="FastRouter"
        className="w-9 h-9 rounded-lg object-contain bg-white p-0.5 border border-[#27272A] shrink-0"
      />
      <div className="min-w-0 leading-tight">
        <div className="text-sm font-semibold tracking-tight text-[#F4F4F5] truncate">
          FastRouter
        </div>
        <div className="text-[11px] text-[#A1A1AA] truncate">
          AI Provider Router
        </div>
        <div className="text-[10px] font-mono text-[#71717A]">
          v1.0.0
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-[#09090B] text-[#F4F4F5] flex">
      {/* Desktop Sidebar */}
      <aside className="hidden md:flex md:flex-col md:w-60 shrink-0 border-r border-[#27272A] bg-[#0B0B0E]">
        <div className="px-4 py-4 border-b border-[#27272A]">
          {brandBlock}
        </div>

        <nav className="flex-1 py-4 px-3 space-y-1">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = section === item.id;
            const accentClass =
              active && item.id === "endpoint"
                ? "text-[#F97316]"
                : active
                  ? "text-[#10B981]"
                  : "text-[#71717A]";
            return (
              <button
                key={item.id}
                onClick={() => setSection(item.id)}
                className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  active && item.id === "endpoint"
                    ? "bg-[#2A1710] text-[#FDBA74]"
                    : active
                      ? "bg-[#18181B] text-[#F4F4F5]"
                      : "text-[#A1A1AA] hover:text-[#F4F4F5] hover:bg-[#111114]"
                }`}
              >
                <Icon className={`w-4 h-4 shrink-0 ${accentClass}`} />
                {item.label}
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-[#27272A] text-xs text-[#71717A] space-y-2">
          <div className="font-mono text-[11px] truncate">/v1/chat/completions</div>
          {authStatus.locked && (
            <button
              onClick={() => void handleSignOut()}
              className="inline-flex items-center gap-1.5 text-[#A1A1AA] hover:text-[#F4F4F5] cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              Sign out
            </button>
          )}
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 md:hidden flex">
          <div className="w-60 bg-[#0B0B0E] border-r border-[#27272A] flex flex-col">
            <div className="px-4 py-4 flex items-center justify-between border-b border-[#27272A]">
              {brandBlock}
              <button onClick={() => setMobileMenuOpen(false)} className="text-[#A1A1AA]">
                <X className="w-4 h-4" />
              </button>
            </div>
            <nav className="p-3 space-y-1">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = section === item.id;
                return (
                  <button
                    key={item.id}
                    onClick={() => {
                      setSection(item.id);
                      setMobileMenuOpen(false);
                    }}
                    className={`w-full flex items-center gap-2.5 px-3 py-2.5 rounded-md text-xs font-medium ${
                      active ? "bg-[#18181B] text-[#F4F4F5]" : "text-[#A1A1AA]"
                    }`}
                  >
                    <Icon className="w-4 h-4" />
                    {item.label}
                  </button>
                );
              })}
            </nav>
          </div>
          <div className="flex-1 bg-black/60" onClick={() => setMobileMenuOpen(false)} />
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-14 px-4 sm:px-6 border-b border-[#27272A] flex items-center justify-between gap-4 bg-[#09090B]">
          <div className="flex items-center gap-3 min-w-0">
            <button
              onClick={() => setMobileMenuOpen(true)}
              className="md:hidden text-[#A1A1AA] hover:text-[#F4F4F5]"
              aria-label="Open navigation"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="text-xs text-[#71717A] flex items-center gap-2 truncate">
              <span>FastRouter</span>
              <span aria-hidden="true">/</span>
              <span className="text-[#F4F4F5] font-medium truncate">{activeNav.label}</span>
            </div>
          </div>

          <button
            onClick={() => setSection("docs")}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#A1A1AA] hover:text-[#F4F4F5] border border-[#27272A] hover:border-[#3F3F46] rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <BookOpen className="w-3.5 h-3.5" />
            Docs
          </button>
        </header>

        <main className="flex-1 p-4 sm:p-6 lg:p-8 max-w-[1440px] w-full mx-auto">
          {section === "endpoint" && (
            <EndpointView onNotify={notify} onActiveUrlChange={setActiveEndpointUrl} />
          )}
          {section === "dashboard" && <DashboardView onNavigate={setSection} onNotify={notify} />}
          {section === "providers" && <ProvidersView onNotify={notify} />}
          {section === "models" && <ModelsView onNotify={notify} />}
          {section === "combos" && <CombosView onNotify={notify} />}
          {section === "playground" && <PlaygroundView onNotify={notify} />}
          {section === "logs" && (
            <LogsKeysView authStatus={authStatus} onAuthChange={checkAuth} onNotify={notify} />
          )}
          {section === "docs" && <DocsView activeUrl={activeEndpointUrl} onNotify={notify} />}
        </main>
      </div>

      {/* Transient Toast Notification */}
      {toast && (
        <div
          className={`fixed bottom-5 right-5 z-50 max-w-sm px-4 py-2.5 rounded-md border bg-[#18181B] text-xs font-medium shadow-lg transition-opacity ${
            toast.tone === "error"
              ? "border-[#EF4444]/60 text-[#EF4444]"
              : toast.tone === "warn"
                ? "border-[#F59E0B]/60 text-[#F59E0B]"
                : "border-[#10B981]/60 text-[#10B981]"
          }`}
        >
          {toast.msg}
        </div>
      )}
    </div>
  );
}
