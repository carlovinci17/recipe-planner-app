"use client";

import Link from "next/link";
import { useState } from "react";
import { usePathname } from "next/navigation";
import {
  CalendarDays,
  ChefHat,
  LogOut,
  Menu,
  Settings,
  ShoppingBasket,
  Upload,
  Wrench,
} from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { signOutAction } from "./actions";

type HouseholdSummary = { id: string; name: string; role: "owner" | "member" };

const NAV = [
  { href: "/recipes", label: "Recipes", icon: ChefHat },
  { href: "/planner", label: "Planner", icon: CalendarDays },
  { href: "/shopping", label: "Shopping", icon: ShoppingBasket },
  { href: "/recipes/import", label: "Add Recipes", icon: Upload, primary: true },
];

/**
 * Household owners also get Admin (bulk tools). Sidebar and mobile menu only;
 * the mobile bottom bar keeps its three everyday items. The page and its
 * actions check ownership again on the server.
 */
const ADMIN_NAV = { href: "/settings/admin", label: "Admin", icon: Wrench, primary: false, menuOnly: true };

export function AppShell({
  user,
  activeHousehold,
  children,
}: {
  user: { email: string; displayName: string; avatarUrl: string | null };
  /**
   * Supplied by the layout and kept on the contract, but nothing renders them
   * yet — the household switcher UI was never built (see docs/TODO.md). The
   * server action `switchHouseholdAction` is still there waiting for it.
   */
  activeHousehold: HouseholdSummary;
  households: HouseholdSummary[];
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const [menuOpen, setMenuOpen] = useState(false);

  // Active-nav resolution: pick the single most-specific matching href so a
  // nested route (e.g. /recipes/import) highlights only its own item, not the
  // parent (/recipes) whose prefix it also matches.
  const nav: Array<(typeof NAV)[number] & { menuOnly?: boolean }> =
    activeHousehold.role === "owner" ? [...NAV, ADMIN_NAV] : NAV;
  const navHrefs = [...nav.map((n) => n.href), "/settings"];
  const activeHref =
    navHrefs
      .filter((h) => pathname === h || pathname.startsWith(`${h}/`))
      .sort((a, b) => b.length - a.length)[0] ?? null;
  const isActive = (href: string) => href === activeHref;

  async function logout() {
    // Signs out the ACTIVE session (Auth.js under Entra) + redirects to /login.
    await signOutAction();
  }

  const initials = (user.displayName || user.email || "?")
    .split(/\s+/)
    .map((p) => p[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

  return (
    <div className="flex min-h-dvh flex-col">
      {/* Mobile drawer */}
      <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
        <SheetContent side="left" className="w-64 p-0">
          <SheetHeader className="border-b px-4 py-4">
            <SheetTitle className="font-display text-left text-base">Menu</SheetTitle>
          </SheetHeader>
          <nav className="flex flex-col gap-1 p-3">
            {nav.map((item) => {
              const Icon = item.icon;
              const active = isActive(item.href);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  onClick={() => setMenuOpen(false)}
                  className={cn(
                    "flex items-center gap-3 rounded-md px-3 py-2.5 text-sm transition-colors",
                    active
                      ? "bg-accent text-accent-foreground font-medium"
                      : "text-muted-foreground hover:bg-accent hover:text-accent-foreground",
                  )}
                >
                  <Icon className="h-4 w-4" /> {item.label}
                </Link>
              );
            })}
            <div className="my-2 border-t" />
            <Link
              href="/settings"
              onClick={() => setMenuOpen(false)}
              className={cn(
                "flex items-center gap-3 rounded-md px-3 py-2.5 text-sm transition-colors",
                isActive("/settings")
                  ? "bg-accent text-accent-foreground font-medium"
                  : "text-muted-foreground hover:bg-accent hover:text-accent-foreground",
              )}
            >
              <Settings className="h-4 w-4" /> Settings
            </Link>
            <button
              onClick={() => { setMenuOpen(false); logout(); }}
              className="flex items-center gap-3 rounded-md px-3 py-2.5 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
            >
              <LogOut className="h-4 w-4" /> Log out
            </button>
          </nav>
        </SheetContent>
      </Sheet>

      {/* Top bar (mobile + desktop) */}
      <header className="sticky top-0 z-30 flex h-14 items-center justify-between gap-3 border-b bg-background/80 px-4 backdrop-blur md:px-6">
        <div className="flex items-center gap-3">
          {/* Hamburger — mobile only */}
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8 md:hidden"
            aria-label="Open menu"
            onClick={() => setMenuOpen(true)}
          >
            <Menu className="h-5 w-5" />
          </Button>
          <Link href="/recipes" className="flex items-center gap-2 font-display text-lg font-semibold">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/app-icon.png" alt="" className="h-7 w-7 rounded-lg" aria-hidden="true" />
            BiteBuddy
          </Link>
        </div>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button className="flex items-center gap-2 rounded-full">
              {user.displayName ? (
                <span className="hidden max-w-[12rem] truncate text-sm font-medium sm:inline">
                  {user.displayName}
                </span>
              ) : null}
              <Avatar className="h-8 w-8">
                {user.avatarUrl ? <AvatarImage src={user.avatarUrl} alt={user.displayName} /> : null}
                <AvatarFallback>{initials}</AvatarFallback>
              </Avatar>
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuLabel>{user.email}</DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem asChild>
              <Link href="/settings">
                <Settings className="mr-2 h-4 w-4" /> Settings
              </Link>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={logout}>
              <LogOut className="mr-2 h-4 w-4" /> Log out
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>

      <div className="flex flex-1">
        {/* Desktop sidebar */}
        <aside className="hidden w-56 shrink-0 flex-col border-r p-3 md:flex md:sticky md:top-14 md:h-[calc(100vh-3.5rem)] md:overflow-y-auto">
          <nav className="flex flex-col gap-1">
            {nav.map((item) => {
              const Icon = item.icon;
              const active = isActive(item.href);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={cn(
                    "flex items-center gap-2 rounded-md px-3 py-2 text-sm transition-colors",
                    active
                      ? "bg-accent text-accent-foreground font-medium"
                      : "text-muted-foreground hover:bg-accent hover:text-accent-foreground",
                  )}
                >
                  <Icon className="h-4 w-4" /> {item.label}
                </Link>
              );
            })}
          </nav>
          <div className="mt-auto px-3 pb-2 pt-4">
            <p className="select-none text-[10px] text-muted-foreground/50">
              v{process.env.NEXT_PUBLIC_APP_VERSION ?? "—"}
              {process.env.NEXT_PUBLIC_GIT_SHA ? (
                <span className="ml-1 font-mono opacity-70">
                  {process.env.NEXT_PUBLIC_GIT_SHA}
                </span>
              ) : null}
            </p>
          </div>
        </aside>

        <main className="flex-1 pb-24 md:pb-8">{children}</main>
      </div>

      {/* Mobile bottom nav */}
      <nav className="fixed bottom-0 left-0 right-0 z-30 flex h-20 border-t bg-background md:hidden">
        {nav.filter((n) => !n.primary && !n.menuOnly).map((item) => {
          const Icon = item.icon;
          const active = isActive(item.href);
          return (
            <Link
              key={item.href}
              href={item.href}
              className={cn(
                "flex flex-1 flex-col items-center justify-center gap-1.5 text-[11px]",
                active ? "text-foreground" : "text-muted-foreground",
              )}
            >
              <Icon className="h-5 w-5" />
              {item.label}
            </Link>
          );
        })}
      </nav>
    </div>
  );
}
