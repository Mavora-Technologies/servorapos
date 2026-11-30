// apps/web/components/pos/PosPinKioskOverlay.tsx
'use client';

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  Lock,
  Delete,
  X,
  UserCheck,
  AlertTriangle,
  ShieldCheck,
  Building2,
  Search,
  Check,
  Loader2,
  Users,
  ShieldAlert,
} from 'lucide-react';
import { fetchApi } from '@/lib/api';

export interface KioskOperatorOption {
  id: number;
  firstName: string;
  lastName: string;
  fullName: string;
  role: string;
}

export interface SwitchedOperatorSession {
  token: string;
  user: {
    id: number;
    firstName: string;
    lastName: string;
    fullName: string;
    email: string;
    role: string;
    defaultBranchId: number;
    permissions: string[];
  };
}

export interface PosPinKioskOverlayProps {
  isOpen: boolean;
  isLocked: boolean;
  branchId: number | null;
  branchName: string;
  branchCode?: string;
  businessName?: string;
  terminalId?: string;
  currentOperatorName?: string;
  currentOperatorRole?: string;
  operators: KioskOperatorOption[];
  onClose: () => void;
  onSwitched: (session: SwitchedOperatorSession) => void;
}

const MIN_PIN_LENGTH = 4;
const MAX_PIN_LENGTH = 6;
const SEARCH_THRESHOLD = 6;

interface StructuredPinError {
  message: string;
  code?: string;
  attemptsRemaining?: number;
  lockedUntil?: string;
  retryAfterSeconds?: number;
}

function getOperatorInitials(firstName?: string, lastName?: string, fullName?: string): string {
  const f = (firstName || '').trim();
  const l = (lastName || '').trim();
  if (f && l) return `${f[0]}${l[0]}`.toUpperCase();
  const parts = (fullName || f || 'OP').trim().split(/\s+/);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return parts[0].slice(0, 2).toUpperCase();
}

function formatDisplayName(op: KioskOperatorOption): string {
  const full = op.fullName?.trim();
  if (full) return full;
  return `${op.firstName} ${op.lastName}`.trim();
}

function extractPinError(err: unknown): StructuredPinError {
  if (err && typeof err === 'object') {
    const e = err as {
      message?: string;
      code?: string;
      attemptsRemaining?: number;
      lockedUntil?: string;
      retryAfterSeconds?: number;
      data?: {
        code?: string;
        attemptsRemaining?: number;
        lockedUntil?: string;
        retryAfterSeconds?: number;
      };
    };
    return {
      message: e.message || 'Incorrect PIN. Please try again.',
      code: e.code ?? e.data?.code,
      attemptsRemaining: e.attemptsRemaining ?? e.data?.attemptsRemaining,
      lockedUntil: e.lockedUntil ?? e.data?.lockedUntil,
      retryAfterSeconds: e.retryAfterSeconds ?? e.data?.retryAfterSeconds,
    };
  }
  return { message: 'Incorrect PIN. Please try again.' };
}

export default function PosPinKioskOverlay({
  isOpen,
  isLocked,
  branchId,
  branchName,
  branchCode,
  businessName,
  terminalId,
  currentOperatorName,
  operators,
  onClose,
  onSwitched,
}: PosPinKioskOverlayProps) {
  const [pin, setPin] = useState('');
  const [selectedOperatorId, setSelectedOperatorId] = useState<number | null>(null);
  const [operatorSearch, setOperatorSearch] = useState('');
  const [isVerifying, setIsVerifying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lockoutCode, setLockoutCode] = useState<'ACCOUNT_LOCKED' | 'TERMINAL_LOCKED' | null>(null);
  const [lockedUntilIso, setLockedUntilIso] = useState<string | null>(null);
  const [authState, setAuthState] = useState<
    'idle' | 'verifying' | 'error' | 'locked' | 'success'
  >('idle');

  const dialogRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isOpen) {
      setPin('');
      setError(null);
      setOperatorSearch('');
      setAuthState('idle');
      setLockoutCode(null);
      setLockedUntilIso(null);
      setIsVerifying(false);
      requestAnimationFrame(() => {
        dialogRef.current?.focus();
      });
    } else {
      setPin('');
      setError(null);
      setOperatorSearch('');
      setSelectedOperatorId(null);
      setLockoutCode(null);
      setLockedUntilIso(null);
      setAuthState('idle');
    }
  }, [isOpen]);

  const selectedOperator = useMemo(
    () => operators.find((op) => op.id === selectedOperatorId) ?? null,
    [operators, selectedOperatorId]
  );

  // Filter strictly by name (never by role)
  const filteredOperators = useMemo(() => {
    const q = operatorSearch.trim().toLowerCase();
    if (!q) return operators;
    return operators.filter((op) => formatDisplayName(op).toLowerCase().includes(q));
  }, [operators, operatorSearch]);

  const isAccountOrTerminalLocked =
    authState === 'locked' &&
    Boolean(lockoutCode) &&
    (!lockedUntilIso || new Date(lockedUntilIso).getTime() > Date.now());

  const canEnterPin = Boolean(selectedOperatorId) && !isVerifying && !isAccountOrTerminalLocked;

  const handleDigit = useCallback(
    (digit: string) => {
      if (!canEnterPin) return;
      setError(null);
      setAuthState('idle');
      setPin((prev) => (prev.length < MAX_PIN_LENGTH ? prev + digit : prev));
    },
    [canEnterPin]
  );

  const handleBackspace = useCallback(() => {
    if (!canEnterPin) return;
    setError(null);
    setAuthState('idle');
    setPin((prev) => prev.slice(0, -1));
  }, [canEnterPin]);

  const handleClear = useCallback(() => {
    if (isVerifying) return;
    setPin('');
    if (!isAccountOrTerminalLocked) {
      setError(null);
      setAuthState('idle');
    }
  }, [isVerifying, isAccountOrTerminalLocked]);

  const handleSelectOperator = useCallback(
    (operatorId: number) => {
      if (isVerifying) return;
      setSelectedOperatorId(operatorId);
      setPin('');
      // Clear per-user error when switching selection, but preserve terminal-wide lockouts
      if (lockoutCode !== 'TERMINAL_LOCKED') {
        setError(null);
        setLockoutCode(null);
        setLockedUntilIso(null);
        setAuthState('idle');
      }
    },
    [isVerifying, lockoutCode]
  );

  const handleSubmit = useCallback(async () => {
    if (!branchId || !selectedOperatorId || pin.length < MIN_PIN_LENGTH || isVerifying) {
      return;
    }

    const pinToVerify = pin;
    setIsVerifying(true);
    setAuthState('verifying');
    setError(null);

    try {
      const res = await fetchApi('/api/v1/pos/pin-switch', {
        method: 'POST',
        headers: terminalId ? { 'X-POS-Terminal-Id': terminalId } : undefined,
        body: JSON.stringify({
          branchId,
          userId: selectedOperatorId,
          pin: pinToVerify,
          terminalId: terminalId || undefined,
        }),
      });

      if (res?.data?.token && res?.data?.user) {
        setPin('');
        setSelectedOperatorId(null);
        setLockoutCode(null);
        setLockedUntilIso(null);
        setAuthState('success');
        onSwitched(res.data);
      } else {
        setPin('');
        setAuthState('error');
        setError('Unable to verify operator session. Please try again.');
      }
    } catch (err: unknown) {
      const parsed = extractPinError(err);
      setPin('');

      if (
        parsed.code === 'ACCOUNT_LOCKED' ||
        parsed.code === 'TERMINAL_LOCKED' ||
        /too many failed attempts/i.test(parsed.message)
      ) {
        setLockoutCode(parsed.code === 'TERMINAL_LOCKED' ? 'TERMINAL_LOCKED' : 'ACCOUNT_LOCKED');
        setLockedUntilIso(parsed.lockedUntil ?? null);
        setAuthState('locked');
        setError(parsed.message);
      } else {
        setAuthState('error');
        setError(parsed.message);
      }
    } finally {
      setIsVerifying(false);
    }
  }, [branchId, selectedOperatorId, pin, isVerifying, terminalId, onSwitched]);

  // Scoped physical keyboard handler (isolates underlying POS shortcuts)
  useEffect(() => {
    if (!isOpen) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat) return;

      const activeEl = document.activeElement;
      const isTypingInSearch = activeEl === searchInputRef.current;

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (isTypingInSearch && operatorSearch) {
          setOperatorSearch('');
          return;
        }
        if (!isLocked && !isVerifying) {
          onClose();
        }
        return;
      }

      if (isTypingInSearch) return;

      if (e.key >= '0' && e.key <= '9' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        handleDigit(e.key);
      } else if (e.key === 'Backspace') {
        e.preventDefault();
        e.stopPropagation();
        handleBackspace();
      } else if (e.key === 'Delete') {
        e.preventDefault();
        e.stopPropagation();
        handleClear();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        if (
          selectedOperatorId &&
          pin.length >= MIN_PIN_LENGTH &&
          !isVerifying &&
          !isAccountOrTerminalLocked &&
          branchId
        ) {
          void handleSubmit();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [
    isOpen,
    isLocked,
    isVerifying,
    isAccountOrTerminalLocked,
    branchId,
    selectedOperatorId,
    pin.length,
    operatorSearch,
    handleDigit,
    handleBackspace,
    handleClear,
    handleSubmit,
    onClose,
  ]);

  if (!isOpen) return null;

  const isReadyToSubmit =
    Boolean(selectedOperatorId) &&
    pin.length >= MIN_PIN_LENGTH &&
    !isVerifying &&
    !isAccountOrTerminalLocked &&
    Boolean(branchId);

  const showOperatorSearch = operators.length > SEARCH_THRESHOLD;

  const pinStatusLabel = isVerifying
    ? 'Verifying PIN...'
    : isAccountOrTerminalLocked
      ? 'PIN entry temporarily disabled'
      : !selectedOperator
        ? 'Select your staff profile to continue'
        : authState === 'error'
          ? 'Re-enter your staff PIN'
          : pin.length === 0
            ? 'Enter your 4–6 digit staff PIN'
            : pin.length < MIN_PIN_LENGTH
              ? `${pin.length} of ${MIN_PIN_LENGTH}–${MAX_PIN_LENGTH} digits entered`
              : `${pin.length} digits entered — ready to confirm`;

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-labelledby="pos-pin-kiosk-title"
      aria-describedby="pos-pin-kiosk-desc"
      className="fixed inset-0 z-[70] bg-[#041F56] flex items-center justify-center p-3 sm:p-6 overflow-y-auto focus:outline-none select-none"
    >
      <div aria-hidden="true" className="pointer-events-none fixed inset-0 overflow-hidden">
        <div className="absolute -top-32 -left-32 w-96 h-96 rounded-full bg-[#0554F4]/15 blur-3xl" />
        <div className="absolute -bottom-32 -right-32 w-96 h-96 rounded-full bg-[#05BBBB]/10 blur-3xl" />
      </div>

      {/* Centered Authentication Panel */}
      <div className="relative z-10 w-full max-w-[820px] bg-white rounded-3xl shadow-2xl border border-white/15 overflow-hidden my-auto">
        {/* Top Servora Brand & Branch Context Strip */}
        <div className="bg-[#041F56] text-white px-5 py-4 sm:px-6 flex items-center justify-between gap-3 border-b border-white/10">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-[#0554F4] flex items-center justify-center shadow-sm ring-1 ring-white/20 shrink-0">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                aria-hidden="true"
                className="w-5 h-5 text-white"
              >
                <path
                  d="M6.5 8.5C6.5 6.567 8.067 5 10 5H16.5C17.052 5 17.5 5.448 17.5 6V7.5C17.5 8.052 17.052 8.5 16.5 8.5H10.5C9.948 8.5 9.5 8.948 9.5 9.5C9.5 10.052 9.948 10.5 10.5 10.5H14C15.933 10.5 17.5 12.067 17.5 14V15.5C17.5 17.433 15.933 19 14 19H7.5C6.948 19 6.5 18.552 6.5 18V16.5C6.5 15.948 6.948 15.5 7.5 15.5H13.5C14.052 15.5 14.5 15.052 14.5 14.5C14.5 13.948 14.052 13.5 13.5 13.5H10C8.067 13.5 6.5 11.933 6.5 10V8.5Z"
                  fill="currentColor"
                />
              </svg>
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-sm font-bold tracking-wider uppercase text-white">
                  SERVORA
                </span>
                <span className="text-[10px] font-semibold uppercase tracking-wider px-2 py-0.5 rounded-md bg-white/10 text-[#F5F8FE]">
                  POS Terminal
                </span>
              </div>
              <p className="text-[11px] text-blue-100/80 flex items-center gap-1.5 mt-0.5 truncate">
                <Building2 size={11} className="shrink-0 text-[#05BBBB]" />
                <span className="truncate">
                  {businessName ? `${businessName} — ` : ''}
                  {branchName}
                </span>
                {branchCode && (
                  <span className="font-mono text-[10px] text-blue-200/75 shrink-0">
                    ({branchCode})
                  </span>
                )}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {isLocked ? (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-white/10 border border-white/15 text-[11px] font-semibold text-white">
                <Lock size={11} className="text-[#05BBBB]" />
                <span className="hidden sm:inline">Terminal Locked</span>
              </span>
            ) : (
              <button
                type="button"
                disabled={isVerifying}
                onClick={onClose}
                aria-label="Cancel operator switch"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs font-semibold transition-colors cursor-pointer disabled:opacity-40 focus:outline-none focus-visible:ring-2 focus-visible:ring-white"
              >
                <X size={14} />
                <span>Cancel</span>
              </button>
            )}
          </div>
        </div>

        {/* Main Panel Body */}
        <div className="grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-gray-200">
          {/* LEFT COLUMN: Mandatory Staff Profile Selection */}
          <div className="lg:col-span-5 bg-[#F5F8FE]/70 p-4 sm:p-6 flex flex-col gap-3.5 min-w-0">
            {currentOperatorName && (
              <div className="bg-white border border-gray-200 rounded-2xl p-3 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-8 h-8 rounded-xl bg-[#F5F8FE] border border-[#0554F4]/20 text-[#0554F4] flex items-center justify-center shrink-0">
                    <UserCheck size={15} />
                  </div>
                  <div className="min-w-0">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-[#176E84] block leading-none">
                      Current Operator
                    </span>
                    <span className="text-xs font-bold text-[#041F56] block truncate mt-0.5">
                      {currentOperatorName}
                    </span>
                  </div>
                </div>
                <span className="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-bold shrink-0">
                  Active
                </span>
              </div>
            )}

            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-bold uppercase tracking-wider text-[#041F56] flex items-center gap-1.5">
                <Users size={13} className="text-[#0554F4]" />
                <span>Select Staff Profile *</span>
              </span>
              <span className="text-[10px] font-semibold text-[#176E84]">
                {operators.length} authorized
              </span>
            </div>

            {showOperatorSearch && (
              <div className="relative">
                <Search
                  size={14}
                  className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none"
                />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={operatorSearch}
                  onChange={(e) => setOperatorSearch(e.target.value)}
                  disabled={isVerifying}
                  placeholder="Search staff by name..."
                  aria-label="Search branch operators"
                  className="w-full pl-8 pr-8 py-2 bg-white border border-gray-200 rounded-xl text-xs text-[#041F56] placeholder:text-gray-400 focus:outline-none focus:border-[#0554F4] focus:ring-2 focus:ring-[#0554F4]/15 disabled:opacity-50"
                />
                {operatorSearch && (
                  <button
                    type="button"
                    onClick={() => setOperatorSearch('')}
                    aria-label="Clear staff search"
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-[#041F56] cursor-pointer"
                  >
                    <X size={13} />
                  </button>
                )}
              </div>
            )}

            {/* Authorized Staff List (Roles hidden; no PIN-only option) */}
            <div
              role="listbox"
              aria-label="Authorized branch POS operators"
              className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1 gap-2 max-h-[180px] lg:max-h-[340px] overflow-y-auto pr-0.5"
            >
              {operators.length === 0 ? (
                <div className="col-span-full py-6 px-3 text-center text-xs text-amber-800 bg-amber-50 rounded-2xl border border-amber-200">
                  No authorized POS operators configured for this branch. Contact your supervisor.
                </div>
              ) : filteredOperators.length === 0 ? (
                <div className="col-span-full py-6 text-center text-xs text-gray-500 bg-white rounded-2xl border border-dashed border-gray-200">
                  No staff matching &ldquo;{operatorSearch}&rdquo;
                </div>
              ) : (
                filteredOperators.map((op) => {
                  const isSelected = selectedOperatorId === op.id;
                  const displayName = formatDisplayName(op);
                  const initials = getOperatorInitials(op.firstName, op.lastName, op.fullName);

                  return (
                    <button
                      key={op.id}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      disabled={isVerifying}
                      onClick={() => handleSelectOperator(op.id)}
                      className={`w-full flex items-center justify-between gap-2.5 p-2.5 rounded-2xl border text-left transition-all cursor-pointer disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0554F4] ${
                        isSelected
                          ? 'bg-white border-[#0554F4] ring-2 ring-[#0554F4]/15 shadow-xs'
                          : 'bg-white border-gray-200 hover:border-[#0C88FB]/50 hover:bg-[#F5F8FE]/50'
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div
                          className={`w-9 h-9 rounded-xl font-bold text-xs flex items-center justify-center shrink-0 transition-colors ${
                            isSelected
                              ? 'bg-[#0554F4] text-white'
                              : 'bg-[#F5F8FE] text-[#041F56] border border-gray-200'
                          }`}
                        >
                          {initials}
                        </div>
                        <span className="text-xs font-bold text-[#041F56] truncate">
                          {displayName}
                        </span>
                      </div>

                      {isSelected && (
                        <span className="w-5 h-5 rounded-full bg-[#0554F4] text-white flex items-center justify-center shrink-0">
                          <Check size={12} />
                        </span>
                      )}
                    </button>
                  );
                })
              )}
            </div>
          </div>

          {/* RIGHT COLUMN: Heading, Selected Profile Confirmation, PIN Dots & Keypad */}
          <div className="lg:col-span-7 bg-white p-5 sm:p-6 flex flex-col justify-between gap-4 min-w-0">
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <h2
                  id="pos-pin-kiosk-title"
                  className="text-lg sm:text-xl font-bold text-[#041F56] tracking-tight"
                >
                  {isLocked ? 'Welcome Back' : 'Switch Operator'}
                </h2>
                {selectedOperator && (
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[#F5F8FE] border border-[#0554F4]/25 text-[11px] font-bold text-[#0554F4] max-w-[190px] truncate">
                    <UserCheck size={12} className="shrink-0" />
                    <span className="truncate">{formatDisplayName(selectedOperator)}</span>
                  </span>
                )}
              </div>
              <p id="pos-pin-kiosk-desc" className="text-xs text-[#176E84]">
                {selectedOperator
                  ? `Enter the assigned PIN for ${formatDisplayName(selectedOperator)}.`
                  : 'Select your staff profile on the left to continue.'}
              </p>
            </div>

            {/* Masked PIN Indicator Box */}
            <div
              aria-live="polite"
              className={`rounded-2xl border py-4 px-4 flex flex-col items-center gap-2.5 transition-colors ${
                authState === 'locked'
                  ? 'bg-amber-50/80 border-amber-300'
                  : authState === 'error'
                    ? 'bg-rose-50/70 border-rose-200'
                    : !selectedOperator
                      ? 'bg-slate-50 border-gray-200'
                      : 'bg-[#F5F8FE] border-[#0554F4]/20'
              }`}
            >
              <div
                className="flex items-center justify-center gap-3 sm:gap-3.5"
                aria-label={`${pin.length} PIN digits entered`}
              >
                {Array.from({ length: MAX_PIN_LENGTH }).map((_, idx) => {
                  const isFilled = idx < pin.length;
                  const isMinimumSlot = idx < MIN_PIN_LENGTH;
                  return (
                    <div
                      key={idx}
                      className={`w-3.5 h-3.5 sm:w-4 sm:h-4 rounded-full transition-all duration-150 ${
                        isFilled
                          ? authState === 'error'
                            ? 'bg-rose-500 scale-110'
                            : 'bg-[#0554F4] scale-110 shadow-xs shadow-[#0554F4]/40'
                          : isMinimumSlot
                            ? 'bg-slate-300'
                            : 'bg-slate-200 border border-dashed border-slate-300'
                      }`}
                    />
                  );
                })}
              </div>

              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[#176E84]">
                {isVerifying && <Loader2 size={12} className="animate-spin text-[#0554F4]" />}
                <span>{pinStatusLabel}</span>
              </div>
            </div>

            {/* Error or Lockout Banner */}
            {error && (
              <div
                role="alert"
                aria-live="assertive"
                className={`p-3 border rounded-xl text-xs font-semibold flex items-start gap-2 ${
                  authState === 'locked'
                    ? 'bg-amber-50 border-amber-300 text-amber-950'
                    : 'bg-rose-50 border-rose-200 text-rose-800'
                }`}
              >
                {authState === 'locked' ? (
                  <ShieldAlert size={15} className="text-amber-700 shrink-0 mt-0.5" />
                ) : (
                  <AlertTriangle size={15} className="text-rose-600 shrink-0 mt-0.5" />
                )}
                <span>{error}</span>
              </div>
            )}

            {/* Touchscreen 3-Column Numeric Keypad */}
            <div
              role="group"
              aria-label="PIN numeric keypad"
              className="grid grid-cols-3 gap-2.5 max-w-[340px] w-full mx-auto"
            >
              {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((digit) => (
                <button
                  key={digit}
                  type="button"
                  disabled={!canEnterPin || pin.length >= MAX_PIN_LENGTH}
                  onClick={() => handleDigit(digit)}
                  aria-label={`Digit ${digit}`}
                  className="h-14 sm:h-[60px] rounded-2xl bg-[#F5F8FE] hover:bg-[#0554F4]/10 active:bg-[#0554F4] active:text-white active:scale-[0.97] border border-gray-200 text-xl font-mono font-bold text-[#041F56] transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0554F4]"
                >
                  {digit}
                </button>
              ))}

              <button
                type="button"
                disabled={isVerifying || pin.length === 0}
                onClick={handleClear}
                aria-label="Clear PIN"
                className="h-14 sm:h-[60px] rounded-2xl bg-slate-100 hover:bg-slate-200 active:scale-[0.97] border border-gray-200 text-xs font-bold uppercase tracking-wider text-slate-600 transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0554F4]"
              >
                Clear
              </button>

              <button
                type="button"
                disabled={!canEnterPin || pin.length >= MAX_PIN_LENGTH}
                onClick={() => handleDigit('0')}
                aria-label="Digit 0"
                className="h-14 sm:h-[60px] rounded-2xl bg-[#F5F8FE] hover:bg-[#0554F4]/10 active:bg-[#0554F4] active:text-white active:scale-[0.97] border border-gray-200 text-xl font-mono font-bold text-[#041F56] transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0554F4]"
              >
                0
              </button>

              <button
                type="button"
                disabled={!canEnterPin || pin.length === 0}
                onClick={handleBackspace}
                aria-label="Backspace"
                className="h-14 sm:h-[60px] rounded-2xl bg-slate-100 hover:bg-slate-200 active:scale-[0.97] border border-gray-200 flex items-center justify-center text-slate-700 transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0554F4]"
              >
                <Delete size={20} />
              </button>
            </div>

            {/* Primary Authentication Action */}
            <div className="max-w-[340px] w-full mx-auto space-y-2">
              <button
                type="button"
                disabled={!isReadyToSubmit}
                onClick={handleSubmit}
                className="w-full py-3.5 px-4 rounded-2xl bg-[#0554F4] hover:bg-[#0C88FB] active:scale-[0.99] text-white text-sm font-bold shadow-md shadow-[#0554F4]/20 transition-all flex items-center justify-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-[#0554F4]"
              >
                {isVerifying ? (
                  <>
                    <Loader2 size={16} className="animate-spin" />
                    <span>Verifying PIN...</span>
                  </>
                ) : (
                  <>
                    <ShieldCheck size={16} />
                    <span>{isLocked ? 'Unlock Terminal' : 'Confirm Operator Switch'}</span>
                  </>
                )}
              </button>

              <p className="text-[10.5px] text-center text-gray-400">
                {selectedOperator
                  ? `Authenticating as ${formatDisplayName(selectedOperator)}`
                  : 'Select a staff profile above to enable PIN entry'}
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}