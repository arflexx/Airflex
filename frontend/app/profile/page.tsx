"use client";

import { useState, useEffect, useCallback, Suspense } from "react";
import { getToken, getUser, isAuthenticated } from "../lib/auth";
import type { TradeOffer, TradeStatus } from "../../../server/src/types/trade";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { Card } from "../../components/ui/Card";
import { Spinner } from "../../components/ui/Spinner";
import { Modal } from "../../components/ui/Modal";
import { StellarExplorerLink } from "../../components/StellarExplorerLink";
import {
  ProfileDetailsSkeleton,
  TradeHistorySkeleton,
  ProfileWalletSkeleton,
  ProfilePageSkeleton,
} from "./skeletons";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ProfileData {
  id: string;
  maskedPhone: string;
  createdAt: string;
  totalTradesCompleted: number;
  stellarPublicKey: string;
  kycStatus: "unverified" | "pending" | "verified" | "rejected";
  referralCode?: string;
}

interface ProfileResponse {
  data?: ProfileData;
  error?: string;
}

interface TradesResponse {
  data: TradeOffer[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
  error?: string;
}

type FilterStatus = "All" | "Completed" | "Cancelled" | "Locked" | "Active";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const ITEMS_PER_PAGE = 10;

const FILTER_OPTIONS: { value: FilterStatus; label: string }[] = [
  { value: "All",       label: "All" },
  { value: "Completed", label: "Completed" },
  { value: "Cancelled", label: "Cancelled" },
  { value: "Locked",    label: "Disputed" },
  { value: "Active",    label: "Active" },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatAssetType(raw: string): string {
  return raw
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(" ");
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-NG", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString("en-NG", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function StatusBadge({ status }: { status: TradeStatus }) {
  const variant = status === "Active" ? "Open" : status;
  return <Badge variant={variant} />;
}

/** A single stat card in the profile summary */
function StatCard({
  label,
  value,
  icon,
}: {
  label: string;
  value: string | number;
  icon: string;
}) {
  return (
    <Card className="flex flex-col gap-1 p-5">
      <span aria-hidden="true" className="text-2xl">{icon}</span>
      <p className="mt-1 text-2xl font-extrabold text-gray-900 dark:text-gray-100">{value}</p>
      <p className="text-xs font-medium text-gray-500 dark:text-gray-400">{label}</p>
    </Card>
  );
}

/** Pagination controls */
function Pagination({
  page,
  totalPages,
  onPrev,
  onNext,
}: {
  page: number;
  totalPages: number;
  onPrev: () => void;
  onNext: () => void;
}) {
  if (totalPages <= 1) return null;

  return (
    <div className="flex items-center justify-between gap-4 pt-4 border-t border-gray-100 dark:border-gray-700">
      <button
        type="button"
        onClick={onPrev}
        disabled={page <= 1}
        className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 bg-white px-4 py-2 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-40 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700 dark:disabled:opacity-30"
        aria-label="Previous page"
      >
        ← Previous
      </button>

      <p className="text-sm text-gray-500 dark:text-gray-400">
        Page <span className="font-semibold text-gray-900 dark:text-gray-100">{page}</span>{" "}
        of <span className="font-semibold text-gray-900 dark:text-gray-100">{totalPages}</span>
      </p>

      <button
        type="button"
        onClick={onNext}
        disabled={page >= totalPages}
        className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 bg-white px-4 py-2 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-40 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700 dark:disabled:opacity-30"
        aria-label="Next page"
      >
        Next →
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Empty / error states
// ---------------------------------------------------------------------------

function EmptyTrades({ filtered }: { filtered: boolean }) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
      <span aria-hidden="true" className="text-4xl">📭</span>
      <p className="text-sm font-medium text-gray-700 dark:text-gray-300">
        {filtered ? "No trades match this filter." : "You haven't made any trades yet."}
      </p>
      {!filtered && (
        <a
          href="/"
          className="mt-1 text-sm font-semibold text-violet-600 hover:text-violet-700 dark:text-violet-400 dark:hover:text-violet-300"
        >
          Browse the marketplace →
        </a>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Transaction table row
// ---------------------------------------------------------------------------

function TradeRow({
  trade,
  currentUserId,
}: {
  trade: TradeOffer;
  currentUserId: string;
}) {
  const isSeller       = trade.seller_id === currentUserId;
  const counterpartyId = isSeller ? trade.buyer_id : trade.seller_id;
  const counterparty   = counterpartyId
    ? `@${isSeller ? "buyer" : "seller"}_${counterpartyId.slice(-8)}`
    : "—";
  const role = isSeller ? "Seller" : "Buyer";

  return (
    <tr className="group border-b border-gray-50 transition-colors hover:bg-gray-50/60 dark:border-gray-700/60 dark:hover:bg-gray-700/30">
      {/* Date */}
      <td className="py-3.5 pl-5 pr-4 text-sm text-gray-500 dark:text-gray-400 whitespace-nowrap">
        {formatDate(trade.created_at)}
      </td>

      {/* Asset */}
      <td className="px-4 py-3.5">
        <span className="text-sm font-medium text-gray-900 dark:text-gray-100">
          {formatAssetType(trade.asset_type)}
        </span>
      </td>

      {/* Amount */}
      <td className="px-4 py-3.5 text-sm font-semibold text-gray-900 dark:text-gray-100 whitespace-nowrap">
        ₦{trade.amount.toLocaleString()}
      </td>

      {/* Role */}
      <td className="px-4 py-3.5">
        <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${
          isSeller
            ? "bg-violet-100 text-violet-700 dark:bg-violet-900/40 dark:text-violet-300"
            : "bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300"
        }`}>
          {role}
        </span>
      </td>

      {/* Counterparty */}
      <td className="px-4 py-3.5 text-sm text-gray-500 dark:text-gray-400 font-mono">
        {counterparty}
      </td>

      {/* Explorer */}
      <td className="px-4 py-3.5 text-xs">
        {trade.escrow_tx_hash ? (
          <StellarExplorerLink type="transaction" value={trade.escrow_tx_hash} />
        ) : (
          <span className="text-gray-400 font-mono">—</span>
        )}
      </td>

      {/* Status */}
      <td className="py-3.5 pl-4 pr-5 text-right">
        <StatusBadge status={trade.status} />
      </td>
    </tr>
  );
}

// ---------------------------------------------------------------------------
// Mobile trade card (shown on small screens instead of the table)
// ---------------------------------------------------------------------------

function TradeMobileCard({
  trade,
  currentUserId,
}: {
  trade: TradeOffer;
  currentUserId: string;
}) {
  const isSeller       = trade.seller_id === currentUserId;
  const counterpartyId = isSeller ? trade.buyer_id : trade.seller_id;
  const counterparty   = counterpartyId
    ? `@${isSeller ? "buyer" : "seller"}_${counterpartyId.slice(-8)}`
    : "—";

  return (
    <div className="flex flex-col gap-2 rounded-xl border border-gray-100 bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">
            {formatAssetType(trade.asset_type)}
          </p>
          <p className="text-xs text-gray-400 dark:text-gray-500 mt-0.5">
            {formatDateTime(trade.created_at)}
          </p>
        </div>
        <StatusBadge status={trade.status} />
      </div>

      <div className="flex items-center justify-between text-sm">
        <span className="text-gray-500 dark:text-gray-400">Amount</span>
        <span className="font-semibold text-gray-900 dark:text-gray-100">
          ₦{trade.amount.toLocaleString()}
        </span>
      </div>

      <div className="flex items-center justify-between text-sm">
        <span className="text-gray-500 dark:text-gray-400">Counterparty</span>
        <span className="font-mono text-gray-600 dark:text-gray-400 text-xs">{counterparty}</span>
      </div>

      {trade.escrow_tx_hash && (
        <div className="flex items-center justify-between text-sm pt-1 border-t border-gray-100 dark:border-gray-700">
          <span className="text-gray-500 dark:text-gray-400">Explorer</span>
          <StellarExplorerLink type="transaction" value={trade.escrow_tx_hash} />
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Page component
// ---------------------------------------------------------------------------

export default function ProfilePage() {
  const [authChecked, setAuthChecked] = useState(false);
  const [currentUserId, setCurrentUserId] = useState<string>("");

  // Profile data
  const [profile, setProfile]       = useState<ProfileData | null>(null);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [profileLoading, setProfileLoading] = useState(true);
  const [copiedReferral, setCopiedReferral] = useState(false);

  // Trade history
  const [trades, setTrades]         = useState<TradeOffer[]>([]);
  const [pagination, setPagination] = useState({ page: 1, totalPages: 1, total: 0 });
  const [tradesLoading, setTradesLoading] = useState(true);
  const [tradesError, setTradesError]     = useState<string | null>(null);

  // Filter + pagination state
  const [filter, setFilter]   = useState<FilterStatus>("All");
  const [page, setPage]       = useState(1);

  // Deletion modal state (Issue #343)
  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState(false);
  const [deletePhrase, setDeletePhrase]           = useState("");
  const [deleteCountdown, setDeleteCountdown]     = useState(5);
  const [isDeleting, setIsDeleting]               = useState(false);
  const [deleteError, setDeleteError]             = useState<string | null>(null);
  const [deleteSuccess, setDeleteSuccess]         = useState<string | null>(null);

  useEffect(() => {
    if (!isDeleteModalOpen) return;
    setDeleteCountdown(5);
    const interval = setInterval(() => {
      setDeleteCountdown((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(interval);
  }, [isDeleteModalOpen]);

  const isPhraseMatched = deletePhrase.trim().toUpperCase() === "DELETE MY ACCOUNT";
  const isDeleteButtonDisabled = !isPhraseMatched || deleteCountdown > 0 || isDeleting;

  async function handleDeleteAccount() {
    if (!isPhraseMatched || deleteCountdown > 0 || isDeleting) return;
    setIsDeleting(true);
    setDeleteError(null);

    try {
      const token = getToken();
      const res = await fetch(`${apiUrl}/api/v1/profile`, {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });

      const data = await res.json();
      if (!res.ok || data.error) {
        setDeleteError(data.error || "Failed to schedule account deletion.");
      } else {
        setDeleteSuccess(data.message || "Account deletion scheduled. Your personal data will be anonymised in 30 days.");
        setTimeout(() => {
          setIsDeleteModalOpen(false);
          window.location.href = "/";
        }, 2000);
      }
    } catch {
      setDeleteError("Network error. Please try again.");
    } finally {
      setIsDeleting(false);
    }
  }

  const apiUrl = process.env["NEXT_PUBLIC_API_URL"] ?? "http://localhost:3001";

  // -------------------------------------------------------------------------
  // Auth guard
  // -------------------------------------------------------------------------
  useEffect(() => {
    if (!isAuthenticated()) {
      window.location.href = "/auth/signup?returnTo=" + encodeURIComponent("/profile");
      return;
    }
    const user = getUser();
    setCurrentUserId(user?.id ?? "");
    setAuthChecked(true);
  }, []);

  // -------------------------------------------------------------------------
  // Fetch profile metadata
  // -------------------------------------------------------------------------
  useEffect(() => {
    if (!authChecked) return;

    const token = getToken();
    if (!token) return;

    setProfileLoading(true);
    setProfileError(null);

    fetch(`${apiUrl}/api/v1/profile`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((r) => r.json() as Promise<ProfileResponse>)
      .then((data) => {
        if (data.error || !data.data) {
          setProfileError(data.error ?? "Failed to load profile.");
        } else {
          setProfile(data.data);
        }
      })
      .catch(() => setProfileError("Network error. Check your connection."))
      .finally(() => setProfileLoading(false));
  }, [authChecked, apiUrl]);

  // -------------------------------------------------------------------------
  // Fetch trade history (re-runs when page or filter changes)
  // -------------------------------------------------------------------------
  const fetchTrades = useCallback(() => {
    const token = getToken();
    if (!token) return;

    setTradesLoading(true);
    setTradesError(null);

    const params = new URLSearchParams({
      page:   String(page),
      limit:  String(ITEMS_PER_PAGE),
      status: filter,
    });

    fetch(`${apiUrl}/api/v1/profile/trades?${params.toString()}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((r) => r.json() as Promise<TradesResponse>)
      .then((data) => {
        if (data.error) {
          setTradesError(data.error);
        } else {
          setTrades(data.data ?? []);
          setPagination({
            page:       data.pagination.page,
            totalPages: data.pagination.totalPages,
            total:      data.pagination.total,
          });
        }
      })
      .catch(() => setTradesError("Network error. Check your connection."))
      .finally(() => setTradesLoading(false));
  }, [page, filter, apiUrl]);

  useEffect(() => {
    if (authChecked) fetchTrades();
  }, [authChecked, fetchTrades]);

  // Reset to page 1 when filter changes
  function handleFilterChange(value: FilterStatus) {
    setFilter(value);
    setPage(1);
  }

  // -------------------------------------------------------------------------
  // Loading / auth gate
  // -------------------------------------------------------------------------
  if (!authChecked) {
    return <ProfilePageSkeleton />;
  }

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------
  return (
    <div className="flex flex-col gap-10">

      {/* ------------------------------------------------------------------ */}
      {/* Page heading                                                         */}
      {/* ------------------------------------------------------------------ */}
      <div>
        <p className="mb-1 text-xs font-semibold uppercase tracking-widest text-violet-500 dark:text-violet-400">
          Account
        </p>
        <h1 className="text-3xl font-extrabold tracking-tight text-gray-900 dark:text-gray-100">
          My Profile
        </h1>
      </div>

      {/* ------------------------------------------------------------------ */}
      {/* Profile summary                                                      */}
      {/* ------------------------------------------------------------------ */}
      <Suspense fallback={<ProfileDetailsSkeleton />}>
        {profileLoading ? (
          <ProfileDetailsSkeleton />
        ) : profileError ? (
          <div
            role="alert"
            className="rounded-xl border border-red-200 bg-red-50 px-5 py-4 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-400"
          >
            {profileError}
          </div>
        ) : profile ? (
          <section aria-labelledby="profile-summary-heading">
            <h2
              id="profile-summary-heading"
              className="mb-4 text-lg font-bold text-gray-900 dark:text-gray-100"
            >
              Account Details
            </h2>

            {/* Stats grid */}
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
              <StatCard
                icon="📱"
                label="Phone number"
                value={profile.maskedPhone}
              />
              <StatCard
                icon="📅"
                label="Member since"
                value={formatDate(profile.createdAt)}
              />
              <StatCard
                icon="✅"
                label="Trades completed"
                value={profile.totalTradesCompleted}
              />
            </div>

            {/* KYC verification status */}
            <Card className="mt-4 flex flex-col gap-2 p-5">
              <p className="text-xs font-medium text-gray-500 dark:text-gray-400">
                Seller verification (KYC)
              </p>
              {profile.kycStatus === "verified" ? (
                <p className="text-sm font-semibold text-green-700 dark:text-green-400">
                  ✓ Verified — you can create listings on the marketplace.
                </p>
              ) : profile.kycStatus === "pending" ? (
                <>
                  <p className="text-sm font-semibold text-amber-700 dark:text-amber-400">
                    ⏳ KYC Pending Review
                  </p>
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    Your documents are being reviewed. Selling will be enabled once approved.
                  </p>
                </>
              ) : (
                <>
                  <p className="text-sm font-semibold text-gray-800 dark:text-gray-200">
                    Verification required to sell
                  </p>
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    Complete identity verification before creating marketplace listings.
                  </p>
                  <a
                    href="/kyc"
                    className="mt-1 inline-flex w-fit items-center text-sm font-semibold text-violet-600 hover:text-violet-700 dark:text-violet-400"
                  >
                    Start KYC verification →
                  </a>
                </>
              )}
            </Card>

            {/* Stellar public key */}
            {profile.stellarPublicKey && (
              <Card className="mt-4 flex flex-col gap-1 p-5">
                <p className="text-xs font-medium text-gray-500 dark:text-gray-400">
                  Stellar Public Key
                </p>
                <StellarExplorerLink
                  type="account"
                  value={profile.stellarPublicKey}
                  className="text-xs font-mono break-all"
                  truncate={false}
                />
              </Card>
            )}

            {/* Referral link */}
            {profile.referralCode && (
              <Card className="mt-4 flex flex-col gap-3 p-5">
                <div>
                  <p className="text-xs font-medium text-gray-500 dark:text-gray-400">
                    Your referral link
                  </p>
                  <p className="text-sm text-gray-700 dark:text-gray-300 mt-0.5">
                    Share your link with friends to earn rewards when they trade.
                  </p>
                </div>
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                  <div className="flex-1 rounded-xl border border-gray-200 bg-gray-50 px-4 py-2.5 text-sm font-mono text-gray-800 dark:border-gray-700 dark:bg-gray-900/50 dark:text-gray-200 select-all overflow-x-auto">
                    {typeof window !== "undefined"
                      ? `${window.location.origin}/auth/signup?ref=${profile.referralCode}`
                      : `https://airflex.ng/auth/signup?ref=${profile.referralCode}`}
                  </div>
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => {
                      const link =
                        typeof window !== "undefined"
                          ? `${window.location.origin}/auth/signup?ref=${profile.referralCode}`
                          : `https://airflex.ng/auth/signup?ref=${profile.referralCode}`;
                      navigator.clipboard?.writeText(link);
                      setCopiedReferral(true);
                      setTimeout(() => setCopiedReferral(false), 2000);
                    }}
                    className="whitespace-nowrap"
                  >
                    {copiedReferral ? "Copied! ✓" : "Copy Link"}
                  </Button>
                </div>
              </Card>
            )}
          </section>
        ) : null}
      </Suspense>

      {/* ------------------------------------------------------------------ */}
      {/* Transaction history                                                  */}
      {/* ------------------------------------------------------------------ */}
      <Suspense fallback={<TradeHistorySkeleton />}>
        {tradesLoading ? (
          <TradeHistorySkeleton />
        ) : (
          <section aria-labelledby="history-heading">
            <div className="mb-5 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <h2
                  id="history-heading"
                  className="text-lg font-bold text-gray-900 dark:text-gray-100"
                >
                  Transaction History
                </h2>
                {!tradesLoading && (
                  <p className="mt-0.5 text-sm text-gray-500 dark:text-gray-400">
                    {pagination.total} trade{pagination.total !== 1 ? "s" : ""} total
                  </p>
                )}
              </div>

              {/* Filter control */}
              <div
                role="group"
                aria-label="Filter trades by status"
                className="flex flex-wrap gap-2"
              >
                {FILTER_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => handleFilterChange(opt.value)}
                    aria-pressed={filter === opt.value}
                    className={`rounded-lg border px-3 py-1.5 text-xs font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 ${
                      filter === opt.value
                        ? "border-violet-500 bg-violet-600 text-white"
                        : "border-gray-200 bg-white text-gray-600 hover:border-violet-300 hover:text-violet-700 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-400 dark:hover:border-violet-500 dark:hover:text-violet-400"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Error */}
            {tradesError && (
              <div
                role="alert"
                className="rounded-xl border border-red-200 bg-red-50 px-5 py-4 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-400"
              >
                {tradesError}
                <button
                  type="button"
                  onClick={fetchTrades}
                  className="ml-3 font-semibold underline hover:no-underline"
                >
                  Retry
                </button>
              </div>
            )}

            {/* Empty */}
            {!tradesError && trades.length === 0 && (
              <EmptyTrades filtered={filter !== "All"} />
            )}

            {/* Desktop table */}
            {!tradesError && trades.length > 0 && (
              <>
                <div className="hidden sm:block overflow-x-auto rounded-2xl border border-gray-100 bg-white dark:border-gray-700 dark:bg-gray-800">
                  <table className="w-full text-left" aria-label="Transaction history">
                    <thead>
                      <tr className="border-b border-gray-100 dark:border-gray-700">
                        <th className="py-3 pl-5 pr-4 text-xs font-semibold uppercase tracking-widest text-gray-400 dark:text-gray-500">
                          Date
                        </th>
                        <th className="px-4 py-3 text-xs font-semibold uppercase tracking-widest text-gray-400 dark:text-gray-500">
                          Asset
                        </th>
                        <th className="px-4 py-3 text-xs font-semibold uppercase tracking-widest text-gray-400 dark:text-gray-500">
                          Amount
                        </th>
                        <th className="px-4 py-3 text-xs font-semibold uppercase tracking-widest text-gray-400 dark:text-gray-500">
                          Role
                        </th>
                        <th className="px-4 py-3 text-xs font-semibold uppercase tracking-widest text-gray-400 dark:text-gray-500">
                          Counterparty
                        </th>
                        <th className="px-4 py-3 text-xs font-semibold uppercase tracking-widest text-gray-400 dark:text-gray-500">
                          Explorer
                        </th>
                        <th className="py-3 pl-4 pr-5 text-right text-xs font-semibold uppercase tracking-widest text-gray-400 dark:text-gray-500">
                          Status
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {trades.map((trade) => (
                        <TradeRow
                          key={trade.id}
                          trade={trade}
                          currentUserId={currentUserId}
                        />
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Mobile cards */}
                <div className="flex flex-col gap-3 sm:hidden">
                  {trades.map((trade) => (
                    <TradeMobileCard
                      key={trade.id}
                      trade={trade}
                      currentUserId={currentUserId}
                    />
                  ))}
                </div>

                {/* Pagination */}
                <div className="mt-4">
                  <Pagination
                    page={page}
                    totalPages={pagination.totalPages}
                    onPrev={() => setPage((p) => Math.max(1, p - 1))}
                    onNext={() => setPage((p) => Math.min(pagination.totalPages, p + 1))}
                  />
                </div>
              </>
            )}
          </section>
        )}
      </Suspense>

      {/* ------------------------------------------------------------------ */}
      {/* Danger Zone: Account Deletion (Issue #343)                         */}
      {/* ------------------------------------------------------------------ */}
      <Suspense fallback={<ProfileWalletSkeleton />}>
        <section aria-labelledby="danger-zone-heading">
          <h2
            id="danger-zone-heading"
            className="mb-4 text-lg font-bold text-red-700 dark:text-red-400"
          >
            Danger Zone
          </h2>
          <Card className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-red-200 bg-red-50/30 p-5 dark:border-red-900/40 dark:bg-red-950/20">
            <div>
              <h3 className="text-sm font-bold text-gray-900 dark:text-gray-100">
                Delete account
              </h3>
              <p className="mt-1 text-xs text-gray-600 dark:text-gray-400">
                Permanently schedule your account for deletion. Active and locked trades will be cancelled and personal data anonymised after a 30-day grace period.
              </p>
            </div>
            <Button
              type="button"
              variant="danger"
              onClick={() => {
                setDeletePhrase("");
                setDeleteError(null);
                setDeleteSuccess(null);
                setIsDeleteModalOpen(true);
              }}
              className="whitespace-nowrap"
            >
              Delete account
            </Button>
          </Card>
        </section>
      </Suspense>

      {/* Account Deletion Confirmation Modal */}
      <Modal
        isOpen={isDeleteModalOpen}
        onClose={() => {
          if (!isDeleting) {
            setIsDeleteModalOpen(false);
            setDeletePhrase("");
            setDeleteError(null);
          }
        }}
        title="Confirm Account Deletion"
        description="This action will schedule your account and all associated personal data for permanent deletion following a 30-day grace period."
        footer={
          <div className="flex items-center justify-end gap-3">
            <Button
              type="button"
              variant="secondary"
              disabled={isDeleting}
              onClick={() => setIsDeleteModalOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="danger"
              disabled={isDeleteButtonDisabled}
              onClick={handleDeleteAccount}
            >
              {isDeleting
                ? "Deleting…"
                : deleteCountdown > 0
                ? `Confirm Deletion (${deleteCountdown}s)`
                : "Confirm Deletion"}
            </Button>
          </div>
        }
      >
        <div className="flex flex-col gap-4 py-2">
          {deleteError && (
            <div
              role="alert"
              className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-400"
            >
              {deleteError}
            </div>
          )}
          {deleteSuccess && (
            <div
              role="alert"
              className="rounded-xl border border-green-200 bg-green-50 px-4 py-3 text-xs text-green-700 dark:border-green-800 dark:bg-green-900/20 dark:text-green-400"
            >
              {deleteSuccess}
            </div>
          )}
          <p className="text-sm text-gray-700 dark:text-gray-300">
            To prevent accidental deletion, please type{" "}
            <span className="font-mono font-bold text-red-600 dark:text-red-400">
              DELETE MY ACCOUNT
            </span>{" "}
            below:
          </p>
          <input
            type="text"
            value={deletePhrase}
            onChange={(e) => setDeletePhrase(e.target.value)}
            placeholder="DELETE MY ACCOUNT"
            disabled={isDeleting}
            aria-label="Confirmation phrase"
            className="w-full rounded-xl border border-gray-300 bg-white px-4 py-2.5 text-sm text-gray-900 placeholder:text-gray-400 focus:border-red-500 focus:outline-none focus:ring-2 focus:ring-red-500/20 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
          />
          {deleteCountdown > 0 && (
            <p className="text-xs text-gray-500 dark:text-gray-400">
              Please wait {deleteCountdown} second{deleteCountdown === 1 ? "" : "s"} before confirming.
            </p>
          )}
        </div>
      </Modal>
    </div>
  );
}
