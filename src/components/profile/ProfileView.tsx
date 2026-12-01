"use client";

import React, { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Card, Button, Badge } from "@/components/ui";
import { createClient } from "@/lib/supabase/client";
import { performClientSignOut } from "@/lib/auth/authValidation";
import type { PublicUserProfile } from "@/lib/profile/profileService";
import {
  User,
  Mail,
  Calendar,
  CheckCircle2,
  Clock,
  Layers,
  Save,
  LogOut,
  AlertCircle,
  Loader2,
  ArrowLeft,
} from "lucide-react";

interface ProfileViewProps {
  initialProfile: PublicUserProfile;
}

export function ProfileView({ initialProfile }: ProfileViewProps) {
  const router = useRouter();
  const [profile, setProfile] = useState<PublicUserProfile>(initialProfile);
  const [nameInput, setNameInput] = useState(
    initialProfile.name || initialProfile.displayName
  );
  const [saving, setSaving] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  async function handleSaveProfile(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = nameInput.trim();
    if (trimmed.length < 2) {
      setError("Display name must be at least 2 characters.");
      setSavedNotice(null);
      return;
    }
    if (trimmed.length > 80) {
      setError("Display name must be 80 characters or fewer.");
      setSavedNotice(null);
      return;
    }

    setSaving(true);
    setError(null);
    setSavedNotice(null);

    try {
      const response = await fetch("/api/v1/profile", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: trimmed }),
      });

      const body = await response.json();
      if (!response.ok || !body?.success) {
        throw new Error(body?.error?.message || "Failed to update display name.");
      }

      setProfile(body.data);
      setNameInput(body.data.name || body.data.displayName);
      setSavedNotice("Display name updated successfully.");
      router.refresh();
    } catch (err: any) {
      setError(err?.message || "Failed to save profile changes.");
    } finally {
      setSaving(false);
    }
  }

  async function handleSignOut() {
    if (signingOut) return;
    setSigningOut(true);
    setError(null);

    try {
      const supabase = createClient();
      await performClientSignOut({
        signOut: () => supabase.auth.signOut(),
        onSuccess: () => {
          router.push("/login");
          router.refresh();
        },
      });
    } catch (err: any) {
      setError(err?.message || "Failed to sign out cleanly.");
      setSigningOut(false);
    }
  }

  const formattedCreatedAt = new Date(profile.createdAt).toLocaleDateString(undefined, {
    year: "numeric",
    month: "long",
    day: "numeric",
  });

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-border pb-6">
        <div>
          <Link
            href="/dashboard"
            className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground mb-2"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back to Dashboard
          </Link>
          <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight">Account Profile</h1>
          <p className="text-muted-foreground text-sm mt-1">
            Manage your DevScribe AI display identity and review your personal workspace statistics.
          </p>
        </div>

        <Button
          variant="outline"
          onClick={handleSignOut}
          disabled={signingOut}
          className="gap-2 border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive shrink-0"
        >
          {signingOut ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <LogOut className="h-4 w-4" />
          )}
          {signingOut ? "Signing Out..." : "Sign Out"}
        </Button>
      </div>

      {/* Identity Overview Card */}
      <Card className="p-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-5">
        <div className="flex items-center gap-4">
          <div className="flex h-16 w-16 shrink-0 items-center justify-center rounded-full bg-primary/15 border border-primary/30 text-primary font-extrabold text-xl">
            {profile.initials}
          </div>
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-xl font-bold tracking-tight">{profile.displayName}</h2>
              <Badge variant="success">Authenticated</Badge>
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5">
                <Mail className="h-3.5 w-3.5" />
                {profile.email}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <Calendar className="h-3.5 w-3.5" />
                Member since {formattedCreatedAt}
              </span>
            </div>
          </div>
        </div>
      </Card>

      {/* Authenticated User-Scoped Job Statistics */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <Card className="p-5 space-y-2">
          <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
            <span>Total Generation Jobs</span>
            <Layers className="h-4 w-4 text-primary" />
          </div>
          <div className="text-2xl font-bold">{profile.stats.totalJobs}</div>
          <p className="text-[11px] text-muted-foreground">
            All historical requests owned by your account
          </p>
        </Card>

        <Card className="p-5 space-y-2">
          <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
            <span>Completed Jobs</span>
            <CheckCircle2 className="h-4 w-4 text-emerald-400" />
          </div>
          <div className="text-2xl font-bold text-emerald-400">
            {profile.stats.completedJobs}
          </div>
          <p className="text-[11px] text-muted-foreground">
            Finished articles persisted in your library
          </p>
        </Card>

        <Card className="p-5 space-y-2">
          <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
            <span>Currently Processing</span>
            <Clock className="h-4 w-4 text-amber-400" />
          </div>
          <div className="text-2xl font-bold text-amber-400">
            {profile.stats.processingJobs}
          </div>
          <p className="text-[11px] text-muted-foreground">
            Active background jobs running via Inngest
          </p>
        </Card>
      </div>

      {/* Edit Display Name Card */}
      <Card className="p-6 space-y-4">
        <div>
          <h3 className="text-base font-bold">Profile Settings</h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            Update how your name appears in the DevScribe AI header and workspace.
          </p>
        </div>

        {error && (
          <div
            role="alert"
            className="p-3 bg-destructive/10 border border-destructive/20 rounded-md flex items-center gap-2 text-xs text-destructive"
          >
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {savedNotice && (
          <div
            role="status"
            className="p-3 bg-emerald-500/10 border border-emerald-500/20 rounded-md flex items-center gap-2 text-xs text-emerald-400"
          >
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>{savedNotice}</span>
          </div>
        )}

        <form onSubmit={handleSaveProfile} noValidate className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label htmlFor="displayName" className="text-xs font-semibold text-foreground">
                Display Name
              </label>
              <div className="relative">
                <User className="absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
                <input
                  id="displayName"
                  type="text"
                  required
                  minLength={2}
                  maxLength={80}
                  value={nameInput}
                  onChange={(e) => setNameInput(e.target.value)}
                  placeholder="Enter your full name"
                  className="w-full rounded-md border border-border bg-background pl-9 pr-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-primary"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="accountEmail" className="text-xs font-semibold text-foreground">
                Email Address
              </label>
              <div className="relative">
                <Mail className="absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
                <input
                  id="accountEmail"
                  type="email"
                  disabled
                  value={profile.email}
                  className="w-full rounded-md border border-border bg-secondary/40 pl-9 pr-3 py-2 text-sm text-muted-foreground cursor-not-allowed"
                />
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between pt-2">
            <p className="text-[11px] text-muted-foreground">
              Note: Signing out or closing your browser never interrupts background article generation.
            </p>
            <Button type="submit" disabled={saving} className="gap-2 shrink-0">
              {saving ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Saving...
                </>
              ) : (
                <>
                  <Save className="h-4 w-4" />
                  Save Changes
                </>
              )}
            </Button>
          </div>
        </form>
      </Card>
    </div>
  );
}
