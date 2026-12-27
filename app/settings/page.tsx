import { Tags } from "lucide-react";
import { isDesktopMode } from "@/lib/desktop/mode";
import { flattenCategories } from "@/lib/categories-flat";
import { features } from "@/lib/features";
import { formatSyncTime, syncSlotHours, syncTimeZone } from "@/lib/sync-schedule";
import {
  getCategoryTree,
  getIncomeSourceList,
  getArchivedCategories,
  getArchivedIncomeSources,
} from "@/lib/db/queries";
import { getPeopleWithBalances, getArchivedPeople } from "@/lib/db/debt";
import { getBuckets } from "@/lib/db/savings";
import { bucketColor } from "@/lib/savings-math";
import { getAppSettings } from "@/lib/db/settings";
import { getBankAccounts, getCategoryRules, getRecentTransactions } from "@/lib/db/bank-sync";
import { getBills } from "@/lib/db/bills";
import { isHouseholdEnabled } from "@/lib/db/household";
import { HouseholdAdminToggle } from "@/components/household/household-admin-toggle";
import { ruleConditionsOf } from "@/lib/rules";
import { accountLabels } from "@/lib/accounts";
import { buildGroupColorMap, GROUP_PALETTE, UNGROUPED } from "@/lib/group-colors";
import { getGroupStyles } from "@/lib/db/groups";
import { GroupRow } from "@/components/settings/group-row";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { HelpTip } from "@/components/help-tip";
import { AddCategoryDialog } from "@/components/grid/add-category-dialog";
import { AddIncomeSourceDialog } from "@/components/grid/add-income-source-dialog";
import { AddPersonDialog } from "@/components/debt/add-person-dialog";
import { CategorySettingsRow } from "@/components/settings/category-settings-row";
import { CategorySelectionProvider } from "@/components/settings/category-selection-provider";
import { CategoryBulkBar } from "@/components/settings/category-bulk-bar";
import { IncomeSourceSettingsRow } from "@/components/settings/income-source-settings-row";
import { PersonSettingsRow } from "@/components/settings/person-settings-row";
import { PreferencesSettings } from "@/components/settings/preferences-settings";
import { BackupSettings } from "@/components/settings/backup-settings";
import type { AutoBackupView } from "@/components/settings/auto-backup-panel";
import { describeSchedule } from "@/lib/auto-backup-settings";
import { autoBackupStatus } from "@/lib/auto-backup";
import { BankAccountSettingsRow } from "@/components/settings/bank-account-settings-row";
import { daysUntil } from "@/lib/consent";
import { CategoryRuleSettingsRow } from "@/components/settings/category-rule-settings-row";
import { AddCategoryRuleDialog } from "@/components/settings/add-category-rule-dialog";
import { ConnectBankAccountDialog } from "@/components/settings/connect-bank-account-dialog";
import { BankSyncSchedule } from "@/components/settings/bank-sync-schedule";
import { GocardlessCredentialsForm } from "@/components/settings/gocardless-credentials-form";
import { hasGocardlessCredentials } from "@/lib/db/gocardless-credentials";
import { hasEnableBankingCredentials } from "@/lib/db/enable-banking-credentials";
import { EnableBankingCredentialsForm } from "@/components/settings/enable-banking-credentials-form";
import { ENABLE_BANKING_PROVIDER, GOCARDLESS_PROVIDER } from "@/lib/bank-provider-names";
import { enableBankingRedirectUrl } from "@/lib/enable-banking";
import { ArchivedList } from "@/components/settings/archived-list";
import { FilterableList } from "@/components/settings/filterable-list";
import {
  unarchiveCategory,
  unarchiveIncomeSource,
} from "@/app/grid/actions";
import { restorePerson } from "@/app/debt/actions";
import { withCurrentUser } from "@/lib/db/current-user";
import { ManualBackup } from "@/components/settings/manual-backup";
import { AppLockPanel } from "@/components/settings/app-lock-panel";
import { toCsvAccounts } from "@/lib/csv-accounts";
import { IngestPanel, type IngestView } from "@/components/settings/ingest-panel";
import { ingestStatus } from "@/lib/ingest-run";
import { isLockEnabled } from "@/lib/desktop/lock";
import { AvatarPicker } from "@/components/settings/avatar-picker";
import { UsersPanel, type PublicUser } from "@/components/settings/users-panel";
import { MigrateLegacyButton } from "@/components/settings/migrate-legacy-button";
import { DeleteAccountButton } from "@/components/settings/delete-account-button";
import { listUsers } from "@/lib/db/users";
import { canDisable } from "@/lib/accounts-rules";

export const dynamic = "force-dynamic";

// Tab order as shown. `?tab=` can open any of them directly (the bank
// connection callback uses ?tab=bank-sync). "admin" is admin-only -
// filtered out of what's actually shown in the page body below, but still
// listed here so an old admin-only link still resolves (via TAB_ALIASES)
// instead of silently falling back to "account".
const SETTINGS_TABS = ["account", "bank-sync", "categories", "income", "debt", "rules", "admin"];
// Went "lenders" -> "people" -> "debt". "Lenders" only described half of
// what it tracks (someone who owes YOU isn't a lender); "people" was wrong
// the other way (the list is just as often a company - Creation, Lendable
// - not a person). "debt" sidesteps naming the entity type at all, and
// matches the nav item (/debt) for the same feature. Both earlier names
// kept as aliases so neither old link breaks. "preferences" and
// "backup"/"users" used to be their own tabs, now folded into "account" and
// "admin".
const TAB_ALIASES: Record<string, string> = { lenders: "debt", people: "debt", preferences: "account", backup: "admin", users: "admin" };

// Amounts are stored as pence; forms and the list show pounds.
const displayConditions = (r: Parameters<typeof ruleConditionsOf>[0]) =>
  ruleConditionsOf(r).map((c) => ({
    field: c.field,
    operator: c.operator,
    value: c.field === "amount" ? (parseInt(c.value, 10) / 100).toFixed(2) : c.value,
  }));

/** The redirect URL to show in the setup steps, or null when the server has none
 * configured (the steps then describe it in words instead of failing the page). */
function safeEnableBankingRedirectUrl(): string | null {
  try {
    return enableBankingRedirectUrl();
  } catch {
    return null;
  }
}

export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string; connected?: string; bankSyncError?: string }>;
}) {
  return withCurrentUser(async (me) => {
  const { tab, connected, bankSyncError } = await searchParams;
  const [
    categoryTree,
    incomeSources,
    people,
    archivedCategories,
    archivedIncomeSources,
    archivedPeople,
    appSettings,
    bankAccounts,
    categoryRules,
    savingsBuckets,
    gocardlessConfigured,
    enableBankingConfigured,
    bills,
    householdEnabled,
    groupStyles,
  ] = await Promise.all([
    getCategoryTree(),
    getIncomeSourceList(),
    getPeopleWithBalances(),
    getArchivedCategories(),
    getArchivedIncomeSources(),
    getArchivedPeople(),
    getAppSettings(),
    getBankAccounts(),
    getCategoryRules(),
    getBuckets(),
    hasGocardlessCredentials(),
    hasEnableBankingCredentials(),
    getBills(),
    isHouseholdEnabled(),
    getGroupStyles(),
  ]);
  const recentByAccount = await getRecentTransactions(bankAccounts.map((a) => a.id), 5);
  const buckets = savingsBuckets.map((b) => ({ id: b.id, name: b.name, color: bucketColor(b) }));
  const bucketNameById = new Map(buckets.map((b) => [b.id, b.name]));
  const billNamesByCategoryId = new Map<number, string[]>();
  for (const bill of bills) {
    if (bill.categoryId === null) continue;
    billNamesByCategoryId.set(bill.categoryId, [...(billNamesByCategoryId.get(bill.categoryId) ?? []), bill.name]);
  }

  const groupColors = buildGroupColorMap(categoryTree, groupStyles);
  const existingGroups = Array.from(
    new Set(categoryTree.map((c) => c.groupName).filter((g): g is string => !!g))
  );

  const flatCategories = flattenCategories(categoryTree);
  const categoryNameById = new Map(flatCategories.map((c) => [c.id, c.name]));
  const personNameById = new Map(people.map((p) => [p.id, p.name]));
  const accounts = accountLabels(bankAccounts);
  const accountNameById = new Map(accounts.map((a) => [String(a.id), a.name]));
  const incomeSourceNameById = new Map(incomeSources.map((s) => [s.id, s.name]));

  const allowedEmail = process.env.ALLOWED_EMAIL;
  const publicUsers: PublicUser[] = me.isAdmin
    ? (await listUsers()).map((u) => ({
        id: u.id,
        email: u.email,
        name: u.name,
        isAdmin: u.isAdmin,
        disabledAt: u.disabledAt ? u.disabledAt.toISOString() : null,
        linked: u.oidcSub !== null,
        createdAt: u.createdAt,
        canDisable: canDisable({ email: u.email, isAdmin: u.isAdmin }, allowedEmail),
      }))
    : [];

  const desktop = isDesktopMode();
  const requestedTab = TAB_ALIASES[tab ?? ""] ?? tab ?? "";
  // A desktop link to a tab it doesn't have (bank-sync) opens the default instead of a blank page.
  const initialTab = SETTINGS_TABS.includes(requestedTab) && (features.bankSync || requestedTab !== "bank-sync") ? requestedTab : "account";

  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold tracking-tight">Settings</h1>

      <Tabs defaultValue={initialTab}>
        {/* Same horizontal-scroll, hidden-scrollbar treatment as the main
            header nav (components/app-header.tsx) - on a narrow phone this
            row has as many triggers as the main nav has links, and was
            overflowing the same way before this. w-full (overriding
            TabsList's own w-fit) so it actually has room to scroll within
            instead of just overflowing its own fit-content box. */}
        <TabsList className="w-full justify-start overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <TabsTrigger value="account" className="shrink-0">Account settings</TabsTrigger>
          {features.bankSync && <TabsTrigger value="bank-sync" className="shrink-0">Bank sync</TabsTrigger>}
          <TabsTrigger value="categories" className="shrink-0">Categories</TabsTrigger>
          <TabsTrigger value="income" className="shrink-0">Income</TabsTrigger>
          <TabsTrigger value="debt" className="shrink-0">Debts</TabsTrigger>
          <TabsTrigger value="rules" className="shrink-0">Rules</TabsTrigger>
          {me.isAdmin && <TabsTrigger value="admin" className="shrink-0">Admin</TabsTrigger>}
        </TabsList>

        <TabsContent value="categories" className="space-y-4 pt-4">
          <Tabs defaultValue="categories">
            <TabsList>
              <TabsTrigger value="categories">Categories</TabsTrigger>
              <TabsTrigger value="groups">Groups</TabsTrigger>
            </TabsList>

            <TabsContent value="categories" className="space-y-4 pt-4">
              <CategorySelectionProvider>
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm text-muted-foreground">
                  Rename, regroup, add subcategories, or archive. Press and hold a name to drag it into place. Tick several to change them at once.
                  <span className="ml-1 inline-flex align-middle"><HelpTip id="settings.categoryLinks" /></span>
                </p>
                <AddCategoryDialog
                  topLevelCategories={categoryTree.map((c) => ({ id: c.id, name: c.name }))}
                  existingGroups={existingGroups}
                />
              </div>

              <CategoryBulkBar existingGroups={existingGroups} householdEnabled={householdEnabled} />

              <FilterableList
                label="categories"
                placeholder="Search categories, subcategories or groups"
                items={categoryTree.map((category) => ({
                  key: category.id,
                  // A parent row shows its subcategories, so it matches on them too.
                  texts: [
                    category.name,
                    category.groupName,
                    category.linkedDebtPersonId ? personNameById.get(category.linkedDebtPersonId) : null,
                    category.linkedBucketId ? bucketNameById.get(category.linkedBucketId) : null,
                    ...billNamesByCategoryId.get(category.id) ?? [],
                    ...category.children.flatMap((child) => [
                      child.name,
                      child.linkedDebtPersonId ? personNameById.get(child.linkedDebtPersonId) : null,
                      child.linkedBucketId ? bucketNameById.get(child.linkedBucketId) : null,
                      ...billNamesByCategoryId.get(child.id) ?? [],
                    ]),
                  ],
                  node: (
                    <CategorySettingsRow
                      category={category}
                      color={groupColors.get(category.groupName ?? UNGROUPED)!}
                      buckets={buckets}
                      bills={bills}
                      householdEnabled={householdEnabled}
                      existingGroups={existingGroups}
                      topLevelCategories={categoryTree.map((c) => ({ id: c.id, name: c.name }))}
                      billCategories={flatCategories}
                      people={people.map((p) => ({ id: p.id, name: p.name }))}
                    />
                  ),
                }))}
              />

              {archivedCategories.length > 0 && (
                <div className="pt-2">
                  <h2 className="pb-1 text-sm font-medium text-muted-foreground">Archived</h2>
                  <ArchivedList
                    items={archivedCategories}
                    restoreAction={unarchiveCategory}
                    emptyLabel="No archived categories."
                  />
                </div>
              )}
              </CategorySelectionProvider>
            </TabsContent>

            <TabsContent value="groups" className="space-y-4 pt-4">
              <p className="text-sm text-muted-foreground">
                Rename a group, or give it its own colour instead of the automatic one.
                <span className="ml-1 inline-flex align-middle"><HelpTip id="settings.group" /></span>
              </p>
              {existingGroups.length === 0 ? (
                <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-border py-16 text-center text-muted-foreground">
                  <Tags className="size-6" />
                  <p>No categories have a group yet.</p>
                </div>
              ) : (
                <div className="space-y-2">
                  {[...existingGroups].sort().map((name) => (
                    // groupColors is built from this same categoryTree, so
                    // every name here is guaranteed a real entry - never
                    // actually falls through to the fallback, which exists
                    // only so this isn't a non-null assertion.
                    <GroupRow key={name} name={name} color={groupColors.get(name) ?? "var(--chart-1)"} custom={groupStyles.has(name)} />
                  ))}
                </div>
              )}
            </TabsContent>
          </Tabs>
        </TabsContent>

        <TabsContent value="income" className="space-y-4 pt-4">
          <div className="flex items-center justify-between">
            <p className="text-sm text-muted-foreground">
              Add, rename, reorder (press and hold) or archive income sources.
              <span className="ml-1 inline-flex align-middle"><HelpTip id="settings.payAnchor" /></span>
            </p>
            <AddIncomeSourceDialog />
          </div>

          <div className="space-y-2">
            {incomeSources.map((source, index) => (
              <IncomeSourceSettingsRow
                key={source.id}
                id={source.id}
                name={source.name}
                isPayAnchor={source.isPayAnchor}
                requiresDebtPerson={source.requiresDebtPerson}
                color={source.color}
                fallbackColor={GROUP_PALETTE[index % GROUP_PALETTE.length]}
                sharedToHousehold={source.sharedToHousehold}
                householdEnabled={householdEnabled}
              />
            ))}
          </div>

          {archivedIncomeSources.length > 0 && (
            <div className="pt-2">
              <h2 className="pb-1 text-sm font-medium text-muted-foreground">Archived</h2>
              <ArchivedList
                items={archivedIncomeSources}
                restoreAction={unarchiveIncomeSource}
                emptyLabel="No archived income sources."
              />
            </div>
          )}
        </TabsContent>

        <TabsContent value="debt" className="space-y-4 pt-4">
          <div className="flex items-center justify-between">
            <p className="text-sm text-muted-foreground">
              Add or archive people (or companies) you track a running balance with - either direction.
            </p>
            <AddPersonDialog />
          </div>

          <div className="space-y-2">
            {people.map((person, index) => (
              <PersonSettingsRow key={person.id} person={person} fallbackColor={GROUP_PALETTE[index % GROUP_PALETTE.length]} />
            ))}
          </div>

          {archivedPeople.length > 0 && (
            <div className="pt-2">
              <h2 className="pb-1 text-sm font-medium text-muted-foreground">Archived</h2>
              <ArchivedList
                items={archivedPeople}
                restoreAction={restorePerson}
                emptyLabel="Nothing archived."
              />
            </div>
          )}
        </TabsContent>

        <TabsContent value="rules" className="space-y-4 pt-4">
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="flex items-center gap-1 text-sm font-medium">
                  Auto-categorization rules
                  <HelpTip id="settings.rules" />
                </h2>
                <p className="text-xs text-muted-foreground">
                  Runs automatically when a transaction imports - first match wins.
                </p>
              </div>
              <AddCategoryRuleDialog
                categories={flatCategories}
                incomeSources={incomeSources.map((s) => ({ id: s.id, name: s.name }))}
                people={people.map((p) => ({ id: p.id, name: p.name }))}
                accounts={accounts}
                buckets={buckets.map((b) => ({ id: b.id, name: b.name }))}
              />
            </div>
            {categoryRules.length === 0 ? (
              <p className="text-sm text-muted-foreground">No rules yet.</p>
            ) : (
              <FilterableList
                label="rules"
                placeholder="Search rules by payee, amount, account or category"
                items={categoryRules.map((r) => {
                  const conditions = displayConditions(r).map((c) =>
                    c.field === "account" ? { ...c, value: accountNameById.get(c.value) ?? "an unlinked account" } : c
                  );
                  const targetName =
                    r.targetType === "ignore"
                      ? "Ignore"
                      : r.targetType === "income"
                        ? (incomeSourceNameById.get(r.incomeSourceId!) ?? "Unknown income source")
                        : (categoryNameById.get(r.categoryId!) ?? "Unknown category");
                  const debtPersonName = r.debtPersonId ? (personNameById.get(r.debtPersonId) ?? null) : null;
                  const savingsBucketName = r.savingsBucketId ? (bucketNameById.get(r.savingsBucketId) ?? "a removed bucket") : null;
                  return {
                    key: r.id,
                    texts: [...conditions.map((c) => c.value), targetName, debtPersonName, savingsBucketName],
                    node: (
                      <CategoryRuleSettingsRow
                        id={r.id}
                        editor={
                          <AddCategoryRuleDialog
                            categories={flatCategories}
                            incomeSources={incomeSources.map((s) => ({ id: s.id, name: s.name }))}
                            people={people.map((p) => ({ id: p.id, name: p.name }))}
                            accounts={accounts}
                            buckets={buckets.map((b) => ({ id: b.id, name: b.name }))}
                            rule={{
                              id: r.id,
                              conditions: displayConditions(r),
                              targetType: r.targetType,
                              categoryId: r.categoryId,
                              incomeSourceId: r.incomeSourceId,
                              debtPersonId: r.debtPersonId,
                              savingsBucketId: r.savingsBucketId,
                            }}
                          />
                        }
                        conditions={conditions}
                        targetName={targetName}
                        debtPersonName={debtPersonName}
                        savingsBucketName={savingsBucketName}
                        debtKind={r.targetType === "income" ? "loan" : "repayment"}
                    targetKind={r.targetType}
                      />
                    ),
                  };
                })}
              />
            )}
          </div>
        </TabsContent>

        {features.bankSync && (
        <TabsContent value="bank-sync" className="space-y-6 pt-4">
          {connected && (
            <p className="rounded-lg border border-status-good/30 bg-status-good/10 px-3 py-2 text-sm text-status-good">
              Connected {connected} account{connected === "1" ? "" : "s"}.
            </p>
          )}
          {bankSyncError && (
            <p className="rounded-lg border border-status-critical/30 bg-status-critical/10 px-3 py-2 text-sm text-status-critical">
              {/* bankSyncError is one of a few fixed codes the callback route sets - never raw provider text (see its own comment on why). */}
              Connection failed
              {bankSyncError === "missing_state"
                ? " (the link had expired)"
                : bankSyncError.startsWith("not_linked_")
                  ? " (the bank didn't finish linking)"
                  : bankSyncError === "denied"
                    ? " (access was refused at the bank)"
                    : bankSyncError === "no_accounts"
                      ? " (the bank shared no accounts)"
                      : ""}
              . Try again, or check the bank wasn&apos;t closed partway through.
            </p>
          )}

          <BankSyncSchedule
            enabled={appSettings.bankSyncEnabled}
            frequencyHours={appSettings.bankSyncFrequencyHours}
            slotLabel={Object.fromEntries(
              [6, 12, 24].map((h) => [h, `${syncSlotHours(h).map((x) => `${String(x).padStart(2, "0")}:00`).join(", ")} (${syncTimeZone()})`])
            )}
          />

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-medium">Linked accounts</h2>
              <ConnectBankAccountDialog
                providers={[
                  // GoCardless first: it is the one that reaches UK banks.
                  ...(gocardlessConfigured ? [{ id: GOCARDLESS_PROVIDER, label: "GoCardless" }] : []),
                  ...(enableBankingConfigured ? [{ id: ENABLE_BANKING_PROVIDER, label: "Enable Banking" }] : []),
                ]}
              />
            </div>
            {bankAccounts.length === 0 ? (
              <p className="text-sm text-muted-foreground">No bank accounts linked yet.</p>
            ) : (
              <div className="space-y-2">
                {bankAccounts.map((a) => (
                  <BankAccountSettingsRow
                    key={a.id}
                    id={a.id}
                    displayName={a.displayName}
                    alias={a.alias}
                    recent={recentByAccount.get(a.id) ?? []}
                    provider={a.provider}
                    expiresInDays={daysUntil(a.consentExpiresAt)}
                    lastSyncedAt={a.lastSyncedAt ? a.lastSyncedAt.toString() : null}
                  />
                ))}
              </div>
            )}
          </div>

          <div className="space-y-2 border-t border-border pt-4">
            <h2 className="text-sm font-medium">Enable Banking</h2>
            <p className="text-xs text-muted-foreground">
              Free for personal use. It covers banks in the EU and EEA, not the UK. It reaches only the accounts you link yourself, so each person sets up their own.
            </p>
            <EnableBankingCredentialsForm configured={enableBankingConfigured} redirectUrl={safeEnableBankingRedirectUrl()} />
          </div>
        </TabsContent>
        )}

        <TabsContent value="account" className="space-y-6 pt-4">
          <section className="space-y-3">
            <h2 className="text-sm font-medium">Personal details</h2>
            <AvatarPicker
              userId={me.id}
              name={me.name}
              email={me.email}
              color={me.avatarColor}
              imageVersion={me.avatarImageUpdatedAt ? me.avatarImageUpdatedAt.getTime() : null}
            />
            <p className="text-sm text-muted-foreground">
              {me.name ? `${me.name} · ` : ""}
              {me.email}
            </p>
            <p className="text-xs text-muted-foreground">Account created {me.createdAt}</p>
          </section>

          <div className="space-y-4 border-t border-border pt-4">
            <h2 className="text-sm font-medium">Preferences</h2>
            <p className="text-xs text-muted-foreground">Display preferences for the whole app.</p>
            <PreferencesSettings
              currency={appSettings.currency}
              dateFormat={appSettings.dateFormat}
              locale={appSettings.locale}
              carryOverStartYear={appSettings.carryOverStartYear}
              carryOverStartMonth={appSettings.carryOverStartMonth}
              showDebtTab={appSettings.showDebtTab}
              showNetWorthTab={appSettings.showNetWorthTab}
              showBillsTab={appSettings.showBillsTab}
              showHelpIcons={appSettings.showHelpIcons}
            />
          </div>

          <div className="space-y-2 border-t border-border pt-4">
            <h2 className="text-sm font-medium">
              Ingest folder
              <span className="ml-1 inline-flex align-middle"><HelpTip id="settings.ingest" /></span>
            </h2>
            <IngestPanel view={await ingestView(me.email)} accounts={toCsvAccounts(bankAccounts)} />
          </div>

          {desktop && (
            <div className="space-y-2 border-t border-border pt-4">
              <h2 className="text-sm font-medium">App lock</h2>
              <AppLockPanel enabled={isLockEnabled()} />
            </div>
          )}

          <div className="border-t border-border pt-4">
            <ManualBackup />
          </div>

          <div className="border-t border-border pt-4">
            <MigrateLegacyButton />
          </div>

          {!me.isAdmin && (
            <div className="space-y-2 border-t border-border pt-4">
              <h2 className="text-sm font-medium text-status-critical">Danger zone</h2>
              <DeleteAccountButton />
            </div>
          )}
        </TabsContent>

        {me.isAdmin && (
          <TabsContent value="admin" className="space-y-6 pt-4">
            {features.multiUser && (
              <div className="space-y-4">
                <h2 className="text-sm font-medium">Users</h2>
                <UsersPanel users={publicUsers} />
              </div>
            )}
            {features.bankSync && (
              <div className="space-y-2 border-t border-border pt-4">
                <h2 className="text-sm font-medium">GoCardless API credentials</h2>
                <p className="text-xs text-muted-foreground">
                  One set, shared by every user&apos;s bank connections on this instance. Use this if you already have GoCardless keys.
                  Everyone else can set up Enable Banking instead (Settings &gt; Bank sync).
                </p>
                <GocardlessCredentialsForm configured={gocardlessConfigured} />
              </div>
            )}
            <div className={desktop ? "space-y-4" : "space-y-4 border-t border-border pt-4"}>
              <h2 className="flex items-center gap-1 text-sm font-medium">
                Backup
                {desktop && <HelpTip id="settings.backup" />}
              </h2>
              <BackupSettings auto={await autoBackupView()} />
            </div>
            {features.multiUser && (
              <div className="space-y-2 border-t border-border pt-4">
                <h2 className="text-sm font-medium">Household budget</h2>
                <HouseholdAdminToggle enabled={householdEnabled} />
              </div>
            )}
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
  });
}

/** What the Backup tab shows about the automatic backups, already formatted
 * (times in the app's time zone, so the browser's own zone can't disagree). */
async function autoBackupView(): Promise<AutoBackupView> {
  const s = await autoBackupStatus();
  const common = { paused: s.paused, form: s.form, envDir: s.envDir, hasSaved: s.hasSaved };
  if (!s.enabled) {
    return { ...common, enabled: false, dir: null, protected: false, when: null, next: null, total: 0, writable: true, problem: null, lastError: null, files: [] };
  }
  return {
    ...common,
    enabled: true,
    dir: s.dir,
    protected: s.protected,
    when: describeSchedule(s, s.timeZone),
    next: s.due ? null : formatSyncTime(s.nextAt),
    total: s.total,
    writable: s.writable,
    problem: s.problem,
    lastError: s.lastError,
    files: s.files.map((f) => ({ name: f.name, size: f.size, at: formatSyncTime(f.modifiedAt) })),
  };
}

/** What the Ingest folder section shows, with file times already formatted
 * (in the app's time zone, so the browser's own zone can't disagree). */
async function ingestView(email: string): Promise<IngestView> {
  const s = await ingestStatus(email);
  const base = { desktop: s.desktop, on: s.on, dir: s.dir, savedDir: s.savedDir, suggestion: s.suggestion, problem: s.problem };
  if (s.folder !== "ok") return { ...base, folder: s.folder, ready: 0, waiting: [], strays: [], recent: [] };
  return { ...base, folder: "ok", ready: s.ready, waiting: s.waiting, strays: s.strays, recent: s.recent.map((r) => ({ ...r, at: formatSyncTime(r.at) })) };
}
