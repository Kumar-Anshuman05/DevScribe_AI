"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  Sparkles,
  FileText,
  Key,
  Webhook,
  BookOpen,
  LayoutDashboard,
  History,
  User as UserIcon,
  LogOut,
  ChevronDown,
  Menu,
  X,
  LogIn,
} from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { performClientSignOut } from "@/lib/auth/authValidation";
import { getUserInitials, resolveFallbackDisplayName } from "@/lib/profile/profileService";

export interface NavbarUser {
  displayName: string;
  email: string;
  initials: string;
}

interface NavigationProps {
  user?: NavbarUser | null;
}

const NAV_LINKS = [
  { href: "/dashboard", label: "Overview", icon: LayoutDashboard, exact: true },
  { href: "/dashboard/generate", label: "Generate", icon: Sparkles, highlight: true },
  { href: "/dashboard/jobs", label: "Jobs", icon: History },
  { href: "/dashboard/articles", label: "Articles", icon: FileText },
  { href: "/dashboard/api-keys", label: "API Keys", icon: Key },
  { href: "/dashboard/webhooks", label: "Webhooks", icon: Webhook },
];

export function Navigation({ user: initialUser }: NavigationProps) {
  const pathname = usePathname();
  const router = useRouter();

  const [resolvedUser, setResolvedUser] = useState<NavbarUser | null>(initialUser ?? null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const dropdownRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (initialUser !== undefined) {
      setResolvedUser(initialUser);
      return;
    }

    let cancelled = false;
    try {
      const supabase = createClient();
      supabase.auth
        .getUser()
        .then(({ data }) => {
          if (cancelled) return;
          const u = data?.user;
          if (u) {
            const rawName =
              (typeof u.user_metadata?.full_name === "string" && u.user_metadata.full_name) ||
              (typeof u.user_metadata?.name === "string" && u.user_metadata.name) ||
              null;
            setResolvedUser({
              displayName: resolveFallbackDisplayName(rawName, u.email),
              email: u.email || "",
              initials: getUserInitials(rawName, u.email),
            });
          } else {
            setResolvedUser(null);
          }
        })
        .catch(() => {
          if (!cancelled) setResolvedUser(null);
        });
    } catch {
      setResolvedUser(null);
    }

    return () => {
      cancelled = true;
    };
  }, [initialUser]);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  useEffect(() => {
    setMenuOpen(false);
    setMobileNavOpen(false);
  }, [pathname]);

  async function handleSignOut() {
    if (signingOut) return;
    setSigningOut(true);
    try {
      const supabase = createClient();
      await performClientSignOut({
        signOut: () => supabase.auth.signOut(),
        onSuccess: () => {
          setResolvedUser(null);
          setMenuOpen(false);
          setMobileNavOpen(false);
          router.push("/login");
          router.refresh();
        },
      });
    } catch {
      router.push("/login");
      router.refresh();
    } finally {
      setSigningOut(false);
    }
  }

  return (
    <header className="sticky top-0 z-50 w-full border-b border-border bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60">
      <div className="container mx-auto flex h-16 items-center justify-between px-4">
        <div className="flex items-center gap-6">
          <Link href="/" className="flex items-center gap-2 font-bold text-lg tracking-tight">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary text-primary-foreground font-black">
              D
            </div>
            <span>
              DevScribe<span className="text-primary font-mono text-sm ml-1">AI</span>
            </span>
          </Link>

          <nav className="hidden lg:flex items-center gap-4 text-sm font-medium text-muted-foreground">
            {NAV_LINKS.map((item) => {
              const Icon = item.icon;
              const isActive = item.exact
                ? pathname === item.href
                : pathname.startsWith(item.href);

              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={`flex items-center gap-1.5 transition-colors hover:text-foreground ${
                    isActive
                      ? "text-foreground font-semibold"
                      : item.highlight
                      ? "text-primary font-semibold"
                      : ""
                  }`}
                >
                  <Icon className="h-4 w-4" />
                  {item.label}
                </Link>
              );
            })}
            <Link
              href="/api/docs"
              target="_blank"
              className="flex items-center gap-1.5 transition-colors hover:text-foreground"
            >
              <BookOpen className="h-4 w-4" />
              API Docs
            </Link>
          </nav>
        </div>

        <div className="flex items-center gap-2.5">
          {resolvedUser ? (
            <>
              <Link
                href="/dashboard/generate"
                className="hidden sm:inline-flex items-center gap-1.5 rounded-md bg-primary px-3.5 py-1.5 text-xs font-semibold text-primary-foreground shadow transition hover:bg-primary/90"
              >
                <Sparkles className="h-3.5 w-3.5" />
                New Job
              </Link>

              <div className="relative" ref={dropdownRef}>
                <button
                  type="button"
                  onClick={() => setMenuOpen((prev) => !prev)}
                  aria-expanded={menuOpen}
                  aria-haspopup="menu"
                  className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-2.5 py-1 text-xs hover:border-primary/50 transition-colors"
                >
                  <span className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-primary/15 text-primary font-bold text-[11px]">
                    {resolvedUser.initials}
                  </span>
                  <span className="hidden sm:inline max-w-[120px] truncate font-medium text-foreground">
                    {resolvedUser.displayName}
                  </span>
                  <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                </button>

                {menuOpen && (
                  <div
                    role="menu"
                    className="absolute right-0 mt-2 w-64 rounded-lg border border-border bg-card shadow-lg p-1.5 z-50"
                  >
                    <div className="px-3 py-2 border-b border-border mb-1">
                      <p className="text-xs font-semibold text-foreground truncate">
                        {resolvedUser.displayName}
                      </p>
                      <p className="text-[11px] text-muted-foreground truncate">
                        {resolvedUser.email}
                      </p>
                    </div>

                    <Link
                      href="/dashboard/profile"
                      role="menuitem"
                      className="flex items-center gap-2 rounded-md px-3 py-2 text-xs text-foreground hover:bg-secondary transition-colors"
                    >
                      <UserIcon className="h-3.5 w-3.5 text-primary" />
                      Profile &amp; Account
                    </Link>

                    <Link
                      href="/dashboard/jobs"
                      role="menuitem"
                      className="flex items-center gap-2 rounded-md px-3 py-2 text-xs text-foreground hover:bg-secondary transition-colors"
                    >
                      <History className="h-3.5 w-3.5 text-muted-foreground" />
                      Job History
                    </Link>

                    <Link
                      href="/dashboard/articles"
                      role="menuitem"
                      className="flex items-center gap-2 rounded-md px-3 py-2 text-xs text-foreground hover:bg-secondary transition-colors"
                    >
                      <FileText className="h-3.5 w-3.5 text-muted-foreground" />
                      Article Library
                    </Link>

                    <div className="my-1 border-t border-border" />

                    <button
                      type="button"
                      role="menuitem"
                      onClick={handleSignOut}
                      disabled={signingOut}
                      className="w-full flex items-center gap-2 rounded-md px-3 py-2 text-xs text-destructive hover:bg-destructive/10 transition-colors disabled:opacity-50"
                    >
                      <LogOut className="h-3.5 w-3.5" />
                      {signingOut ? "Signing Out..." : "Sign Out"}
                    </button>
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="flex items-center gap-2">
              <Link
                href="/login"
                className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-secondary transition-colors"
              >
                <LogIn className="h-3.5 w-3.5" />
                Sign In
              </Link>
              <Link
                href="/signup"
                className="hidden sm:inline-flex items-center gap-1.5 rounded-md bg-primary px-3.5 py-1.5 text-xs font-semibold text-primary-foreground shadow hover:bg-primary/90 transition-colors"
              >
                Get Started
              </Link>
            </div>
          )}

          <button
            type="button"
            onClick={() => setMobileNavOpen((prev) => !prev)}
            aria-label={mobileNavOpen ? "Close navigation menu" : "Open navigation menu"}
            className="lg:hidden inline-flex items-center justify-center rounded-md border border-border p-1.5 text-muted-foreground hover:text-foreground"
          >
            {mobileNavOpen ? <X className="h-4 w-4" /> : <Menu className="h-4 w-4" />}
          </button>
        </div>
      </div>

      {/* Mobile Navigation Drawer */}
      {mobileNavOpen && (
        <div className="lg:hidden border-t border-border bg-background px-4 py-3 space-y-1">
          {NAV_LINKS.map((item) => {
            const Icon = item.icon;
            const isActive = item.exact
              ? pathname === item.href
              : pathname.startsWith(item.href);

            return (
              <Link
                key={item.href}
                href={item.href}
                className={`flex items-center gap-2 rounded-md px-3 py-2 text-xs font-medium ${
                  isActive
                    ? "bg-secondary text-foreground"
                    : "text-muted-foreground hover:bg-secondary/50 hover:text-foreground"
                }`}
              >
                <Icon className="h-4 w-4" />
                {item.label}
              </Link>
            );
          })}
          {resolvedUser && (
            <>
              <Link
                href="/dashboard/profile"
                className="flex items-center gap-2 rounded-md px-3 py-2 text-xs font-medium text-muted-foreground hover:bg-secondary/50 hover:text-foreground"
              >
                <UserIcon className="h-4 w-4" />
                Profile &amp; Account
              </Link>
              <button
                type="button"
                onClick={handleSignOut}
                disabled={signingOut}
                className="w-full flex items-center gap-2 rounded-md px-3 py-2 text-xs font-medium text-destructive hover:bg-destructive/10"
              >
                <LogOut className="h-4 w-4" />
                {signingOut ? "Signing Out..." : "Sign Out"}
              </button>
            </>
          )}
        </div>
      )}
    </header>
  );
}
