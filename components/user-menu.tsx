"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { Settings, LifeBuoy, LogOut, TriangleAlert } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { UserAvatar } from "@/components/settings/user-avatar";
import type { BankAttention } from "@/lib/consent";
import { cn } from "@/lib/utils";

/** The avatar+name in the header is the trigger, not a direct link - open
 * it to get Settings (the standalone top-nav Settings link was removed -
 * this is the only way in now), Help, and Sign out. A bank connection that
 * has run out, or is about to, adds a badge to the trigger and a link per
 * account in the menu, straight to Settings > Bank sync.
 * `onSignOut` is a server action reference passed down from app-header.tsx
 * (a Server Component) - calling a server action from a plain onClick, not
 * just a <form action>, is the supported way to invoke one from inside a
 * Client Component. */
export function UserMenu({
  userId,
  name,
  email,
  color,
  imageVersion,
  bankAttention,
  onSignOut,
}: {
  userId: number;
  name: string | null;
  email: string;
  color: string | null;
  imageVersion: number | null;
  /** Bank accounts to renew, most urgent first (lib/consent.ts). */
  bankAttention: BankAttention[];
  /** Absent in the desktop build (no sign-in, so nothing to sign out of). */
  onSignOut?: () => Promise<void>;
}) {
  // Client-side proof of the i18n pipeline, alongside app-header.tsx's
  // server-side getTranslations() - NextIntlClientProvider (app/layout.tsx)
  // only gets genuinely exercised by a "use client" component actually
  // calling useTranslations(); nothing did, until this.
  const t = useTranslations("userMenu");
  const expired = bankAttention.some((a) => a.daysLeft < 0);
  const attentionTitle = bankAttention.length > 0 ? t("bankAttentionTitle", { count: bankAttention.length }) : null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            className="flex items-center gap-2 rounded-md px-2 py-1 text-sm text-foreground transition-colors hover:bg-accent"
            title={attentionTitle ? `${t("account")}: ${attentionTitle}` : t("account")}
            data-tour="user-menu"
          >
            <UserAvatar userId={userId} name={name} email={email} color={color} imageVersion={imageVersion} size={28} />
            <span className="hidden max-w-32 truncate sm:inline">{name || email}</span>
            {attentionTitle && (
              <span
                aria-label={attentionTitle}
                className={cn(
                  "flex min-w-[1.25rem] items-center justify-center rounded-full px-1 text-[0.65rem] font-semibold text-white",
                  expired ? "bg-status-critical" : "bg-status-warning"
                )}
              >
                {bankAttention.length}
              </span>
            )}
          </button>
        }
      />
      {/* Wide enough for an account name and its status on a phone, where the trigger shows only the avatar. */}
      <DropdownMenuContent align="end" className={cn(bankAttention.length > 0 && "min-w-60")}>
        <DropdownMenuItem render={<Link href="/settings" />}>
          <Settings className="size-4" />
          {t("settings")}
        </DropdownMenuItem>
        <DropdownMenuItem render={<Link href="/help" />}>
          <LifeBuoy className="size-4" />
          {t("help")}
        </DropdownMenuItem>
        {bankAttention.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <p className="px-2 py-1 text-xs font-medium text-muted-foreground">{t("bankAttentionHeading")}</p>
            {bankAttention.map((a) => (
              <DropdownMenuItem key={a.id} render={<Link href="/settings?tab=bank-sync" />} className="items-start">
                <TriangleAlert className={cn("mt-0.5 size-4", a.daysLeft < 0 ? "text-status-critical" : "text-status-warning")} />
                <span className="flex min-w-0 flex-col">
                  <span className="truncate">{a.name}</span>
                  <span className={cn("text-xs", a.daysLeft < 0 ? "text-status-critical" : "text-status-warning")}>
                    {a.daysLeft < 0 ? t("bankExpired") : a.daysLeft === 0 ? t("bankEndsToday") : t("bankEndsIn", { days: a.daysLeft })}
                  </span>
                </span>
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
          </>
        )}
        {onSignOut && (
          <DropdownMenuItem variant="destructive" onClick={() => onSignOut()}>
            <LogOut className="size-4" />
            {t("signOut")}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
